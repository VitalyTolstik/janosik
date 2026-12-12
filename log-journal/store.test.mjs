import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_SEGMENT_BYTES,
  DEFAULT_SEGMENT_COUNT,
  JournalStore,
  parseQuery,
} from "./store.mjs";
import { createJournalAuthorization } from "./auth.mjs";
import { proxyRecord } from "./proxy.mjs";
import { createJournalServer } from "./server.mjs";

function withDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "janosik-journal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const entry = (requestId, others = {}) => ({
  source: "api",
  level: "warn",
  event: "move_card",
  code: "version_conflict",
  requestId,
  status: 409,
  durationMs: 42,
  ...others,
});

test("only admins receive bounded API context, including after reopening a segment", (t) => {
  const directory = withDirectory(t);
  let store = new JournalStore(directory);
  const owner = "a".repeat(64);
  const boardId = randomUUID();
  const context = {
    actor: "agent",
    boardId,
    cardLookup: { reason: "key_as_id", key: "JC-129" },
  };
  const miss = entry("lookup", {
    event: "cards.get",
    code: "not_found",
    status: 404,
    owner,
    context: {
      ...context,
      body: "secret",
      cardLookup: { ...context.cardLookup, raw: "secret" },
    },
  });
  store.append([
    miss,
    { ...miss, source: "mcp", requestId: "foreign" },
    { ...miss, requestId: "guard", status: 403 },
    {
      ...miss,
      requestId: "bad",
      context: {
        boardId: "jnk_secret",
        actor: "secret",
        retryAfter: -1,
        cardLookup: { reason: "key_as_id", key: "JC-1?secret" },
      },
    },
    entry("limit", {
      context: { current: 4, limit: 4, retryAfter: 30, currentVersion: 5 },
    }),
    entry("job", { event: "queue.mail", runId: "a".repeat(32) }),
  ]);
  store.close();
  store = new JournalStore(directory);
  t.after(() => store.close());
  const read = (requestId) => store.list({ requestId }).records[0];
  assert.deepEqual(read("lookup").context, context);
  assert.equal(
    store.list({ requestId: "lookup", owner }).records[0].context,
    undefined,
  );
  assert.equal(read("foreign").context, undefined);
  assert.equal(read("guard").context.cardLookup, undefined);
  assert.equal(read("bad").context, undefined);
  assert.equal(read("job").runId, "a".repeat(32));
  assert.deepEqual(read("limit").context, {
    current: 4,
    limit: 4,
    retryAfter: 30,
    currentVersion: 5,
  });
  assert.doesNotMatch(JSON.stringify(store.list({})), /secret/);
});

test("collector accepts bounded, sanitized JSON and exact cross-source lookup", async (t) => {
  let clock = 100;
  const store = new JournalStore(withDirectory(t), { now: () => clock });
  const server = createJournalServer(store);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/records`;
  const send = async (payload) => {
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(
    await send([
      entry("req-old", {
        headers: { authorization: "Bearer secret" },
        message: "raw-error",
      }),
      entry("jnk_secret", { source: "mcp", upstreamRequestId: "req-old" }),
      entry("reject", { event: "Bearer secret" }),
    ]),
    { accepted: 2 },
  );
  clock = 200;
  for (let i = 0; i < 2; i++) {
    await send(Array.from({ length: 32 }, (_, j) => entry(`req-${i}-${j}`)));
  }
  const picked = await (
    await fetch(url + "?requestId=req-old&since=150&level=info")
  ).json();
  assert.equal(picked.records.length, 2);
  assert.equal(picked.records[0].requestId, undefined);
  assert.equal(picked.records[1].requestId, "req-old");
  assert.doesNotMatch(JSON.stringify(picked), /secret|raw-error/);
  const recent = await (await fetch(url + "?since=150")).json();
  assert.equal(recent.records.length, 50);
  assert.ok(recent.nextCursor);
  const older = await (
    await fetch(url + "?since=150&cursor=" + recent.nextCursor)
  ).json();
  assert.equal(older.records.length, 14);
  assert.equal(older.nextCursor, null);
  assert.equal(
    new Set([...recent.records, ...older.records].map((row) => row.id)).size,
    64,
  );
  assert.equal((await fetch(url + "?cursor=bad")).status, 400);
});

test("exact lookups include retained loss totals across producers and restarts", (t) => {
  const directory = withDirectory(t);
  let store = new JournalStore(directory);
  t.after(() => store.close());
  const marker = {
    source: "mcp",
    level: "warn",
    event: "journal.dropped",
    dropped: 3,
    lossId: "16acb176-7055-434c-8498-58dd2cf5d2b8",
  };
  assert.equal(store.append([marker, marker]), 2);
  assert.equal(
    store.append([{ ...marker, source: "api", dropped: 2, lossId: undefined }]),
    1,
  );
  store.close();

  store = new JournalStore(directory);
  assert.equal(store.append([marker]), 1);
  const exact = store.list({ requestId: "unknown" });
  assert.deepEqual(exact.records, []);
  assert.deepEqual(exact.transportDropped, { api: 2, mcp: 3 });
  const retained = store.list({});
  assert.equal(retained.records.length, 2);
  assert.doesNotMatch(
    JSON.stringify(retained.records),
    /lossKey|lossId|16acb176/,
  );
});

function verifyRotation(t, fullSize) {
  const directory = withDirectory(t);
  const maxBytes = fullSize ? DEFAULT_SEGMENT_BYTES : 96 * 1024;
  let clock = 200;
  let store = new JournalStore(directory, { maxBytes, now: () => ++clock });
  let line = 0;
  t.after(() => store.close());

  function fillThenRotate(name) {
    const active = store.active;
    if (fullSize) {
      // Occupy real SQLite pages to exercise the exact 100 MiB file limit
      // without manufacturing millions of events. Every rotation still
      // happens via regular appends under SQLite's configured page limit.
      active.db.exec("CREATE TABLE rotation_fixture (padding BLOB)");
      const pages = active.db.prepare("PRAGMA page_count").get().page_count;
      const available = maxBytes - (pages + 96) * 4096;
      active.db
        .prepare("INSERT INTO rotation_fixture VALUES (zeroblob(?))")
        .run(available);
    }
    while (store.active.number === active.number) {
      assert.ok(line < 30000, "expected a real file rotation");
      store.append(
        Array.from({ length: 24 }, () =>
          entry(name, {
            commandId: `cmd-${++line}-` + "x".repeat(90),
            runId: "run-" + "y".repeat(110),
          }),
        ),
      );
    }
  }

  const probe = randomUUID();
  store.append([entry("very-first", { runId: probe, commandId: probe })]);
  for (let i = 2; i <= DEFAULT_SEGMENT_COUNT; i++)
    fillThenRotate(`segment-${i}`);
  const query = parseQuery(new URLSearchParams());
  const before = store.list(query);
  assert.equal(before.storage.files.length, 10);
  assert.ok(
    before.storage.files.some(
      (file) => file.name === "journal-0000000001.sqlite",
    ),
  );
  const fileSizes = before.storage.files.map(
    (file) => statSync(join(directory, file.name)).size,
  );
  assert.ok(fileSizes.every((size) => size <= maxBytes));
  assert.equal(
    before.storage.usedBytes,
    fileSizes.reduce((sum, size) => sum + size, 0),
  );
  for (const match of ["runId", "commandId"]) {
    assert.equal(
      store.list({ match, requestId: probe }).records[0].requestId,
      "very-first",
    );
  }
  const oldest = before.storage.oldestAt;
  const firstInSecondFile = store.list(
    parseQuery(new URLSearchParams("requestId=segment-2")),
  );
  assert.ok(firstInSecondFile.records.some((row) => row.id.startsWith("2:")));
  fillThenRotate("newest");
  const after = store.list(query);
  assert.equal(after.storage.files.length, 10);
  assert.deepEqual(
    after.storage.files.slice(1).map((file) => file.name),
    before.storage.files.slice(0, -1).map((file) => file.name),
  );
  assert.ok(after.storage.oldestAt > oldest);
  assert.equal(after.storage.files[0].name, "journal-0000000011.sqlite");
  assert.equal(
    store.list(parseQuery(new URLSearchParams("requestId=very-first"))).records
      .length,
    0,
  );
  assert.ok(
    store.list(parseQuery(new URLSearchParams("requestId=segment-2"))).records
      .length > 0,
  );
  store.close();
  store = new JournalStore(directory, { maxBytes, now: () => ++clock });
  assert.deepEqual(store.list(query), after);
  if (fullSize) {
    assert.equal(maxBytes, 104_857_600);
    assert.ok(after.storage.usedBytes >= 9 * maxBytes * 0.99);
    console.log(
      `Verified 10 × ${maxBytes} bytes, ${after.storage.usedBytes} retained; only segment 1 evicted.`,
    );
  }
}

test("rotation keeps the newest ten files and survives restart", (t) =>
  verifyRotation(t, false));
test(
  "production rotation uses the actual 100 MiB × 10 limit",
  {
    skip: process.env.JANOSIK_TEST_FULL_JOURNAL !== "1",
  },
  (t) => verifyRotation(t, true),
);

test("time windows include the start and exclude the end across pagination", (t) => {
  let time = 10;
  const store = new JournalStore(withDirectory(t), { now: () => time });
  t.after(() => store.close());
  store.append([entry("before")]);
  time = 20;
  store.append(Array.from({ length: 60 }, () => entry("inside")));
  time = 30;
  store.append([entry("end")]);
  const query = parseQuery(new URLSearchParams("since=20&until=30"));
  const first = store.list(query);
  assert.equal(first.records.length, 50);
  assert.ok(first.records.every((record) => record.time === 20));
  time = 40;
  store.append([entry("after")]);
  const next = store.list(
    parseQuery(
      new URLSearchParams("since=20&until=30&cursor=" + first.nextCursor),
    ),
  );
  assert.equal(next.records.length, 10);
  assert.ok(next.records.every((record) => record.time === 20));
  assert.equal(store.list({ ...query, requestId: "end" }).records.length, 1);
  assert.equal(parseQuery(new URLSearchParams("since=30&until=20")), null);
});

test("scoped exact lookup returns only connection records without global metadata", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  store.append([
    entry("same", { owner: first, code: "first" }),
    entry("same", { owner: second, code: "second" }),
    entry("same"),
    entry("foreign", { owner: second, code: "second" }),
  ]);
  assert.equal(store.list({ requestId: "same" }).records.length, 3);
  assert.ok(
    store
      .list({ requestId: "same" })
      .records.every((record) => !("owner" in record)),
  );
  const found = store.list({ requestId: "same", owner: first });
  assert.deepEqual(Object.keys(found), ["records"]);
  assert.deepEqual(
    found.records.map((r) => r.code),
    ["first"],
  );
  assert.equal("id" in found.records[0], false);
  assert.deepEqual(
    store.list({ requestId: "foreign", owner: first }),
    store.list({ requestId: "unknown", owner: first }),
  );
});

test("retention changes SQLite limit without restart and persists", async (t) => {
  const directory = withDirectory(t);
  let store = new JournalStore(directory);
  store.append([entry("keep")]);
  assert.throws(() => store.setRetention(123));
  store.setRetention(300);
  assert.equal(
    store.active.db.prepare("PRAGMA max_page_count").get().max_page_count,
    300 * 256,
  );
  assert.equal(store.list({}).storage.maxBytes, 300 * 1024 ** 2 * 10);
  store.close();
  store = new JournalStore(directory);
  t.after(() => store.close());
  assert.equal(store.list({}).storage.maxBytes, 300 * 1024 ** 2 * 10);
  store.setRetention(100);
  assert.equal(
    store.active.db.prepare("PRAGMA max_page_count").get().max_page_count,
    100 * 256,
  );
  assert.equal(store.list({ requestId: "keep" }).records.length, 1);
});

test("the private proxy ingress records a status and rejects unknown shapes", async (t) => {
  const store = new JournalStore(withDirectory(t));
  const server = createJournalServer(store);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const requestId = "f".repeat(32);
  assert.equal(
    (await fetch(`${origin}/proxy-gateway?id=external&status=502`)).status,
    400,
  );
  assert.equal(
    (
      await fetch(
        `${origin}/proxy-gateway?id=${requestId}&status=504&path=private&referrer=secret`,
      )
    ).status,
    200,
  );
  const page = await (
    await fetch(`${origin}/records?requestId=${requestId}`)
  ).json();
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].code, "gateway_timeout");
  assert.doesNotMatch(JSON.stringify(page.records), /private|secret/);
});

test("a stale retention editor cannot overwrite the current budget", async (t) => {
  const store = new JournalStore(withDirectory(t));
  const server = createJournalServer(store);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/retention`;
  const save = (segmentMiB, expectedSegmentMiB) =>
    fetch(url, {
      method: "PUT",
      body: JSON.stringify({ segmentMiB, expectedSegmentMiB }),
    });
  assert.equal((await save(300, 100)).status, 200);
  assert.equal((await save(200, 100)).status, 409);
  assert.equal(store.list({}).storage.maxBytes, 300 * 1024 ** 2 * 10);
});

test("retries of one browser incident do not duplicate the journal record", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const incident = {
    source: "browser",
    level: "warn",
    event: "browser.chunk",
    requestId: "web_same",
  };
  assert.equal(store.append([incident, incident]), 2);
  assert.equal(store.append([incident]), 1);
  assert.equal(store.list({ requestId: "web_same" }).records.length, 1);
});

test("collector credentials separate publishing, reading and retention", async (t) => {
  const directory = withDirectory(t);
  const credentials = Object.fromEntries(
    ["write", "mcp", "read", "manage"].map((role) => [
      role,
      join(directory, role),
    ]),
  );
  const authorize = createJournalAuthorization(credentials);
  const headers = (role) => ({
    Authorization: "Bearer " + readFileSync(credentials[role], "utf8"),
    "Content-Type": "application/json",
  });
  const server = createJournalServer(new JournalStore(directory), {
    authorize,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port;
  const post = (role, record) =>
    fetch(url + "/records", {
      method: "POST",
      headers: headers(role),
      body: JSON.stringify([record]),
    });
  const manage = (role) =>
    fetch(url + "/retention", {
      method: "PUT",
      headers: headers(role),
      body: JSON.stringify({ segmentMiB: 200, expectedSegmentMiB: 100 }),
    });
  assert.equal((await post("write", entry("test-api"))).status, 200);
  assert.equal(
    (await post("mcp", entry("test-mcp", { source: "mcp" }))).status,
    200,
  );
  assert.equal((await post("mcp", entry("test-api"))).status, 400);
  assert.equal((await post("read", entry("test-api"))).status, 403);
  assert.equal(
    (await fetch(url + "/records", { headers: headers("write") })).status,
    403,
  );
  assert.equal(
    (await fetch(url + "/records", { headers: headers("read") })).status,
    200,
  );
  assert.equal((await manage("read")).status, 403);
  assert.equal((await manage("manage")).status, 200);
});

test("retention replays the original outcome across restart and intervening changes", (t) => {
  const directory = withDirectory(t);
  const applied = {
    segmentMiB: 300,
    expectedSegmentMiB: 100,
    operationId: randomUUID(),
  };
  const rejected = {
    segmentMiB: 200,
    expectedSegmentMiB: 100,
    operationId: randomUUID(),
  };
  const store = new JournalStore(directory);
  assert.equal(store.applyRetention(applied), true);
  assert.equal(store.applyRetention(rejected), false);
  assert.equal(
    store.applyRetention({
      segmentMiB: 100,
      expectedSegmentMiB: 300,
      operationId: randomUUID(),
    }),
    true,
  );
  store.close();

  const reopened = new JournalStore(directory);
  t.after(() => reopened.close());
  assert.equal(reopened.applyRetention(applied), true);
  assert.equal(reopened.applyRetention(rejected), false);
  assert.equal(reopened.maxBytes, DEFAULT_SEGMENT_BYTES);
});

test("browser occurrence time survives delay and loss reports are idempotent", (t) => {
  const now = 1760000000000;
  const store = new JournalStore(withDirectory(t), { now: () => now });
  t.after(() => store.close());
  const loss = {
    source: "browser",
    event: "journal.dropped",
    level: "warn",
    dropped: 2,
    lossId: randomUUID(),
  };
  store.append([
    entry("web-first", { source: "browser", occurredAt: now - 7_200_000 }),
    entry("web-invalid-time", {
      source: "browser",
      occurredAt: now + 86_400_000,
    }),
    entry("command-ref", { commandId: "test-external-reference" }),
    entry("redacted-ref", { commandId: "test-jnk_SYNTHETIC" }),
    loss,
    loss,
  ]);
  assert.equal(
    store.list({ requestId: "web-first" }).records[0].occurredAt,
    now - 7_200_000,
  );
  assert.equal(store.list({ requestId: "web-first" }).records[0].time, now);
  assert.deepEqual(
    store
      .list({ since: now - 7_200_000, until: now - 7_199_999 })
      .records.map((record) => record.requestId),
    ["web-first"],
  );
  assert.equal(
    store
      .list({ since: now, until: now + 1 })
      .records.some((record) => record.requestId === "web-first"),
    false,
  );
  assert.equal(
    store.list({ requestId: "web-invalid-time" }).records[0].occurredAt,
    undefined,
  );
  assert.equal(store.list({}).transportDropped.browser, 2);
  assert.equal(store.list({}).storage.oldestAt, now - 7_200_000);
  assert.equal(store.list({}).storage.latestAt, now);
  assert.match(
    store.list({ requestId: "command-ref" }).records[0].commandId,
    /^cmd:[a-f0-9]{40}$/,
  );
  assert.equal(
    store.list({ requestId: "redacted-ref" }).records[0].commandId,
    undefined,
  );
});

test("proxy listeners recover after a temporary name resolution failure", async (t) => {
  let attempts = 0;
  let attemptFinished;
  const retried = new Promise((resolve) => {
    attemptFinished = resolve;
  });
  const server = createJournalServer(new JournalStore(withDirectory(t)), {
    proxyHost: "journal-proxy-ingress",
    proxyHttpPort: 0,
    proxyPort: 0,
    resolveProxyHost: async () => {
      if (++attempts === 1) throw new Error("Temporary DNS failure");
      attemptFinished();
      return "127.0.0.1";
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/health";
  const health = async () => {
    const response = await fetch(url);
    await response.body.cancel();
    return response.status;
  };
  assert.equal(await health(), 503);
  await retried;
  assert.equal(await health(), 200);
  assert.equal(attempts, 2);
});

test("an all-browser segment keeps the same event time bounds across restart", (t) => {
  const directory = withDirectory(t);
  const now = 1760000000000;
  let store = new JournalStore(directory, { now: () => now });
  store.append([
    entry("offline", { source: "browser", occurredAt: now - 7_200_000 }),
    entry("ahead", { source: "browser", occurredAt: now + 60_000 }),
  ]);
  assert.equal(store.list({}).storage.oldestAt, now - 7_200_000);
  assert.equal(store.list({}).storage.latestAt, now + 60_000);
  const expected = store.list({}).storage;
  store.close();
  store = new JournalStore(directory, { now: () => now });
  t.after(() => store.close());
  assert.deepEqual(store.list({}).storage, expected);
});

test("proxy listeners recover when the first resolved address cannot bind", async (t) => {
  let attempts = 0;
  let attemptFinished;
  const retried = new Promise((resolve) => {
    attemptFinished = resolve;
  });
  const server = createJournalServer(new JournalStore(withDirectory(t)), {
    proxyHost: "journal-proxy-ingress",
    proxyHttpPort: 0,
    proxyPort: 0,
    resolveProxyHost: async () => {
      if (++attempts === 1) return "192.0.2.1";
      attemptFinished();
      return "127.0.0.1";
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/health";
  const health = async () => {
    const response = await fetch(url);
    await response.body.cancel();
    return response.status;
  };
  assert.equal(await health(), 503);
  await retried;
  assert.equal(await health(), 200);
  assert.equal(attempts, 2);
});

test("related searches use exact indexed fields and never expand an owner lookup", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const commandId = randomUUID(),
    runId = randomUUID(),
    owner = "c".repeat(64);
  store.append([
    entry("one", { commandId, runId, owner }),
    entry("two", { runId }),
    entry(runId),
    entry(commandId),
  ]);
  const q = (match, requestId) =>
    parseQuery(new URLSearchParams({ match, requestId }));
  assert.deepEqual(
    store.list(q("runId", runId)).records.map((r) => r.requestId),
    ["two", "one"],
  );
  assert.deepEqual(
    store.list(q("commandId", commandId)).records.map((r) => r.requestId),
    ["one"],
  );
  assert.equal(store.list({ requestId: runId, owner }).records.length, 0);
  assert.equal(
    parseQuery(
      new URLSearchParams({ match: "runId", requestId: runId, owner }),
    ),
    null,
  );
  assert.equal(
    parseQuery(new URLSearchParams({ match: "other", requestId: runId })),
    null,
  );
  assert.equal(
    store.list({ ...q("runId", runId), cursor: ["", "9", "1"] }).cursorExpired,
    true,
  );
  for (const field of ["runId", "commandId"]) {
    const plan = store.active.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM entries WHERE json_extract(record, '$." +
          field +
          "') = ? ORDER BY id DESC LIMIT 50",
      )
      .all(runId);
    assert.match(
      plan[0].detail,
      /USING (?:COVERING )?INDEX entries_(?:run|command)_id/,
    );
  }
});
test("MCP lookup includes the failed API step and never joins by time or broadens agent scope", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const owner = "b".repeat(64);
  store.append([
    entry("unrelated"),
    entry("first"),
    entry("last", { status: 200 }),
    entry("tool", { source: "mcp", upstreamRequestId: "first", owner }),
    entry("tool", { source: "mcp", upstreamRequestId: "last", owner }),
    entry("tool", { source: "mcp", upstreamRequestId: "first", owner }),
  ]);
  const response = store.list({ requestId: "tool" });
  assert.deepEqual(response.linked.map((r) => r.requestId).sort(), [
    "first",
    "last",
  ]);
  assert.equal(response.records.length, 3);
  assert.equal(store.list({ requestId: "tool", owner }).linked, undefined);
  assert.equal(store.list({ requestId: "first" }).linked, undefined);
});
test("all four sources retain only bounded fields and support exact lookup across a restart", (t) => {
  const directory = withDirectory(t),
    requestId = randomUUID();
  let store = new JournalStore(directory);
  const ctx = { section: "admin", token: "private", body: "private" };
  const proxyStatuses = [404, 413, 500, 502, 503, 504];
  const proxy = proxyStatuses.map((status) =>
    proxyRecord({ requestId, status, asset: status === 404 }),
  );
  store.append(
    [
      ...proxy,
      entry(requestId, {
        context: { batchSize: 2, cardId: randomUUID(), expectedVersion: 4 },
      }),
      entry(requestId, {
        source: "browser",
        event: "browser.chunk",
        context: ctx,
      }),
      entry(requestId, {
        source: "mcp",
        event: "tool.janosik_get_card",
        context: ctx,
      }),
      entry("other", { source: "browser", context: { section: "private" } }),
    ].map((row) => ({
      ...row,
      stack: "private",
      url: "private",
      payload: "private",
    })),
  );
  store.close();
  store = new JournalStore(directory);
  t.after(() => store.close());
  const { records } = store.list({ requestId });
  assert.equal(records.length, 9);
  assert.deepEqual(
    new Set(records.map((r) => r.source)),
    new Set(["api", "mcp", "browser", "proxy"]),
  );
  assert.deepEqual(
    records
      .filter((r) => r.source === "proxy")
      .map((r) => r.status)
      .sort(),
    proxyStatuses,
  );
  assert.deepEqual(records.find((r) => r.source === "browser").context, {
    section: "admin",
  });
  assert.equal(records.find((r) => r.source === "api").context.batchSize, 2);
  assert.equal(records.find((r) => r.source === "mcp").context, undefined);
  assert.doesNotMatch(JSON.stringify(store.list({})), /private/);
});

test("bounded enrichment prioritizes the first failure and reports missing or truncated links", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  store.append(Array.from({ length: 12 }, (_, i) => entry("api-" + i)));
  store.append(
    Array.from({ length: 12 }, (_, i) =>
      entry("tool", { source: "mcp", upstreamRequestId: "api-" + i }),
    ),
  );
  store.append([
    entry("missing", { source: "mcp", upstreamRequestId: "expired" }),
  ]);
  const page = store.list({ requestId: "tool" });
  assert.equal(page.incompleteLinks, true);
  assert.equal(page.linked.length, 8);
  assert.equal(page.linked[0].requestId, "api-0");
  assert.equal(store.list({ requestId: "missing" }).incompleteLinks, true);
});

test("reports a write outage to admins only, clears it on recovery and never logs recursively", async (t) => {
  let fail = true,
    attempts = 0;
  const store = {
    close() {},
    append(rows) {
      attempts++;
      if (fail) throw new Error("sensitive path");
      return rows.length;
    },
    list() {
      return { records: [] };
    },
  };
  const server = createJournalServer(store);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/records";
  const send = () =>
    fetch(url, { method: "POST", body: JSON.stringify([entry("outage")]) });
  assert.equal((await send()).ok, false);
  assert.deepEqual((await (await fetch(url)).json()).faults, ["write"]);
  const own = await (
    await fetch(url + "?requestId=outage&owner=" + "a".repeat(64))
  ).json();
  assert.deepEqual(own, { records: [] });
  assert.equal(attempts, 1);
  fail = false;
  assert.equal((await send()).ok, true);
  assert.equal((await (await fetch(url)).json()).faults, undefined);
  assert.equal(attempts, 2);
});

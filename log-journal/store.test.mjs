import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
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
import { proxyRecord, proxyPacket } from "./proxy.mjs";
import { createJournalServer } from "./server.mjs";

// Narrow unit fixtures can explicitly supply an authorization policy. The
// collector contract tests below use four independent real credentials.
const authorizeTestApi = (_req, role) => role !== "mcp";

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

test("collector disconnects retain only the status of sent headers", async (t) => {
  const store = new JournalStore(withDirectory(t));
  const server = createJournalServer(store, { authorize: authorizeTestApi });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  for (const status of [undefined, 200]) {
    const requestId = await new Promise((resolve, reject) => {
      server.once("request", (_req, res) => {
        const id = res.getHeader("X-Request-Id");
        res.once("close", () => resolve(id));
        if (status) res.writeHead(status);
        res.destroy();
      });
      const client = request(
        "http://127.0.0.1:" + server.address().port + "/records",
        { method: "POST" },
      );
      client.on("error", (error) => {
        if (error.code !== "ECONNRESET") reject(error);
      });
      // Leave the body incomplete so the collector cannot finish normally.
      client.write("[");
    });
    const { records } = store.list({ requestId });
    assert.equal(records.length, 1);
    assert.equal(records[0].code, "client_disconnected");
    assert.equal(records[0].context.response, "disconnected");
    assert.equal(records[0].status, status);
  }
});

test("collector accepts bounded, sanitized JSON and exact cross-source lookup", async (t) => {
  let clock = 100;
  const store = new JournalStore(withDirectory(t), { now: () => clock });
  const server = createJournalServer(store, { authorize: authorizeTestApi });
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
      entry("jnk_secret", { upstreamRequestId: "req-old" }),
      entry("reject", { event: "Bearer secret" }),
    ]),
    { accepted: 2, rejectedIndices: [2] },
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
  const all = [...recent.records, ...older.records];
  // Two ingests and the exact lookup each emitted a local receipt before pagination.
  assert.equal(older.records.length, 17);
  assert.equal(all.filter((r) => r.event === "journal.ingest").length, 2);
  assert.equal(all.filter((r) => r.event === "journal.read").length, 1);
  assert.equal(older.nextCursor, null);
  assert.equal(
    new Set(all.filter((r) => r.event === "move_card").map((row) => row.id))
      .size,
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

test("proxy responses link only fresh API requests and remain deduplicated across restart", (t) => {
  const directory = withDirectory(t);
  let store = new JournalStore(directory);
  const api = randomUUID(),
    edge = "b".repeat(32),
    cached = "c".repeat(32);
  store.append([entry(api, { status: 200 })]);
  const packet = {
    request_id: edge,
    status: 206,
    method: "GET",
    proxy: "nginx",
    duration: 0.123,
    route: "asset",
    cache: "MISS",
    upstream_id: api,
    uri: "private",
    response_id: "private",
  };
  const proxy = proxyPacket(
    Buffer.from("<190>Dec  9 12:34:56 janosik: " + JSON.stringify(packet)),
  );
  assert.equal(store.appendProxy(proxy), true);
  assert.equal(store.appendProxy(proxy), false);
  store.appendProxy(
    proxyPacket(
      Buffer.from(
        JSON.stringify({
          ...packet,
          request_id: cached,
          cache: "HIT",
        }),
      ),
    ),
  );
  store.close();
  store = new JournalStore(directory);
  t.after(() => store.close());
  assert.equal(store.appendProxy(proxy), false);
  const fromEdge = store.list({ requestId: edge });
  assert.equal(fromEdge.records.length, 1);
  assert.equal(fromEdge.records[0].durationMs, 123);
  assert.equal(fromEdge.records[0].level, "info");
  assert.deepEqual(fromEdge.records[0].context, {
    proxy: "nginx",
    method: "GET",
    route: "asset",
    stage: "gateway",
    cache: "miss",
    response: "complete",
  });
  assert.equal(fromEdge.linked[0].requestId, api);
  assert.equal(store.list({ requestId: api }).records.length, 2);
  assert.equal(store.list({ requestId: cached }).linked, undefined);
  assert.equal(
    store.list({ requestId: edge, owner: "a".repeat(64) }).records.length,
    0,
  );
  assert.doesNotMatch(JSON.stringify(store.list({})), /private/);
});

test("implicit HEAD keeps the registered GET template only", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  store.append(
    ["health", "cards/private"].map((route, i) =>
      entry("head" + i, {
        event: "health.head",
        status: 200,
        context: { method: "HEAD", route },
      }),
    ),
  );
  assert.equal(
    store.list({ requestId: "head0" }).records[0].context.route,
    "health",
  );
  assert.equal(
    store.list({ requestId: "head1" }).records[0].context.route,
    undefined,
  );
});

test("only static route classes survive the collector", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const context = {
    stage: "static",
    route: "docs",
    method: "GET",
    mode: "read",
    cache: "off",
  };
  store.append([
    entry("docs", {
      event: "frontend.static",
      context: { ...context, path: "private" },
    }),
    entry("other", {
      event: "frontend.static",
      context: { ...context, route: "/private" },
    }),
  ]);
  assert.deepEqual(
    store.list({ requestId: "docs" }).records[0].context,
    context,
  );
  assert.doesNotMatch(JSON.stringify(store.list({})), /private/);
});

test("the private proxy ingress records a status and rejects unknown shapes", async (t) => {
  const store = new JournalStore(withDirectory(t));
  const server = createJournalServer(store, {
    authorize: authorizeTestApi,
    proxyHost: "127.0.0.1",
    proxyHttpPort: 0,
  });
  const ready = once(server, "proxyListening");
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const proxy = `http://127.0.0.1:${(await ready)[0].port}`;
  const requestId = "f".repeat(32);
  assert.equal((await fetch(origin + "/proxy-gateway")).status, 404);
  assert.equal(
    (await fetch(`${proxy}/proxy-gateway?id=external&status=502`)).status,
    400,
  );
  assert.equal(
    (
      await fetch(
        `${proxy}/proxy-gateway?id=${requestId}&status=504&path=private&referrer=secret`,
      )
    ).status,
    200,
  );
  await fetch(`${proxy}/proxy-gateway?id=${requestId}&status=504`);
  const page = await (
    await fetch(`${origin}/records?requestId=${requestId}`)
  ).json();
  assert.equal(page.proxyDuplicates, 1);
  assert.equal(page.transportDropped.proxy, 1);
  const own = await (
    await fetch(
      `${origin}/records?requestId=${requestId}&owner=${"a".repeat(64)}`,
    )
  ).json();
  assert.deepEqual(own, { records: [] });
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].code, "gateway_timeout");
  assert.doesNotMatch(JSON.stringify(page.records), /private|secret/);
});

test("a stale retention editor cannot overwrite the current budget", async (t) => {
  const store = new JournalStore(withDirectory(t));
  const server = createJournalServer(store, { authorize: authorizeTestApi });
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
  for (const role of ["manage", "mcp", "write"])
    assert.equal(
      (await fetch(url + "/history?after=0:0:0", { headers: headers(role) }))
        .status,
      403,
    );
  const page = await (
    await fetch(url + "/history?after=0:0:0", { headers: headers("read") })
  ).json();
  assert.ok(page.records.some((r) => r.requestId === "test-mcp"));
  assert.ok(!page.records.some((r) => r.owner || r.context));
  assert.equal(
    (await fetch(url + "/history?after=wrong", { headers: headers("read") }))
      .status,
    400,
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

function interruption(responseRequestId, attemptId) {
  return {
    source: "browser",
    event: "browser.network",
    level: "warn",
    requestId: "web_" + randomUUID(),
    status: 200,
    context: { responseRequestId, attemptId, result: "interrupted" },
  };
}

test("context UUIDs allow upper-case digits without merging unequal attempts", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const requestId = randomUUID(),
    attemptId = "AABBCCDD-2233-4455-8877-EEFFAABBCCDD";
  const same = interruption(requestId, attemptId);
  store.append([
    entry(requestId, { status: 200, context: { attemptId } }),
    same,
    interruption(requestId, attemptId.toLowerCase()),
  ]);
  const found = store
    .list({ requestId })
    .records.filter((r) => r.source === "browser");
  assert.deepEqual(
    found.map((r) => r.requestId),
    [same.requestId],
  );
  assert.equal(
    store.history("0:0:0").records.find((r) => r.requestId === same.requestId)
      .parent,
    requestId,
  );
});
test("admin lookup pages matching browser attempts across segments without expanding owner access", (t) => {
  const directory = withDirectory(t);
  const requestId = randomUUID(),
    attemptId = randomUUID(),
    owner = "e".repeat(64);
  let store = new JournalStore(directory);
  t.after(() => store.close());
  const incidents = Array.from({ length: 53 }, () =>
    interruption(requestId, attemptId),
  );
  store.append([
    ...incidents.slice(0, 3),
    interruption(requestId, randomUUID()),
    interruption(randomUUID(), attemptId),
    interruption(requestId, undefined),
    { ...interruption(requestId, randomUUID()), upstreamRequestId: requestId },
  ]);
  // The HTTP detail is still queued. No unverified parent may be published.
  assert.deepEqual(store.list({ requestId }).records, []);
  const [delayed] = store.history("0:0:0").records;
  assert.equal(delayed.parent, undefined);
  assert.equal(delayed.attemptId, attemptId);
  assert.equal(delayed.responseRequestId, requestId);
  store.active.hasRelatedIndex = false;
  store.append([
    entry(requestId, {
      owner,
      eventId: randomUUID(),
      context: { attemptId },
      status: 200,
    }),
    ...incidents.slice(3),
  ]);
  assert.equal(store.segments.length, 2);
  store.close();
  store = new JournalStore(directory);
  const first = store.list({ requestId });
  assert.equal(first.records.length, 50);
  assert.ok(first.nextCursor);
  const second = store.list(
    parseQuery(new URLSearchParams({ requestId, cursor: first.nextCursor })),
  );
  assert.equal(second.nextCursor, null);
  const rows = [...first.records, ...second.records];
  assert.equal(rows.length, 54);
  assert.deepEqual(
    rows.filter((r) => r.source === "browser").map((r) => r.requestId),
    incidents.map((r) => r.requestId).reverse(),
  );
  const own = store.list({ requestId, owner });
  assert.equal(own.records.length, 1);
  assert.equal(own.records[0].source, "api");
  assert.equal(own.linked, undefined);
  const projected = store.history("0:0:0").records;
  assert.equal(projected.filter((r) => r.parent === requestId).length, 53);
  assert.ok(projected.every((r) => !r.owner && !r.context));
  assert.equal(projected[5].responseRequestId, undefined);
  const plan = store.active.db
    .prepare(
      `
    EXPLAIN QUERY PLAN SELECT id FROM entries WHERE id < ? AND source = 'browser'
      AND json_extract(record, '$.context.responseRequestId') = ?
      AND json_extract(record, '$.context.attemptId') IN (?)
  `,
    )
    .all(5, requestId, attemptId);
  assert.ok(plan.some((r) => r.detail.includes("entries_browser_response")));
});

test("browser correlation needs response headers and a matching attempt even through a proxy", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const requestId = randomUUID(),
    inner = randomUUID(),
    attemptId = randomUUID();
  const stale = randomUUID(),
    preHeader = randomUUID();
  store.append([
    entry(inner, { status: 200, context: { attemptId } }),
    entry(preHeader, { status: undefined, context: { attemptId } }),
    proxyRecord({ requestId, upstreamId: inner, status: 200 }),
    proxyRecord({
      requestId: stale,
      upstreamId: inner,
      status: 200,
      cache: "HIT",
    }),
    interruption(requestId, attemptId),
    interruption(requestId, randomUUID()),
    interruption(stale, attemptId),
    interruption(preHeader, attemptId),
  ]);
  const page = store.list({ requestId });
  assert.deepEqual(
    page.records.map((r) => r.source),
    ["browser", "proxy"],
  );
  assert.equal(page.linked[0].requestId, inner);
  for (const id of [stale, preHeader])
    assert.equal(store.list({ requestId: id }).records.length, 1);
  const history = store.history("0:0:0").records;
  assert.equal(
    history.filter((r) => r.source === "browser" && r.parent).length,
    1,
  );
  assert.ok(
    history
      .filter((r) => r.source !== "browser")
      .every((r) => !r.attemptId && !r.responseRequestId),
  );
});

test("internal calls with an HTTP status cannot verify a browser incident", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  for (const [event, stage] of [
    ["outbound.http", "outbound"],
    ["outbound.http", undefined],
    ["audit.write", "audit"],
    ["queue.mail", "worker"],
    ["runtime.dependency", "service"],
    ["background", "enqueue"],
  ]) {
    const requestId = randomUUID(),
      attemptId = randomUUID();
    store.append([
      entry(requestId, { event, context: { stage, attemptId }, status: 200 }),
      interruption(requestId, attemptId),
    ]);
    assert.equal(store.list({ requestId }).records.length, 1, event);
  }
  assert.ok(store.history("0:0:0").records.every((r) => !r.parent));
});

test("a full legacy segment can match browser attempts without adding the optional index", (t) => {
  const directory = withDirectory(t);
  const requestId = randomUUID(),
    attemptId = randomUUID(),
    runId = randomUUID();
  let store = new JournalStore(directory);
  store.append([
    entry(requestId, { status: 200, context: { attemptId }, runId }),
    interruption(requestId, attemptId),
  ]);
  store.active.db.exec("DROP INDEX entries_browser_response; VACUUM");
  const maxBytes = statSync(store.active.path).size;
  store.close();
  store = new JournalStore(directory, { maxBytes });
  t.after(() => store.close());
  assert.equal(
    store.active.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name='entries_browser_response'",
      )
      .get(),
    undefined,
  );
  assert.equal(store.list({ requestId }).records.length, 2);
  assert.equal(
    store.list({ requestId: runId, match: "runId" }).records.length,
    1,
  );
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
  const history = store.history("0:0:0").records;
  assert.equal(
    history.find((r) => r.requestId === "web-first").time,
    now - 7_200_000,
  );
  assert.equal(
    history.find((r) => r.requestId === "web-invalid-time").time,
    now,
  );
  assert.equal(store.list({}).storage.oldestAt, now - 7_200_000);
  assert.equal(store.list({}).storage.latestAt, now);
  assert.match(
    store.list({ requestId: "command-ref" }).records[0].commandId,
    /^cmd:[a-f0-9]{40}$/,
  );
  for (const requestId of [
    "test-external-reference",
    store.list({ requestId: "command-ref" }).records[0].commandId,
  ]) {
    const results = store.list({ match: "commandId", requestId });
    assert.equal(results.records[0].requestId, "command-ref");
    assert.doesNotMatch(JSON.stringify(results), /test-external-reference/);
  }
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
    authorize: authorizeTestApi,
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
    authorize: authorizeTestApi,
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

test("MCP pages include every explicit response, while an owner lookup never expands", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const owner = "a".repeat(64);
  const api = Array.from({ length: 72 }, (_, i) =>
    entry("api-" + i, { status: i === 30 ? 429 : 200 }),
  );
  store.append(api);
  store.append(
    api.map(({ requestId, status }) =>
      entry("tool", {
        source: "mcp",
        event: "upstream_response",
        upstreamRequestId: requestId,
        owner,
        code: status === 429 ? "rate_limited" : undefined,
        status,
      }),
    ),
  );
  const first = store.list({ requestId: "tool" });
  assert.equal(first.incompleteLinks, undefined);
  assert.equal(first.linked.length, 50);
  assert.equal(first.linked[0].requestId, "api-30");
  const second = store.list(
    parseQuery(
      new URLSearchParams({ requestId: "tool", cursor: first.nextCursor }),
    ),
  );
  assert.equal(second.nextCursor, null);
  assert.equal(second.linked.length, 22);
  assert.deepEqual(
    new Set([...first.linked, ...second.linked].map((row) => row.requestId)),
    new Set(api.map((row) => row.requestId)),
  );
  const own = store.list({ requestId: "tool", owner });
  assert.equal(own.records.length, 50);
  assert.equal(own.linked, undefined);
  const next = store.list(
    parseQuery(
      new URLSearchParams({ requestId: "tool", owner, cursor: own.nextCursor }),
    ),
  );
  assert.equal(next.nextCursor, undefined);
  assert.equal(next.linked, undefined);
  assert.equal(next.records.length, 22);
  assert.deepEqual(
    new Set([...own.records, ...next.records].map((r) => r.upstreamRequestId)),
    new Set(api.map((r) => r.requestId)),
  );
  assert.ok(
    next.records.every(
      (r) => !r.id && !r.owner && !r.context && r.source === "mcp",
    ),
  );
  assert.deepEqual(store.list({ requestId: "tool", owner: "b".repeat(64) }), {
    records: [],
  });
  store.append([
    entry("missing", { source: "mcp", upstreamRequestId: "expired" }),
  ]);
  assert.equal(store.list({ requestId: "missing" }).incompleteLinks, true);
});

test("old tool summaries cannot expose the previous session by either lookup ID", (t) => {
  const directory = withDirectory(t);
  let store = new JournalStore(directory);
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  const response = {
    source: "mcp",
    event: "upstream_response",
    status: 200,
    owner: first,
    upstreamRequestId: "first-api",
  };
  store.append([
    entry("first-api", { owner: first }),
    entry("second-start", response),
  ]);
  // Insert the pre-upgrade row and its stale SQLite index without calling
  // the current ingestion sanitizer.
  store.active.append([
    entry("second-start", {
      ...response,
      owner: second,
      event: "tool.janosik_start_session",
      code: "tool_completed",
      time: Date.now(),
    }),
  ]);
  store.close();
  store = new JournalStore(directory);
  t.after(() => store.close());
  const own = (requestId) => store.list({ requestId, owner: second });
  assert.deepEqual(own("first-api"), { records: [] });
  assert.equal(own("second-start").records.length, 1);
  assert.doesNotMatch(JSON.stringify(own("second-start")), /first-api/);
  const admin = store.list({ requestId: "second-start" });
  assert.equal(admin.linked.length, 1);
  assert.equal(admin.linked[0].requestId, "first-api");
  assert.equal(admin.records[0].upstreamRequestId, undefined);
  assert.equal(store.list({ requestId: "first-api" }).records.length, 2);
});

test("MCP stage and counters are admin-only and targets require a successful API response", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const owner = "a".repeat(64);
  const context = {
    transport: "stdio",
    stage: "api",
    tool: "janosik_get_card",
    mode: "read",
    attempt: 2,
    current: 13,
    boardId: randomUUID(),
    cardId: randomUUID(),
  };
  const response = {
    owner,
    source: "mcp",
    event: "upstream_response",
    context: { ...context, proof: "private", arguments: { path: "private" } },
  };
  store.append([
    entry("success", { ...response, status: 200 }),
    entry("failure", { ...response, status: 404 }),
    entry("foreign", {
      ...response,
      context: { ...context, tool: "private", mode: "private", attempt: -1 },
    }),
  ]);
  const read = (requestId) => store.list({ requestId }).records[0].context;
  assert.deepEqual(read("success"), context);
  assert.equal(read("failure").cardId, undefined);
  assert.equal(read("failure").boardId, undefined);
  assert.equal(read("foreign").attempt, undefined);
  assert.doesNotMatch(JSON.stringify(store.list({})), /private/);
  assert.equal(
    store.list({ requestId: "success", owner }).records[0].context,
    undefined,
  );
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
  const server = createJournalServer(store, { authorize: authorizeTestApi });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/records";
  const send = () =>
    fetch(url, { method: "POST", body: JSON.stringify([entry("outage")]) });
  assert.equal((await send()).ok, false);
  assert.deepEqual((await (await fetch(url)).json()).faults, [
    "write",
    "receipt",
  ]);
  const own = await (
    await fetch(url + "?requestId=outage&owner=" + "a".repeat(64))
  ).json();
  assert.deepEqual(own, { records: [] });
  assert.equal(attempts, 4); // One delivery and three local receipts.
  fail = false;
  assert.equal((await send()).ok, true);
  assert.equal((await (await fetch(url)).json()).faults, undefined);
  assert.equal(attempts, 7); // One delivery and two more receipts.
});

test("new events stay searchable when a legacy unindexed segment gains headroom", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  store.append([entry("old")]);
  const legacy = store.active;
  legacy.hasRelatedIndex = false;
  store.setRetention(200);
  const runId = randomUUID();
  store.append([entry("fresh", { runId })]);
  assert.notEqual(store.active, legacy);
  assert.equal(
    store.list({ match: "runId", requestId: runId }).records[0]?.requestId,
    "fresh",
  );
  assert.equal(store.list({ requestId: "old" }).records.length, 1);
});

test("collector records every real request locally without a loop or search data", async (t) => {
  const store = new JournalStore(withDirectory(t));
  const server = createJournalServer(store, { authorize: authorizeTestApi });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const ids = [];
  for (const [path, event] of [
    ["/health", "journal.health"],
    ["/records?requestId=secret", "journal.read"],
    ["/missing", "journal.unknown"],
  ]) {
    const res = await fetch(base + path);
    await res.text();
    const requestId = res.headers.get("x-request-id");
    ids.push(requestId);
    assert.ok(requestId);
    const page = store.list({ requestId });
    assert.equal(page.records.length, 1);
    assert.equal(page.records[0].event, event);
    assert.doesNotMatch(JSON.stringify(page), /secret/);
  }
  assert.equal(new Set(ids).size, 3);
  assert.equal(store.list({}).records.length, 3);
});

test("a delivery receipt binds only accepted records and stays out of agent reads", async (t) => {
  const store = new JournalStore(withDirectory(t));
  const server = createJournalServer(store, {
    authorize: (_req, role) => role === "write",
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const owner = "b".repeat(64),
    requestId = randomUUID(),
    fake = randomUUID();
  const response = await fetch(
    "http://127.0.0.1:" + server.address().port + "/records",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        entry(requestId, { owner, deliveryId: fake }),
        { source: "api", event: "invalid event" },
      ]),
    },
  );
  assert.deepEqual(await response.json(), {
    accepted: 1,
    rejectedIndices: [1],
  });
  const deliveryId = response.headers.get("x-request-id");
  assert.ok(deliveryId && deliveryId !== fake);
  const items = store.list({ requestId }).records;
  assert.equal(items.length, 1);
  assert.equal(items[0].deliveryId, deliveryId);
  const [receipt] = store.list({ requestId: deliveryId }).records;
  assert.equal(receipt.event, "journal.ingest");
  assert.equal(receipt.code, "journal_partial");
  assert.equal(receipt.level, "warn");
  assert.deepEqual(receipt.context, {
    count: 1,
    batchSize: 2,
    publisher: "api",
    response: "complete",
  });
  const [own] = store.list({ requestId, owner }).records;
  assert.equal(own.deliveryId, undefined);
  assert.equal(store.list({ requestId: deliveryId, owner }).records.length, 0);
});

test("retries deduplicate by attempt and parent traversal stays admin-only", (t) => {
  const directory = withDirectory(t),
    requestId = randomUUID(),
    parentRequestId = randomUUID(),
    owner = "a".repeat(64);
  const e = entry(requestId, {
    eventId: randomUUID(),
    owner,
    context: { parentRequestId },
  });
  let store = new JournalStore(directory);
  store.append([e, e]);
  store.close();
  store = new JournalStore(directory);
  try {
    store.append([e, { ...e, eventId: randomUUID() }]);
    assert.equal(store.list({ requestId }).records.length, 2);
    assert.equal(store.list({ requestId: parentRequestId }).records.length, 2);
    assert.equal(
      store.list({ requestId: parentRequestId, owner }).records.length,
      0,
    );
    assert.equal(
      JSON.stringify(store.list({ requestId })).includes(e.eventId),
      false,
    );
  } finally {
    store.close();
  }
});

test("keeps bounded attempt counters on outbound calls, audits and dependencies", (t) => {
  const store = new JournalStore(withDirectory(t));
  try {
    for (const event of [
      "outbound.smtp",
      "outbound.http",
      "audit.write",
      "runtime.dependency",
    ]) {
      store.append([
        entry(event, {
          event,
          context: { attempt: 2, maxAttempts: 8, secret: "not logged" },
        }),
      ]);
      assert.deepEqual(store.list({ requestId: event }).records[0].context, {
        attempt: 2,
        maxAttempts: 8,
      });
    }
  } finally {
    store.close();
  }
});

test("keeps the migration attempt and limit across a journal restart", (t) => {
  const directory = withDirectory(t);
  let store = new JournalStore(directory);
  try {
    const rows = [2, 9].map((attempt) =>
      entry("migration-" + attempt, {
        event: "runtime.deploy",
        code: "migrations_retry",
        context: { attempt, maxAttempts: 10, delayMs: 3000, secret: "omit" },
      }),
    );
    store.append(rows);
    store.close();
    store = new JournalStore(directory);
    for (const { requestId, context } of rows) {
      assert.deepEqual(store.list({ requestId }).records[0].context, {
        attempt: context.attempt,
        maxAttempts: 10,
        delayMs: 3000,
      });
    }
  } finally {
    store.close();
  }
});

test("uses the matching HTTP attempt, never the latest response sharing an ID", (t) => {
  const store = new JournalStore(withDirectory(t));
  const upstreamRequestId = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    requestId = randomUUID();
  const boardId = randomUUID(),
    cardId = randomUUID();
  const api = (attemptId, event) =>
    entry(upstreamRequestId, {
      event,
      context: { attemptId },
      status: 200,
      level: "info",
    });
  const reference = {
    source: "mcp",
    level: "info",
    event: "upstream_response",
    requestId,
    upstreamRequestId,
    status: 200,
    context: {
      attemptId: first,
      stage: "api",
      mode: "read",
      transport: "http",
      boardId,
      cardId,
    },
  };
  try {
    store.append([
      api(first, "boards.get"),
      reference,
      api(second, "users.get"),
    ]);
    assert.deepEqual(
      store.list({ requestId }).linked.map((row) => row.event),
      ["boards.get"],
    );
    const masked = { ...reference, status: 403 };
    store.append([masked]);
    const rows = store
      .history("0:0:0")
      .records.filter((r) => r.source === "mcp");
    assert.equal(rows[0].cardId, cardId);
    assert.equal(rows[0].mode, "read");
    assert.equal(rows[1].cardId, undefined);
    store.append([api(first, "cards.get")]);
    assert.equal(store.list({ requestId }).linked, undefined);
    assert.equal(store.list({ requestId }).incompleteLinks, true);
    const other = randomUUID();
    store.append([{ ...reference, requestId: other, context: undefined }]);
    assert.equal(store.list({ requestId: other }).linked, undefined);
    assert.equal(store.list({ requestId: other }).incompleteLinks, true);
  } finally {
    store.close();
  }
});

test("owner page size includes escaped text, structured data and a sealed cursor", (t) => {
  const store = new JournalStore(withDirectory(t));
  t.after(() => store.close());
  const owner = "a".repeat(64);
  const requestId = "r".repeat(128);
  const rows = Array.from({ length: 83 }, (_, index) =>
    entry(requestId, {
      source: "mcp",
      event: "upstream_response",
      owner,
      upstreamRequestId: String(index).padStart(128, "u"),
      code: "rate_limited",
      status: 429,
      runId: randomUUID(),
      commandId: randomUUID(),
      release: "a".repeat(40),
      context: { stage: "api", method: "GET" },
    }),
  );
  store.append([...rows, { ...rows[0], owner: "b".repeat(64) }]);
  const seen = [];
  let cursor;
  do {
    const page = store.list(
      parseQuery(
        new URLSearchParams({
          owner,
          requestId,
          ...(cursor ? { cursor } : {}),
        }),
      ),
    );
    assert.ok(page.records.length > 0 && page.records.length < 50);
    assert.ok(page.records.every((r) => !r.owner && !r.context && !r.id));
    const data = {
      records: page.records,
      ...(page.nextCursor ? { nextCursor: "f." + "a".repeat(66) } : {}),
    };
    const envelope = JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    });
    assert.ok(envelope.length <= 24_000);
    seen.push(...page.records.map((r) => r.upstreamRequestId));
    assert.ok(seen.length <= rows.length);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(
    seen,
    rows.toReversed().map((r) => r.upstreamRequestId),
  );
});

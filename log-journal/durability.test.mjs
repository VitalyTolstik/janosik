import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createJournalAuthorization } from "./auth.mjs";
import { createJournalServer } from "./server.mjs";
import { JournalStore } from "./store.mjs";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "journal-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const files = (dir) =>
  Object.fromEntries(
    ["write", "mcp", "read", "manage"].map((role) => [role, join(dir, role)]),
  );
const event = (requestId, fields = {}) => ({
  source: "mcp",
  level: "info",
  event: "mcp_call",
  requestId,
  ...fields,
});
const origin = (server) => "http://127.0.0.1:" + server.address().port;
const start = async (dir, authorize) => {
  const server = createJournalServer(new JournalStore(dir), { authorize });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
};
const stop = (server) => new Promise((resolve) => server.close(resolve));

test("an absent, partial or reused credential fails before any store or listener opens", (t) => {
  const dir = temp(t);
  const credentials = files(dir);
  const value = "ac".repeat(32);
  for (const file of Object.values(credentials)) writeFileSync(file, value);
  assert.throws(() => createJournalServer({}), /authorization/);
  assert.throws(() => createJournalAuthorization({}), /credentials/);
  for (const selected of [[], ["manage"], Object.keys(credentials)]) {
    const env = {
      HOST: "127.0.0.1",
      PORT: "0",
      JANOSIK_JOURNAL_DIR: join(dir, "unopened"),
    };
    for (const role of selected)
      env["JANOSIK_JOURNAL_" + role.toUpperCase() + "_TOKEN_FILE"] =
        credentials[role];
    const result = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        fileURLToPath(new URL("./server.mjs", import.meta.url)),
      ],
      { env, timeout: 3000, encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stderr), {
      event: "journal_health",
      code: "journal_credentials_invalid",
    });
    assert.equal(result.stdout, "");
    assert.equal(
      statSync(env.JANOSIK_JOURNAL_DIR, { throwIfNoEntry: false }),
      undefined,
    );
  }
});

test("rotating all roles rejects the old grants and restores publication with the new files", async (t) => {
  const dir = temp(t),
    paths = files(dir);
  const headers = () =>
    Object.fromEntries(
      Object.entries(paths).map(([role, file]) => [
        role,
        { Authorization: "Bearer " + readFileSync(file, "utf8") },
      ]),
    );
  let server = await start(dir, createJournalAuthorization(paths));
  const old = headers();
  const post = (headers) =>
    fetch(origin(server) + "/records", {
      method: "POST",
      headers,
      body: JSON.stringify([event("test")]),
    });
  try {
    assert.equal((await post(old.mcp)).status, 200);
  } finally {
    await stop(server);
  }
  for (const [i, file] of Object.values(paths).entries())
    writeFileSync(file, String(i + 1).repeat(64));
  server = await start(dir, createJournalAuthorization(paths));
  try {
    const next = headers();
    for (const role of Object.keys(old)) {
      const [method, path] =
        role === "read"
          ? ["GET", "/records"]
          : role === "manage"
            ? ["PUT", "/retention"]
            : ["POST", "/records"];
      assert.equal(
        (await fetch(origin(server) + path, { method, headers: old[role] }))
          .status,
        403,
      );
    }
    assert.equal((await post(next.read)).status, 403);
    assert.equal((await post(next.mcp)).status, 200);
    const page = await (
      await fetch(origin(server) + "/records?requestId=test", {
        headers: next.read,
      })
    ).json();
    assert.equal(page.records.length, 2);
  } finally {
    await stop(server);
  }
});

function rotate(store, label) {
  const number = store.active.number;
  for (let i = 0; store.active.number === number; i++) {
    assert.ok(i < 500);
    store.append(
      Array.from({ length: 20 }, (_, j) => event(label + "-" + i + "-" + j)),
    );
  }
}

test("initial catch-up only claims coverage for the observable interval", (t) => {
  const directory = temp(t);
  let clock = 100;
  const options = { maxFiles: 2, maxBytes: 96 * 1024, now: () => ++clock };
  let store = new JournalStore(directory, options);
  assert.deepEqual(store.history("0:0:0", 50), {
    checkpoint: "0:0:0",
    records: [],
    more: false,
    gap: false,
  });
  store.append([event("old")]);
  assert.equal(store.history("0:0:0").gap, false);
  rotate(store, "second");
  assert.equal(store.history("0:0:0", 50).gap, false);
  rotate(store, "third");
  assert.equal(store.history("0:0:0").gap, true);
  store.close();
  store = new JournalStore(directory, options);
  try {
    assert.equal(store.history("0:0:0", 50).gap, true);
    const after = store.segments[0].firstAt + 1;
    assert.equal(store.history("0:0:0", after).gap, false);
    let page = store.history("0:0:0");
    while (page.more) page = store.history(page.checkpoint);
    const checkpoint = page.checkpoint;
    assert.ok(checkpoint.length <= 60);
    rotate(store, "fourth");
    assert.equal(store.history(checkpoint).gap, false);
    store.close();
    store = new JournalStore(directory, options);
    assert.equal(store.history(checkpoint).gap, false);
  } finally {
    store.close();
  }
});

test("a restored active file is replayed, even if its old checkpoint position has been reused", (t) => {
  const directory = temp(t),
    backup = join(directory, "saved");
  const opts = { now: () => 1000 };
  let store = new JournalStore(directory, opts);
  store.append([event("common")]);
  const path = store.active.path;
  copyFileSync(path, backup);
  store.append([event("second"), event("third")]);
  const original = store.history("0:0:0");
  assert.equal(store.history(original.checkpoint).gap, false);
  store.close();
  for (const count of [1, 2, 3]) {
    copyFileSync(backup, path);
    store = new JournalStore(directory, opts);
    store.append(
      Array.from({ length: count }, (_, i) => event("replacement-" + i)),
    );
    const repaired = store.history(original.checkpoint);
    assert.equal(repaired.gap, true);
    assert.equal(repaired.records.length, 1 + count);
    assert.equal(repaired.records[0].id, original.records[0].id);
    assert.equal(repaired.records[1].requestId, "replacement-0");
    store.close();
    store = new JournalStore(directory, opts);
    const unchanged = store.history(repaired.checkpoint);
    assert.equal(unchanged.gap, false);
    assert.deepEqual(unchanged.records, []);
    store.close();
  }
});

test("replacing part of an older segment invalidates a later checkpoint and catches new rows", (t) => {
  const directory = temp(t),
    options = { maxBytes: 96 * 1024, now: () => 2000 };
  let store = new JournalStore(directory, options);
  store.append([event("old"), event("replace"), event("unchanged")]);
  const path = store.active.path;
  rotate(store, "later");
  let page = store.history("0:0:0");
  while (page.more) page = store.history(page.checkpoint);
  store.close();
  const older = new DatabaseSync(path);
  older.exec(
    "UPDATE entries SET request_id='restored',record=json_set(record,'$.requestId','restored') WHERE id=2",
  );
  older.close();
  store = new JournalStore(directory, options);
  try {
    const repair = store.history(page.checkpoint);
    assert.equal(repair.gap, true);
    assert.equal(repair.records[1].requestId, "restored");
    assert.equal(store.history("0:0:0").gap, true);
    assert.equal(
      store.history(page.checkpoint.split(":").slice(0, 3).join(":")).gap,
      true,
    );
  } finally {
    store.close();
  }
});

test("large catch-up pages and sparse block boundaries are stable over restarts", (t) => {
  const directory = temp(t);
  let store = new JournalStore(directory);
  store.append(Array.from({ length: 2048 }, (_, i) => event("bulk-" + i)));
  let page = store.history("0:0:0");
  const seen = new Set();
  for (let i = 0; i < 8; i++) {
    assert.equal(page.gap, false);
    assert.equal(page.records.length, 256);
    for (const record of page.records) seen.add(record.requestId);
    if (i === 7) {
      store.append([event("next")]);
      store.close();
      store = new JournalStore(directory);
    }
    page = store.history(page.checkpoint);
  }
  assert.equal(seen.size, 2048);
  assert.equal(page.gap, false);
  assert.deepEqual(
    page.records.map((row) => row.requestId),
    ["next"],
  );
  store.close();
});

test("browser incident IDs survive eviction and publisher IDs stay isolated from client values", (t) => {
  const dir = temp(t),
    opts = { maxFiles: 2, maxBytes: 96 * 1024 };
  let store = new JournalStore(dir, opts);
  const requestId = "web_" + randomUUID();
  const first = event(requestId, {
    source: "browser",
    event: "browser.network",
    level: "warn",
    occurredAt: Date.now(),
  });
  store.append([first, first]);
  const original = store.history("0:0:0");
  assert.equal(original.records.length, 1);
  rotate(store, "second");
  rotate(store, "third");
  store.close();
  store = new JournalStore(dir, opts);
  try {
    assert.equal(store.list({ requestId }).records.length, 0);
    store.append([
      first,
      first,
      { ...first, event: "browser.chunk" },
      event(requestId),
    ]);
    const items = store.list({ requestId }).records;
    assert.equal(items.length, 3);
    let next = store.history(original.checkpoint);
    assert.equal(next.gap, true);
    const replay = [];
    while (true) {
      replay.push(...next.records.filter((row) => row.requestId === requestId));
      if (!next.more) break;
      next = store.history(next.checkpoint);
    }
    const incident = replay.find((row) => row.event === first.event);
    assert.notEqual(incident.id, original.records[0].id);
    assert.equal(incident.time, original.records[0].time);
    assert.equal(incident.requestId, original.records[0].requestId);
  } finally {
    store.close();
  }
});

test("bounded retention receipts reject stale saves after a complete size cycle and a restart", (t) => {
  const dir = temp(t);
  let store = new JournalStore(dir);
  const config = join(dir, "retention.json");
  const save = (segmentMiB, expectedSegmentMiB) => ({
    segmentMiB,
    expectedSegmentMiB,
    operationId: randomUUID(),
    expectedRevision: store.list({}).storage.retentionRevision,
  });
  const first = save(300, 100);
  const conflict = save(400, 200);
  assert.equal(store.applyRetention(conflict), false);
  assert.equal(store.applyRetention(first), true);
  assert.equal(store.applyRetention(save(100, 300)), true);
  const legacy = save(300, 100);
  delete legacy.expectedRevision;
  assert.equal(store.applyRetention(legacy), true);
  assert.equal(store.applyRetention(save(100, 300)), true);
  for (let i = 0; i < 270; i++)
    assert.equal(store.applyRetention(save(500, 200)), false);
  const recent = save(200, 100);
  assert.equal(store.applyRetention(recent), true);
  assert.equal(store.applyRetention(save(100, 200)), true);
  store.append([event("test")]);
  const { storage } = store.list({});
  assert.equal(storage.metadataBytes, statSync(config).size);
  assert.equal(
    storage.usedBytes,
    storage.files[0].bytes + storage.metadataBytes,
  );
  assert.ok(storage.metadataBytes < 32 * 1024);
  assert.equal(
    Object.keys(JSON.parse(readFileSync(config, "utf8")).operations).length,
    128,
  );
  store.close();
  store = new JournalStore(dir);
  try {
    assert.equal(store.applyRetention(recent), true);
    assert.equal(store.applyRetention(first), false);
    assert.equal(store.applyRetention(legacy), false);
    assert.equal(store.maxBytes, 100 * 1024 ** 2);
    assert.equal(store.applyRetention(save(200, 100)), true);
    assert.equal(store.applyRetention(conflict), false);
    assert.equal(store.maxBytes, 200 * 1024 ** 2);
  } finally {
    store.close();
  }
});

test("upgrading trims legacy approvals and refuses an ambiguous unversioned repeat", (t) => {
  const dir = temp(t);
  const operations = Object.fromEntries(
    Array.from({ length: 190 }, () => [
      randomUUID(),
      { segmentMiB: 200, expectedSegmentMiB: 100 },
    ]),
  );
  const config = join(dir, "retention.json");
  writeFileSync(config, JSON.stringify({ segmentMiB: 100, operations }));
  const store = new JournalStore(dir);
  try {
    const operationId = Object.keys(operations)[0];
    assert.equal(
      store.applyRetention({ operationId, ...operations[operationId] }),
      false,
    );
    assert.equal(store.maxBytes, 100 * 1024 ** 2);
    assert.equal(
      Object.keys(JSON.parse(readFileSync(config, "utf8")).operations).length,
      128,
    );
  } finally {
    store.close();
  }
});

test("mixed MCP batches expose precise rejection positions and retries deduplicate across restarts", async (t) => {
  const dir = temp(t),
    paths = files(dir),
    authorize = createJournalAuthorization(paths);
  const headers = (role) => ({
    Authorization: "Bearer " + readFileSync(paths[role], "utf8"),
  });
  const requestId = randomUUID(),
    transportId = randomUUID();
  const batch = [
    event(requestId, { transportId }),
    event("wrong", { source: "api", transportId: randomUUID() }),
    event("bad", { level: "invalid", transportId: randomUUID() }),
    event(requestId, { transportId: randomUUID() }),
  ];
  for (let round = 0; round < 2; round++) {
    const server = await start(dir, authorize);
    try {
      const url = origin(server) + "/records";
      const post = () =>
        fetch(url, {
          method: "POST",
          headers: headers("mcp"),
          body: JSON.stringify(batch),
        });
      for (let i = 0; i < 2; i++)
        assert.deepEqual(await (await post()).json(), {
          accepted: 2,
          rejectedIndices: [1, 2],
        });
      const page = await (
        await fetch(url + "?requestId=" + requestId, {
          headers: headers("read"),
        })
      ).json();
      assert.equal(page.rejected, 2);
      assert.equal(page.records.length, 2);
      assert.equal(page.transportDropped.mcp, 0);
      assert.doesNotMatch(JSON.stringify(page), /transportId/);
      assert.equal(
        (
          await (
            await fetch(url + "?requestId=wrong", { headers: headers("read") })
          ).json()
        ).records.length,
        0,
      );
    } finally {
      await stop(server);
    }
  }
});

test("old copy attempts never surface as commands, including through an owner-scoped query", (t) => {
  const store = new JournalStore(temp(t));
  t.after(() => store.close());
  const owner = "a".repeat(64),
    requestId = randomUUID(),
    commandId = randomUUID(),
    proposedId = randomUUID();
  const context = {
    tool: "janosik_duplicate_card",
    stage: "api",
    transport: "http",
    response: "complete",
    mode: "write",
  };
  const copy = event(requestId, {
    owner,
    commandId,
    event: "upstream_response",
    status: 200,
    context,
  });
  store.append([
    { ...copy, context: { ...context, commandConfirmed: true } },
    { ...copy, commandId: proposedId },
  ]);
  // Simulate a pre-upgrade indexed row with an unconfirmed proposal.
  store.active.db
    .prepare(
      "UPDATE entries SET record=json_set(record,'$.commandId',?) WHERE id=2",
    )
    .run(proposedId);
  const own = store.list({ requestId, owner }).records;
  assert.equal(own[0].commandId, undefined);
  assert.equal(own[1].commandId, commandId);
  assert.ok(own.every((row) => !row.context));
  assert.equal(
    store.list({ requestId: proposedId, match: "commandId" }).records.length,
    0,
  );
  assert.equal(
    store.list({ requestId: commandId, match: "commandId" }).records.length,
    1,
  );
  const rows = store.history("0:0:0").records;
  assert.equal(rows[0].commandConfirmed, true);
  assert.equal(rows[0].commandId, commandId);
  assert.equal(rows[1].commandId, undefined);
});

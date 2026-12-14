import assert from "node:assert/strict";
import test from "node:test";
import { HttpClient } from "./lib/http.mjs";
import { RunMetrics } from "./lib/metrics.mjs";

test("readBoard ignores a null x-board-seq header instead of turning it into 0", async () => {
  const client = new HttpClient({
    baseUrl: "http://example.test/api/v1",
    token: "",
    metrics: new RunMetrics("bootstrap"),
    fetchImpl: async () =>
      new Response(JSON.stringify({ id: "b1", seq: 7, columns: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const result = await client.readBoard("b1");
  assert.equal(result.seq, 7);
});

test("an external abort cancels an in-flight request and is not a network error", async () => {
  const metrics = new RunMetrics("abort");
  const controller = new AbortController();
  const client = new HttpClient({
    baseUrl: "http://example.test/api/v1",
    token: "",
    metrics,
    fetchImpl: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      }),
  });
  const pending = client.request("board.read", "/boards/b1", {
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending);
  const snapshot = metrics.snapshot({ durationMs: 1_000, agents: 1 });
  assert.equal(snapshot.requests, 1);
  assert.equal(snapshot.errors.aborted, 1);
  assert.equal(snapshot.errors.network, 0);
});

test("a claim-lease 400 is recorded as expected contention", async () => {
  const metrics = new RunMetrics("claim400");
  const client = new HttpClient({
    baseUrl: "http://example.test/api/v1",
    token: "jnk_x",
    metrics,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          message: "Card is claimed by another member until later",
          field: "action.claimedBy",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
  });
  await assert.rejects(
    client.claim("b1", {
      commandId: "claim-x",
      action: {
        type: "CLAIM_CARD",
        at: Date.now(),
        boardId: "b1",
        cardId: "c1",
        claimedBy: "u1",
        leaseUntil: Date.now() + 60_000,
      },
    }),
  );
  const snapshot = metrics.snapshot({ durationMs: 1_000, agents: 1 });
  assert.equal(snapshot.errors.badRequest400, 1);
  assert.equal(snapshot.errors.expected, 1);
  assert.equal(snapshot.errors.unexpected, 0);
  assert.equal(snapshot.errors.unexpected4xx, 0);
});

test("a 404 ready endpoint is an expected fallback, not an unexpected 4xx", async () => {
  const metrics = new RunMetrics("ready404");
  const client = new HttpClient({
    baseUrl: "http://example.test/api/v1",
    token: "jnk_x",
    metrics,
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: "not implemented" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const response = await client.readReady("b1");
  assert.equal(response.status, 404);
  const snapshot = metrics.snapshot({ durationMs: 1_000, agents: 1 });
  assert.equal(snapshot.errors.expected, 1);
  assert.equal(snapshot.errors.leaseConflict400, 0);
  assert.equal(snapshot.errors.readyFallback404, 1);
  assert.equal(snapshot.errors.unexpected4xx, 0);
  assert.equal(snapshot.errors.rate, 0);
});

test("a per-request timeout is counted as a network failure", async () => {
  const metrics = new RunMetrics("timeout");
  const client = new HttpClient({
    baseUrl: "http://example.test/api/v1",
    token: "",
    metrics,
    timeoutMs: 10,
    fetchImpl: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            const error = new Error("timed out");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      }),
  });
  await assert.rejects(client.request("board.read", "/boards/b1"));
  const snapshot = metrics.snapshot({ durationMs: 1_000, agents: 1 });
  assert.equal(snapshot.errors.network, 1);
  assert.equal(snapshot.errors.aborted, 0);
});

test("per-card path refreshes the version and leaves source indices and board sequence to the server", async () => {
  const writes = [];
  let version = 7;
  const client = new HttpClient({
    baseUrl: "http://example.test/api/v1",
    token: "fixture",
    metrics: new RunMetrics("targeted"),
    cardIntents: true,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/boards/board/cards/task/context") {
        return Response.json({ versions: { "card:task": version++ } });
      }
      writes.push([path, JSON.parse(init.body)]);
      return Response.json({ seq: 89 });
    },
  });
  await client.claim("board", {
    commandId: "claim",
    ifMatch: 4,
    action: { cardId: "task", at: 77, leaseUntil: 77777, claimedBy: "user" },
  });
  await client.move("board", {
    commandId: "move",
    ifMatch: 5,
    action: { cardId: "task", toColumnId: "done", fromIndex: 4, toIndex: 8 },
  });
  await client.claim("board", {
    commandId: "release",
    action: { cardId: "task", claimedBy: null },
  });
  assert.deepEqual(writes, [
    [
      "/api/v1/boards/board/cards/task/claim",
      {
        commandId: "claim",
        leaseMs: 77700,
        ifMatchVersions: { "card:task": 7 },
      },
    ],
    [
      "/api/v1/boards/board/cards/task/move",
      {
        commandId: "move",
        toColumnId: "done",
        ifMatchVersions: { "card:task": 8 },
      },
    ],
    [
      "/api/v1/boards/board/cards/task/claim",
      {
        commandId: "release",
        release: true,
        ifMatchVersions: { "card:task": 9 },
      },
    ],
  ]);
});
test("targeted requests cannot fall back to unguarded writes", async () => {
  let reads = 0;
  const client = new HttpClient({
    baseUrl: "http://example.test/api/v1",
    token: "fixture",
    metrics: new RunMetrics("targeted"),
    cardIntents: true,
    fetchImpl: async () => {
      reads++;
      return Response.json({ versions: { "card:other": 2 } });
    },
  });
  await assert.rejects(
    () =>
      client.move("board", {
        commandId: "move",
        action: { cardId: "task", toColumnId: "done" },
      }),
    /Missing card version/,
  );
  assert.equal(reads, 1);
});

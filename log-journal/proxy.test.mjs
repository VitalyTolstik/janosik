import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { proxyEvents, proxyContext } from "./proxy.mjs";
const packet = (proxy, fields) =>
  Buffer.from(
    JSON.stringify({
      proxy,
      route: "api",
      request_id: randomUUID(),
      status: 200,
      ...fields,
    }),
  );

test("nginx retries preserve failures, distinct timings and deduplication IDs", () => {
  const data = packet("nginx", {
    attempt_time: "0.001, 1.042, 0.010",
    header_time: "-, 1.002, 0.003",
    attempt_status: "502, 503, 200",
    timeout_ms: 90000,
  });
  const rows = proxyEvents(data);
  assert.deepEqual(rows, proxyEvents(data));
  const [edge, ...attempts] = rows;
  assert.deepEqual(
    attempts.map((row) => row.status),
    [undefined, 503, 200],
  );
  assert.deepEqual(
    attempts.map((row) => row.durationMs),
    [1, 1042, 10],
  );
  assert.deepEqual(
    attempts.map((row) => row.level),
    ["error", "error", "info"],
  );
  assert.equal(new Set(rows.map((row) => row.requestId)).size, 4);
  for (const step of attempts) {
    assert.equal(step.context.parentRequestId, edge.requestId);
    assert.deepEqual(proxyContext(step.context), step.context);
  }
});

test("Caddy supplies only the last latency and counts retries separately", () => {
  const [edge, one, two, three] = proxyEvents(
    packet("caddy", {
      retries: 2,
      attempt_ms: 44.75,
      header_ms: 13.12,
      attempt_status: 200,
      duration: 1,
    }),
  );
  assert.equal(three.durationMs, 45);
  assert.equal(three.status, 200);
  assert.equal(three.context.attempt, 3);
  for (const step of [one, two]) {
    assert.equal(step.status, undefined);
    assert.equal(step.context.parentRequestId, edge.requestId);
    assert.equal(step.code, "outbound_no_response");
    assert.equal(step.durationMs, undefined);
  }
});

test("cache hits, malformed metadata and local body refusals create no API request", () => {
  for (const data of [
    packet("nginx", {
      cache: "HIT",
      attempt_time: "1",
      attempt_status: "200",
      header_time: "1",
    }),
    packet("caddy", { retries: 1e9 }),
    packet("caddy", { status: 413, retries: null }),
    packet("nginx", {
      attempt_time: "private",
      header_time: "private",
      attempt_status: "private",
    }),
  ])
    assert.equal(proxyEvents(data).length, 1);
  const [, timeout] = proxyEvents(
    packet("nginx", {
      status: 504,
      attempt_time: "10",
      attempt_status: "504",
      header_time: "-",
    }),
  );
  assert.equal(timeout.status, undefined);
  assert.equal(timeout.context.result, "timeout");
});

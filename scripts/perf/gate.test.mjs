import assert from "node:assert/strict";
import test from "node:test";
import { checkCapacity } from "./lib/gate.mjs";

function report(agents = 50, boards = 1, cadenceMs = 10000) {
  return {
    label: "capacity-" + (agents === 50 ? "pr" : agents === 100 ? "C" : "A"),
    mode: "real",
    driver: "http",
    status: "ok",
    config: {
      seed: 200001,
      tokenCount: agents,
      allowSharedIdentity: false,
      recycle: true,
      cardIntents: true,
      resolvedBoards: Array.from({ length: boards }, (_, i) => String(i)),
    },
    scenarios: [
      {
        id: "S2",
        status: "ok",
        config: {
          jitter: 0.2,
          burst: false,
          durationMs: 120000,
          agents,
          cadenceMs,
        },
        summary: {
          durationMs: 118000,
          requests: 1000,
          cycles: 40,
          errors: {
            server5xx: 5,
            rateLimited429: 5,
            network: 0,
            conflict409: 100,
          },
          latency: { p95: 200 },
        },
      },
    ],
  };
}
test("PR allows the boundary, counts 429 and 5xx together and reports conflicts separately", () => {
  const ready = report();
  assert.equal(checkCapacity(ready, "pr", 100).conflicts, 100);
  ready.scenarios[0].summary.errors.server5xx++;
  assert.throws(() => checkCapacity(ready, "pr", 100), /exceed 1%/);
  assert.throws(() => checkCapacity(report(), "pr", 99.99), /p95/);
});
for (const [key, fixture] of [
  ["C", report(100, 1, 20000)],
  ["A", report(500, 20)],
]) {
  test("nightly " + key + " rejects regressions above 20%", () => {
    fixture.scenarios[0].summary.latency.p95 = 120;
    assert.equal(checkCapacity(fixture, key, 100).limit, 120);
    assert.throws(() => checkCapacity(fixture, key, 99.99), /p95/);
  });
}
test("rejects mock, partial, mismatched and empty reports", () => {
  for (const change of [
    (r) => (r.status = "partial"),
    (r) => (r.mode = "mock"),
    (r) => r.config.tokenCount--,
    (r) => (r.label = "capacity-A"),
    (r) => r.config.seed++,
    (r) => (r.scenarios[0].config.jitter = 0),
    (r) => (r.scenarios[0].summary.durationMs = 3000),
    (r) => (r.scenarios[0].summary.cycles = 0),
    (r) => r.scenarios[0].summary.errors.network++,
    (r) => delete r.scenarios[0].summary.errors.rateLimited429,
    (r) => (r.scenarios[0].summary.latency.p95 = NaN),
  ]) {
    const r = report();
    change(r);
    assert.throws(() => checkCapacity(r, "pr", 100));
  }
  assert.throws(() => checkCapacity(report(), "C", 100));
  assert.throws(() => checkCapacity(report(), "pr", undefined));
});

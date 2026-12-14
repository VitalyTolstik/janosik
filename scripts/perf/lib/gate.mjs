// Compare only complete two-minute HTTP runs with the same load shape.
import assert from "node:assert/strict";
export function compareCapacity(report, profile, control) {
  const reference = control.scenarios[0].summary.latency.p95;
  // Validate workload shape, completed work and error limits for both runs.
  checkCapacity(control, profile, reference);
  return checkCapacity(report, profile, reference);
}

export function checkCapacity(report, profile, baselineP95) {
  const shape = { pr: [50, 1, 10000], C: [100, 1, 20000], A: [500, 20, 10000] };
  assert(Object.hasOwn(shape, profile), "Unknown load profile");
  const [agents, boards, cadence] = shape[profile];
  assert(
    Number.isFinite(baselineP95) && baselineP95 > 0,
    "Invalid reference p95",
  );
  assert.equal(report.mode, "real");
  assert.equal(report.driver, "http");
  assert.equal(report.status, "ok");
  assert.equal(report.scenarios.length, 1);
  assert.equal(report.label, "capacity-" + profile);
  assert.equal(report.config.seed, 200001);
  assert.equal(report.config.tokenCount, agents);
  assert.equal(report.config.allowSharedIdentity, false);
  assert.equal(report.config.recycle, true);
  assert.equal(report.config.cardIntents, true);
  assert.equal(report.scenarios[0].config.burst, false);
  assert.equal(new Set(report.config.resolvedBoards).size, boards);
  const [{ id, status, config, summary: s }] = report.scenarios;
  assert.equal(id, "S2");
  assert.equal(status, "ok");
  assert.equal(config.agents, agents);
  assert.equal(config.jitter, 0.2);
  assert.equal(config.cadenceMs, cadence);
  assert.equal(config.durationMs, 120000);
  assert(
    Number.isFinite(s.durationMs) && s.durationMs >= 110000,
    "Truncated measurement",
  );
  assert(Number.isSafeInteger(s.cycles) && s.cycles > 0, "No completed work");
  assert(
    Number.isSafeInteger(s.requests) && s.requests > 0,
    "Missing requests",
  );
  const {
    server5xx,
    rateLimited429,
    network,
    aborted,
    conflict409,
    leaseConflict400,
  } = s.errors;
  for (const count of [
    server5xx,
    rateLimited429,
    network,
    aborted,
    conflict409,
    leaseConflict400,
  ])
    assert(
      Number.isSafeInteger(count) && count >= 0 && count <= s.requests,
      "Bad error counter",
    );
  const p95 = s.latency.p95;
  assert(Number.isFinite(p95) && p95 > 0, "Invalid measured p95");
  const limit = baselineP95 * (profile === "pr" ? 2 : 1.2);
  assert.equal(network, 0, "Transport failures");
  assert(
    (server5xx + rateLimited429) * 100 <= s.requests,
    "5xx and 429 exceed 1%",
  );
  assert(p95 <= limit, `p95 ${p95} ms exceeds ${limit.toFixed(3)} ms`);
  return {
    profile,
    agents,
    boards,
    requests: s.requests,
    cycles: s.cycles,
    conflicts: conflict409 + leaseConflict400,
    conflict409,
    leaseConflict400,
    aborted,
    server5xx,
    rateLimited429,
    p95,
    baselineP95,
    limit,
  };
}

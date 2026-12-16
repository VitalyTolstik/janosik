import assert from "node:assert/strict";
import test from "node:test";
import baseline from "./baselines.json" with { type: "json" };
import { resolveReference } from "./resolve-reference.mjs";

const candidate = "1".repeat(40);
const prior = "2".repeat(40);
const env = { GITHUB_SHA: candidate, DEFAULT_BRANCH: "main" };

test("the most recent successful nightly on another revision wins", () => {
  const resolved = resolveReference(env, (branch) => {
    assert.equal(branch, "main");
    return [
      { headSha: "3".repeat(40), createdAt: "2026-12-01T04:30:00Z" },
      { headSha: candidate, createdAt: "2026-12-03T04:30:00Z" },
      { headSha: prior, createdAt: "2026-12-02T04:30:00Z" },
    ];
  });
  assert.equal(resolved.sha, prior);
});

test("manual comparisons use an exact base revision without a history request", () => {
  const manual = (BASE_SHA) =>
    resolveReference({ ...env, BASE_SHA }, assert.fail);
  assert.equal(manual("B".repeat(40)).sha, "b".repeat(40));
  for (const bad of [
    candidate,
    "main",
    "abcdef0",
    prior + "\nsha=value",
    " ",
  ]) {
    assert.throws(() => manual(bad), /SHA|control/);
  }
});

test("a new installation uses the checked-in control and never compares a revision to itself", () => {
  assert.equal(resolveReference(env, () => []).sha, baseline.revision);
  assert.throws(
    () => resolveReference({ ...env, GITHUB_SHA: baseline.revision }, () => []),
    /distinct/,
  );
});

test("failed requests and invalid history block the comparison", () => {
  assert.throws(
    () =>
      resolveReference(env, () => {
        throw new Error("offline");
      }),
    /offline/,
  );
  assert.throws(
    () => resolveReference(env, () => [{ headSha: "main" }]),
    /SHA/,
  );
});

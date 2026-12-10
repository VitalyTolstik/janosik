import assert from "node:assert/strict";
import { test } from "node:test";

import { readQuarantine } from "./quarantine.ts";

const today = new Date("2026-12-11T12:00:00Z");
const entry = {
  ticket: "JC-123",
  owner: "@qa-owner",
  since: "2026-12-10",
  expires: "2026-12-17",
};

test("only a currently registered ticket is quarantined", () => {
  const { pattern } = readQuarantine(today, [entry]);
  assert.match("spec example @quarantine:JC-123 @other", pattern);
  assert.doesNotMatch("spec example @quarantine:JC-1234", pattern);
  assert.doesNotMatch("spec example @quarantine:JC-124", pattern);
  assert.doesNotMatch("spec example @quarantine", pattern);
});

test("expired tests rejoin the regular suite", () => {
  const expired = { ...entry, expires: "2026-12-11" };
  assert.deepEqual(readQuarantine(today, [expired]), {
    active: [],
    expired: [expired],
    pattern: undefined,
  });
});

test("requires a real date, a responsible owner and a window up to seven days", () => {
  for (const change of [
    { owner: "" },
    { expires: "2026-12-18" },
    { expires: "2026-12-32" },
    { since: "2026-12-12" },
  ]) {
    assert.throws(() => readQuarantine(today, [{ ...entry, ...change }]));
  }
  assert.throws(() => readQuarantine(today, [entry, entry]));
});

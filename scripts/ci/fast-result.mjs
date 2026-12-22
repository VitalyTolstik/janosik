import assert from "node:assert/strict";
import { env } from "node:process";

// Keep the gate independent of the classifier. A missing output must not
// silently deselect a job, even while the base and head differ.
const optional = {
  desktop: ["desktop"],
  "desktop-ui": ["desktop_ui"],
  ui: ["ui", "ui_all"],
  api: ["security", "cards", "migrations", "shared"],
  consumer: ["consumer"],
  deploy: ["deploy"],
  build: ["extended"],
};
const flags = [
  "docs_only",
  "desktop_only",
  "video",
  "mcp_build",
  ...Object.values(optional).flat(),
];

/** A skipped job is acceptable only if the plan explicitly excluded it. */
export function verifyResults(event, needs) {
  assert.ok(["push", "pull_request"].includes(event), "Unexpected trigger");
  const pr = event === "pull_request";
  const plan = needs.scope?.outputs;
  if (pr) {
    assert.equal(
      needs.scope?.result,
      "success",
      "Classification did not succeed",
    );
    for (const key of flags) {
      assert.ok(
        ["true", "false"].includes(plan?.[key]),
        "Invalid or missing flag " + key,
      );
    }
    if (plan.docs_only === "true") {
      assert.ok(
        flags.every((key) => key === "docs_only" || plan[key] === "false"),
        "Inconsistent docs plan",
      );
    }
    if (plan.desktop_only === "true") {
      assert.ok(
        plan.desktop === "true" || plan.desktop_ui === "true",
        "Missing desktop checks",
      );
      assert.ok(
        flags.every(
          (key) => key.startsWith("desktop") || plan[key] === "false",
        ),
        "Inconsistent desktop plan",
      );
    }
    if (plan.ui_all === "true")
      assert.equal(plan.ui, "true", "Missing UI tests");
  }

  const code =
    pr && plan.docs_only === "false" && plan.desktop_only === "false";
  const expected = {
    static: true,
    scope: pr,
    types: code,
    backend: code,
    packages: code,
  };
  for (const [job, keys] of Object.entries(optional)) {
    expected[job] = pr && keys.some((key) => plan[key] === "true");
  }
  assert.deepEqual(
    Object.keys(needs).sort(),
    Object.keys(expected).sort(),
    "Unexpected dependency list",
  );
  for (const [job, required] of Object.entries(expected)) {
    assert.equal(
      needs[job]?.result,
      required ? "success" : "skipped",
      "Unexpected result for " + job,
    );
  }
}

if (import.meta.main)
  verifyResults(env.GITHUB_EVENT_NAME, JSON.parse(env.NEEDS));

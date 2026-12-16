import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(
    new URL("../../.github/workflows/perf-nightly.yml", import.meta.url),
    "utf8",
  ),
);
const real = workflow.jobs["real-api"];

test("manual and release capacity checks use the same read-only workflow", () => {
  assert.ok(Object.hasOwn(workflow.on, "workflow_call"));
  assert.ok(workflow.on.schedule.length);
  assert.equal(workflow.on.workflow_dispatch.inputs.base_sha.required, false);
  assert.equal(workflow.on.workflow_dispatch.inputs.base_sha.type, "string");
  assert.deepEqual(real.permissions, { actions: "read", contents: "read" });
  assert.equal(real.steps.filter(({ with: args }) => args?.push).length, 0);
  assert.ok(workflow.jobs["mock-smoke"]);
});

test("the 50-agent profile measures its base and candidate on the same runner", () => {
  const step = (id) => real.steps.find((entry) => entry.id === id);
  const reference = step("reference");
  assert.equal(reference.env.BASE_SHA, "${{ inputs.base_sha }}");
  assert.equal(
    reference.env.DEFAULT_BRANCH,
    "${{ github.event.repository.default_branch }}",
  );
  assert.equal(reference.run, "node scripts/perf/resolve-reference.mjs");
  assert.equal(step("candidate").with.load, true);
  const capacity = real.steps.find(({ run }) =>
    run?.includes("run-disposable.sh pr "),
  );
  assert.equal(
    capacity.env.REFERENCE_SHA,
    "${{ steps.reference.outputs.sha }}",
  );
  assert.match(capacity.if, /steps\.candidate\.outcome == 'success'/);
  assert.match(capacity.run, /build-reference\.sh "\$REFERENCE_SHA"/);
  assert.match(
    capacity.run,
    /JANOSIK_IMAGE=janosik-perf-reference JANOSIK_TAG="\$REFERENCE_SHA"/,
  );
  assert.match(capacity.run, /run-disposable\.sh pr "\$out\/reference"/);
  assert.match(capacity.run, /run-disposable\.sh pr "\$out"/);
  assert.match(
    capacity.run,
    /check-capacity\.mjs pr "\$out\/pr\.json" "\$out\/reference\/pr\.json"/,
  );
});

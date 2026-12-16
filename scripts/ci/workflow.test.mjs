import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import test from "node:test";
import { URL } from "node:url";

import { parse } from "yaml";

const workflow = parse(
  readFileSync(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  ),
);
const { jobs } = workflow;

// Evaluate the actual conjunctions in the workflow. Reject unrecognised
// syntax rather than running arbitrary repository code in an expression.
function permits(job, event, ref, results) {
  return job.if.split(/\s+&&\s+/u).every((clause) => {
    if (clause === "github.event_name == 'push'") return event === "push";
    const tag = /^startsWith\(github\.ref, '(refs\/tags\/[a-z0-9-]+)'\)$/u.exec(
      clause,
    );
    if (tag) return ref.startsWith(tag[1]);
    const need = /^needs\.([a-z0-9-]+)\.result == 'success'$/u.exec(clause);
    if (!need) assert.fail(`Unrecognised publish guard: ${clause}`);
    return results[need[1]] === "success";
  });
}

const common = [
  "verify",
  "browser-e2e",
  "browser-e2e-admin",
  "security-contract",
  "deploy-config",
  "demo-fixture-integration",
  "browser-e2e-quarantine",
  "docker",
  "release-perf",
  "release-codeql",
];
for (const [name, tag, required] of [
  ["publish-images", "v", common],
  ["publish", "v", ["publish-images"]],
  ["mcp-publish", "mcp-v", common],
]) {
  test(`${name} requires its release tag and every applicable check`, () => {
    const job = jobs[name];
    const ref = `refs/tags/${tag}1.0.0`;
    assert.ok(workflow.on.push.tags.includes(`${tag}*`));
    assert.deepEqual(new Set(job.needs), new Set(required));
    const valid = Object.fromEntries(required.map((id) => [id, "success"]));
    assert.ok(permits(job, "push", ref, valid));
    assert.ok(permits(job, "push", ref + "-rc.1", valid));
    assert.ok(!permits(job, "pull_request", "refs/pull/42/merge", valid));
    assert.ok(!permits(job, "workflow_dispatch", ref, valid));
    assert.ok(!permits(job, "push", "refs/heads/main", valid));
    assert.ok(
      !permits(
        job,
        "push",
        `refs/tags/${tag === "v" ? "mcp-v" : "v"}1.0.0`,
        valid,
      ),
    );
    for (const id of required) {
      assert.ok(jobs[id], id);
      for (const result of ["failure", "cancelled", "skipped", undefined]) {
        assert.ok(
          !permits(job, "push", ref, { ...valid, [id]: result }),
          `${id}: ${result}`,
        );
      }
    }
  });
}

test("the full suite runs only at night, on demand and on release tags", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), [
    "push",
    "schedule",
    "workflow_dispatch",
  ]);
  assert.deepEqual(workflow.on.push, { tags: ["v*", "mcp-v*"] });
  assert.deepEqual(workflow.on.schedule, [{ cron: "20 2 * * *" }]);
  assert.match(workflow.concurrency.group, /github\.event_name/);
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(workflow.env.E2E_NIGHTLY, "1");
  for (const id of jobs["full-report"].needs) {
    assert.ok(jobs[id], id);
    assert.equal(jobs[id].if, undefined, id);
  }
  assert.equal(jobs["full-report"].if, "always()");
  assert.deepEqual(
    jobs["browser-e2e-shard"].strategy.matrix.shard,
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.deepEqual(
    jobs["browser-e2e-admin-core"].strategy.matrix.shard,
    [1, 2],
  );
  assert.deepEqual(
    jobs.docker.strategy.matrix.include.map(({ arch }) => arch),
    ["amd64", "arm64"],
  );
  assert.equal(
    jobs["release-perf"].uses,
    "./.github/workflows/perf-nightly.yml",
  );
  assert.equal(jobs["release-codeql"].uses, "./.github/workflows/codeql.yml");
  for (const job of ["release-perf", "release-codeql"]) {
    assert.equal(jobs[job].if, "github.event_name == 'push'");
  }
});

test("full aggregate checks wait for every lane and fail on incomplete results", () => {
  for (const [id, expected] of [
    ["verify", ["verify-static", "verify-ui", "verify-backend"]],
    ["browser-e2e", ["browser-e2e-shard", "browser-e2e-no-mail"]],
    [
      "browser-e2e-admin",
      ["browser-e2e-admin-core", "browser-e2e-admin-global"],
    ],
  ]) {
    const job = jobs[id];
    assert.deepEqual(job.needs, expected);
    assert.equal(job.if, "always()");
    assert.ok(
      job.steps.some((step) =>
        step.run?.includes('all(.[]; .result == "success")'),
      ),
    );
    for (const dependency of expected)
      assert.ok(jobs["full-report"].needs.includes(dependency));
  }
});

test("stable releases alone move the latest image tag", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "janosik-tags-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const step = jobs.publish.steps.find((step) => step.id === "meta");
  const prefix = "ghcr.io/vitalytolstik/janosik:";
  for (const [tag, stable] of [
    ["v1.0.0", true],
    ["v1.0.0-rc.1", false],
    ["v1.0.0-beta", false],
  ]) {
    const file = join(dir, tag);
    execFileSync("bash", ["-euc", step.run], {
      env: { ...env, GITHUB_OUTPUT: file, GITHUB_REF_NAME: tag },
    });
    assert.deepEqual(readFileSync(file, "utf8").trim().split("\n"), [
      "tags<<EOF",
      prefix + tag,
      ...(stable ? [prefix + "latest"] : []),
      "EOF",
    ]);
  }
});

test("load tests run separately from the native Docker smoke tests", () => {
  assert.ok(
    jobs.docker.steps.every(({ run }) => !run?.includes("run-disposable.sh")),
  );
  const perf = parse(
    readFileSync(
      new URL("../../.github/workflows/perf-nightly.yml", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(perf.on.schedule.length);
  assert.ok("workflow_call" in perf.on);
  assert.equal(perf.permissions.contents, "read");
  assert.ok(perf.jobs["mock-smoke"]);
  const real = perf.jobs["real-api"];
  const build = real.steps.find((step) =>
    step.uses?.startsWith("docker/build-push-action"),
  );
  assert.equal(build.with.push, false);
  assert.equal(build.with.load, true);
  const benchmark = real.steps.find((step) =>
    step.run?.includes("run-disposable.sh"),
  );
  assert.match(benchmark.run, /for profile in C A/);
  assert.match(benchmark.run, /baselines\.json/);
  assert.match(benchmark.run, /build-reference\.sh/);
  assert.match(benchmark.run, /check-capacity\.mjs .*reference\//);
  assert.match(benchmark.run, /exit "\$status"/);
});

test("both published images carry provenance and an SBOM for each platform", () => {
  const publication = jobs["publish-images"];
  const builds = publication.steps.filter((step) =>
    step.uses?.startsWith("docker/build-push-action"),
  );
  assert.equal(builds.length, 2);
  assert.deepEqual(
    publication.strategy.matrix.include.map(({ arch }) => arch).sort(),
    ["amd64", "arm64"],
  );
  for (const { with: options } of builds) {
    assert.equal(options.sbom, true);
    assert.equal(options.provenance, "mode=min");
    assert.ok(options["build-args"].includes("GIT_COMMIT=${{ github.sha }}"));
    assert.ok(
      options["build-args"].includes(
        "APP_VERSION=${{ steps.product.outputs.version }}",
      ),
    );
    assert.ok(
      options.tags.endsWith(":${{ github.ref_name }}-${{ matrix.arch }}"),
    );
  }
});

test("MCP validates its pinned publisher before npm and waits for npm before login", () => {
  const commands = jobs["mcp-publish"].steps.map((step) => step.run ?? "");
  const verify = commands.findIndex((run) =>
    run.includes("mcp-publisher validate"),
  );
  const publish = commands.findIndex((run) =>
    run.includes("npm publish -w mcp"),
  );
  const wait = commands.findIndex((run) =>
    run.includes("mcp-publisher wait-for-npm"),
  );
  const login = commands.findIndex((run) =>
    run.includes("mcp-publisher login"),
  );
  assert.ok(verify >= 0 && verify < publish && publish < wait && wait < login);
  const script = commands[verify];
  assert.match(script, /releases\/download\/v\d+\.\d+\.\d+\//);
  assert.match(script, /[a-f0-9]{64}  publisher\.tgz.*sha256sum -c -/);
  assert.ok(script.indexOf("sha256sum") < script.indexOf("tar -xzf"));
});

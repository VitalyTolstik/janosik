import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
];
for (const [name, tag, required] of [
  ["publish-images", "v", [...common, "docker"]],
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

test("scope uses the PR base during and after extraction, never the head classifier", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "janosik-scope-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      env: { PATH: env.PATH, HOME: cwd },
      encoding: "utf8",
    }).trim();
  const write = (file, contents) => writeFileSync(join(cwd, file), contents);
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=CI",
      "-c",
      "user.email=ci@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "change",
    );
  };
  const classify = (event) => {
    write("output", "");
    execFileSync(
      "bash",
      [
        "-eo",
        "pipefail",
        "-c",
        jobs["ci-scope"].steps.find((step) => step.id === "classify").run,
      ],
      {
        cwd,
        env: {
          PATH: env.PATH,
          EVENT: event,
          BASE: git("rev-parse", "HEAD^1"),
          RUNNER_TEMP: join(cwd, ".git"),
          GITHUB_OUTPUT: join(cwd, "output"),
          GITHUB_STEP_SUMMARY: join(cwd, ".git", "summary"),
        },
      },
    );
    const output = readFileSync(join(cwd, "output"), "utf8").trim();
    rmSync(join(cwd, "output"));
    return output;
  };
  git("init", "-q");
  for (const dir of ["scripts/ci", "site/src/content/docs", "docs"])
    mkdirSync(join(cwd, dir), { recursive: true });
  const classifier = readFileSync(
    new URL("./docs-only.mjs", import.meta.url),
    "utf8",
  );
  write(
    "scripts/ci/docs-only.mjs",
    classifier.replace("^docs", "^(?:docs|site\\/src\\/content\\/docs)"),
  );
  write("site/src/content/docs/faq.md", "old site");
  commit();
  git("rm", "-q", "site/src/content/docs/faq.md");
  write("scripts/ci/docs-only.mjs", classifier);
  commit();
  assert.equal(classify("pull_request"), "docs_only=false");
  write("docs/manual.md", "product manual");
  commit();
  assert.equal(classify("pull_request"), "docs_only=true");
  for (const event of ["push", "schedule", "workflow_dispatch"])
    assert.equal(classify(event), "docs_only=false");
  mkdirSync(join(cwd, "video"));
  write("video/render-film.mjs", "render change");
  commit();
  assert.equal(classify("pull_request"), "video_changed=true\ndocs_only=false");
  assert.equal(classify("push"), "docs_only=false");
  assert.equal(jobs.video.needs, "ci-scope");
  assert.match(
    jobs.video.if,
    /needs\.ci-scope\.outputs\.video_changed == 'true'/u,
  );
  write("index.ts", "product change");
  write("scripts/ci/docs-only.mjs", 'console.log("true");');
  commit();
  assert.equal(classify("pull_request"), "docs_only=false");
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

test("PR load reuses the amd64 build and real nightly runs alongside mock contracts", () => {
  const pr = jobs.docker.steps.find(({ run }) =>
    run?.includes("run-disposable.sh pr "),
  );
  assert.equal(
    pr?.if,
    "matrix.arch == 'amd64' && github.event_name == 'pull_request'",
  );
  assert.equal(
    pr.env.REFERENCE_SHA,
    "${{ github.event.pull_request.base.sha }}",
  );
  assert.match(pr.run, /build-reference\.sh/);
  assert.match(pr.run, /check-capacity\.mjs pr .*reference\/pr\.json/);
  const perf = parse(
    readFileSync(
      new URL("../../.github/workflows/perf-nightly.yml", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(perf.on.schedule.length);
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

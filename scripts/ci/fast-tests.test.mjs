import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { env } from "node:process";
import test from "node:test";
import { parse } from "yaml";

import { classify } from "./fast-scope.mjs";
import {
  changedFiles,
  relatedSources,
  selectApiTests,
  selectUiTests,
} from "./fast-tests.mjs";

const workflow = new URL(
  "../../.github/workflows/pr-fast.yml",
  import.meta.url,
);
const { jobs } = parse(readFileSync(workflow, "utf8"));
const plan = jobs.scope.steps.find((step) => step.id === "plan");

test("proxy probes retain the pinned digest on a registry fallback", () => {
  const { run } = jobs.deploy.steps.find((step) =>
    step.run?.includes("pull_probe_image()"),
  );
  const helper = run.match(/pull_probe_image\(\) \{[\s\S]*?\n\}/)[0];
  const digest = "a".repeat(64);
  const primary = "docker.io/library/node:24@sha256:" + digest;
  const mirror = "public.ecr.aws/docker/library/node:24@sha256:" + digest;
  const command = `
    docker() { echo "$*"; [[ "$2" != docker.io/* ]]; }
    ${helper}
    pull_probe_image node:24 ${digest}
  `;
  assert.equal(
    execFileSync("bash", ["-ec", command], { encoding: "utf8" }).trim(),
    ["pull " + primary, "pull " + mirror, "tag " + mirror + " node:24"].join(
      "\n",
    ),
  );
});

test("UI jobs install only the root tools and UI workspaces", () => {
  for (const job of [jobs.ui, jobs["desktop-ui"]]) {
    const installs = job.steps.filter((step) => step.run?.startsWith("npm ci"));
    assert.equal(installs.length, 1);
    assert.equal(
      installs[0].run,
      "npm ci --workspace ui --workspace shared --workspace brand --include-workspace-root",
    );
    assert.equal(installs[0].if, undefined);
  }
  for (const job of [jobs.api, jobs.backend, jobs.consumer]) {
    assert.ok(job.steps.some((step) => step.run === "npm ci"));
  }
});

test("desktop labels do not pull every translated web view into mixed PRs", () => {
  const module = "ui/src/store/BoardContext.tsx";
  const locale = "ui/src/locales/en/translation.json";
  const changes = [module, locale];
  const both = changes.map((file) => resolve(file));
  const plan = { desktop_ui: "true" };
  const labels = (rev) =>
    JSON.stringify({ "desktop.starting": rev, web: "ok" });
  assert.deepEqual(relatedSources(plan, changes, labels), [resolve(module)]);
  assert.deepEqual(relatedSources({}, changes, labels), both);
  assert.deepEqual(
    relatedSources(plan, changes, (rev) => JSON.stringify({ web: rev })),
    both,
  );
  assert.deepEqual(
    relatedSources(plan, changes, () => "{"),
    both,
  );
  assert.deepEqual(
    relatedSources(plan, changes, () => {
      throw new Error("Missing history");
    }),
    both,
  );
  assert.equal(
    relatedSources({ ...plan, ui_all: "true" }, changes, labels),
    undefined,
  );
});

test("trusted merge-base classification broadens missing history and refuses classifier errors", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "fast-scope-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cwd = join(temp, "repo");
  mkdirSync(join(cwd, "scripts", "ci"), { recursive: true });
  const clean = { PATH: env.PATH, HOME: temp };
  const git = (...args) =>
    execFileSync("git", args, { cwd, env: clean, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=CI",
      "-c",
      "user.email=ci@example.invalid",
      "commit",
      "-qm",
      "change",
    );
    return git("rev-parse", "HEAD");
  };
  const output = join(temp, "outputs");
  const invoke = (base, expected = 0) => {
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", plan.run], {
      cwd,
      env: { ...clean, BASE: base, RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
      encoding: "utf8",
    });
    if (expected !== 0) {
      assert.notEqual(result.status, 0);
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const [key, value] = line.split("=");
          return [key, JSON.parse(value)];
        }),
    );
  };

  git("init", "--quiet");
  writeFileSync(join(cwd, "README.md"), "first");
  const manifest = join(cwd, "package.json");
  writeFileSync(manifest, JSON.stringify({ scripts: { build: "vite" } }));
  const first = commit();
  const script = join(cwd, "scripts/ci/fast-scope.mjs");
  copyFileSync(new URL("./fast-scope.mjs", import.meta.url), script);
  const base = commit();
  const wide = classify(Buffer.alloc(0));
  assert.deepEqual(invoke(first), wide);
  writeFileSync(join(cwd, "README.md"), "second");
  const docs = commit();
  assert.equal(invoke(base).docs_only, true);
  assert.deepEqual(changedFiles(base, cwd), ["README.md"]);
  assert.deepEqual(invoke(first), wide);
  assert.equal(changedFiles(first, cwd), null);
  // The trusted classifier compares committed blobs, even if the checkout is dirty.
  writeFileSync(
    manifest,
    JSON.stringify({ scripts: { build: "vite", "desktop:dev": "tauri dev" } }),
  );
  const desktop = commit();
  writeFileSync(manifest, "invalid local copy");
  assert.deepEqual(
    invoke(docs),
    classify(Buffer.from("ui/src/desktop/main.tsx\0")),
  );
  writeFileSync(manifest, JSON.stringify({ scripts: { build: "other" } }));
  const shared = commit();
  assert.deepEqual(invoke(desktop), wide);
  // A malformed classifier in the PR cannot tamper with this run.
  copyFileSync(workflow, script);
  const malformed = commit();
  assert.deepEqual(
    invoke(shared),
    classify(Buffer.from("scripts/ci/fast-scope.mjs\0")),
  );
  writeFileSync(join(cwd, "README.md"), "third");
  commit();
  invoke(malformed, 1);
});

test("selected API contracts include changed files and exclude repeats and deletions", () => {
  const files = selectApiTests(
    { security: "true", cards: "true", shared: "true" },
    [
      "backend/test/direct-agents.e2e-spec.ts",
      "backend/test/removed.e2e-spec.ts",
      "backend/test/card-claim.e2e-spec.ts",
      "backend/test/agent-control-security.e2e-spec.ts",
    ],
  );
  assert.deepEqual(files, [
    "test/api-token-scopes.e2e-spec.ts",
    "test/events-authz-1803.e2e-spec.ts",
    "test/share-authz-1803.e2e-spec.ts",
    "test/card-claim.e2e-spec.ts",
    "test/commands-batch.e2e-spec.ts",
    "test/commands-undo.e2e-spec.ts",
    "test/direct-agents.e2e-spec.ts",
  ]);
});

test("UI tests include dependency matches and directly changed tests, widening empty or stale graphs", () => {
  const module = "ui/src/components/board/CardClaim.tsx";
  const test = "ui/src/impersonation.test.ts";
  const files = relatedSources({}, [module, test, "README.md"]);
  assert.deepEqual(files, [resolve(module), resolve(test)]);
  const all = [
    resolve(test),
    resolve("ui/src/components/board/CardClaim.test.tsx"),
    resolve("ui/src/other.test.ts"),
  ].map((moduleId) => ({ moduleId }));
  assert.deepEqual(selectUiTests(all, [all[1]], files), all.slice(0, 2));
  assert.deepEqual(selectUiTests(all, [], files), all);
  assert.equal(relatedSources({ ui_all: "true" }, [test]), undefined);
  assert.equal(relatedSources({}, [test, "ui/src/deleted.tsx"]), undefined);
  assert.equal(relatedSources({}, null), undefined);
});

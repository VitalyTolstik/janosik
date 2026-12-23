import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

import { verifyResults } from "./fast-result.mjs";
import { classify } from "./fast-scope.mjs";

const { jobs, on } = parse(
  readFileSync(
    new URL("../../.github/workflows/pr-fast.yml", import.meta.url),
    "utf8",
  ),
);
const required = ["scope", "static", "types", "backend", "packages"];
const optional = [
  "ui",
  "api",
  "consumer",
  "deploy",
  "build",
  "desktop",
  "desktop-ui",
];
const flags = Object.keys(classify(Buffer.alloc(0)));

function completed(enabled = [], selected = []) {
  const planned =
    enabled.includes("docs_only") || enabled.includes("desktop_only")
      ? ["scope", "static", ...selected]
      : [...required, ...selected];
  const needs = Object.fromEntries(
    [...required, ...optional].map((name) => [
      name,
      { result: planned.includes(name) ? "success" : "skipped" },
    ]),
  );
  needs.scope.outputs = Object.fromEntries(
    flags.map((key) => [key, String(enabled.includes(key))]),
  );
  return needs;
}

test("every fast job is represented in the always-running aggregate", () => {
  assert.deepEqual(Object.keys(on), ["pull_request", "push"]);
  assert.deepEqual(on.push.branches, ["main"]);
  const gate = jobs["pr-fast"];
  assert.equal(gate.if, "always()");
  assert.deepEqual(
    gate.needs.toSorted(),
    [...required, ...optional].toSorted(),
  );
  assert.deepEqual(
    gate.needs.toSorted(),
    Object.keys(jobs)
      .filter((name) => name !== "pr-fast")
      .sort(),
  );
  assert.deepEqual(Object.keys(jobs.scope.outputs).sort(), flags.toSorted());
  assert.equal(gate.steps.at(-1).run, "node scripts/ci/fast-result.mjs");
});

test("accepts only the planned jobs for docs, ordinary, mixed and extended PRs", () => {
  verifyResults("pull_request", completed(["docs_only"]));
  verifyResults("pull_request", completed());
  verifyResults(
    "pull_request",
    completed(["ui", "cards", "mcp_build", "video"], ["ui", "api"]),
  );
  verifyResults(
    "pull_request",
    completed(
      flags.filter((name) => !name.endsWith("_only")),
      optional,
    ),
  );
  for (const flag of ["cards", "security", "migrations", "shared"]) {
    assert.throws(
      () => verifyResults("pull_request", completed([flag])),
      /api/,
    );
  }
  assert.throws(
    () => verifyResults("pull_request", completed([], ["ui"])),
    /ui/,
  );
});

test("the isolated consumer builds against a generated Prisma client", () => {
  const commands = jobs.consumer.steps.map((step) => step.run);
  const generate = commands.indexOf("npm run prisma:generate -w backend");
  assert.ok(commands.includes("npm ci"));
  assert.ok(generate > commands.indexOf("npm ci"));
  assert.ok(commands.indexOf("npm run test:consumer") > generate);
});

test("desktop jobs cannot be skipped, cancelled or used to hide web checks", () => {
  for (const [flag, job] of [
    ["desktop", "desktop"],
    ["desktop_ui", "desktop-ui"],
  ]) {
    const native = completed(["desktop_only", flag], [job]);
    verifyResults("pull_request", native);
    for (const result of ["failure", "cancelled", "skipped"]) {
      native[job].result = result;
      assert.throws(
        () => verifyResults("pull_request", native),
        /Unexpected result/,
      );
    }
    assert.throws(() => verifyResults("pull_request", completed([flag])));
    verifyResults("pull_request", completed([flag, "ui"], [job, "ui"]));
    assert.throws(() =>
      verifyResults(
        "pull_request",
        completed(["desktop_only", flag, "ui"], [job, "ui"]),
      ),
    );
  }
  assert.throws(() =>
    verifyResults("pull_request", completed(["desktop_only"])),
  );
  for (const job of ["backend", "types", "packages"]) {
    assert.match(jobs[job].if, /desktop_only == 'false'/u);
  }
  const rust = jobs.desktop.steps.find((step) =>
    step.run?.includes("cargo clippy"),
  );
  assert.equal(rust.if, undefined);
  assert.equal(rust["working-directory"], "src-tauri");
  assert.match(rust.run, /cargo test --locked/u);
  assert.match(rust.run, /cargo clippy --locked/u);
  const ui = jobs["desktop-ui"].steps;
  assert.ok(ui.some((step) => step.run === "npm run desktop:ui"));
  assert.match(ui.at(-1).run, /src\/desktop\//u);
});

test("only Desktop MCP changes install the SDK in the Rust job", () => {
  const native = jobs.desktop.steps;
  const diff = native.find((step) => step.id === "mcp");
  assert.equal(native[0].with["fetch-depth"], 2);
  assert.match(diff.run, /git diff --quiet --no-renames HEAD\^1 HEAD --/u);
  assert.ok(diff.run.includes("src-tauri/src/api/mcp/"));
  assert.ok(diff.run.includes("scripts/desktop/mcp*.ts"));
  assert.ok(diff.run.includes("mcp/src/"));
  const [node, install, catalog, sdk] = native.filter(
    (step) => step.if === "steps.mcp.outputs.changed != 'false'",
  );
  assert.equal(node.uses, jobs.scope.steps[1].uses);
  assert.deepEqual(node.with, jobs.scope.steps[1].with);
  assert.deepEqual(
    native.filter((step) => step.run?.includes("npm")),
    [install],
  );
  assert.equal(
    install.run,
    "npm ci --workspace mcp --workspace shared --include-workspace-root --no-audit --no-fund",
  );
  assert.equal(catalog.run, "node --import tsx scripts/desktop/mcp-catalog.ts");
  assert.equal(sdk["working-directory"], "src-tauri");
  assert.ok(
    sdk.run.includes(
      "cargo test --locked --lib mcp::testing::typescript_client -- --ignored --nocapture",
    ),
  );
  assert.ok(sdk.run.includes("[1-9][0-9]* passed;"));
  const packages = jobs.packages.steps;
  assert.deepEqual(
    packages.find((step) => step.id === "mcp"),
    diff,
  );
  const fallback = packages.find((step) => step.run === catalog.run);
  assert.equal(
    fallback.if,
    "needs.scope.outputs.mcp_build == 'true' && (needs.scope.outputs.desktop != 'true' || steps.mcp.outputs.changed == 'false')",
  );
});

test("cannot silently green a partial or malformed plan", () => {
  const broad = completed(
    flags.filter((name) => !name.endsWith("_only")),
    optional,
  );
  for (const key of Object.keys(broad)) {
    const changed = structuredClone(broad);
    for (const result of ["failure", "cancelled", "skipped", undefined]) {
      changed[key].result = result;
      assert.throws(() => verifyResults("pull_request", changed));
    }
    delete changed[key];
    assert.throws(() => verifyResults("pull_request", changed));
  }
  const short = completed();
  delete short.api;
  assert.throws(() => verifyResults("pull_request", short));
  assert.throws(() => verifyResults("pull_request", completed(["ui_all"])));
  assert.throws(() =>
    verifyResults("pull_request", completed(["docs_only", "security"])),
  );
  for (const value of ["", "false ", "yes", true, undefined]) {
    const needs = completed();
    needs.scope.outputs.security = value;
    assert.throws(() => verifyResults("pull_request", needs));
  }
});

test("a main push requires integration only and cannot satisfy the PR plan", () => {
  const needs = completed(["docs_only"]);
  needs.scope = { result: "skipped" };
  verifyResults("push", needs);
  assert.throws(() => verifyResults("pull_request", needs));
  assert.throws(() => verifyResults("workflow_dispatch", needs));
  needs.static.result = "skipped";
  assert.throws(() => verifyResults("push", needs));
});

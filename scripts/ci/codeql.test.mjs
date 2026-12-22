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
import { parse } from "yaml";

const workflow = parse(
  readFileSync(
    new URL("../../.github/workflows/codeql.yml", import.meta.url),
    "utf8",
  ),
);
const { steps } = workflow.jobs.analyze;
const plan = steps.find((step) => step.id === "scope");

test("the required job starts on every PR and both CodeQL steps share the guard", () => {
  assert.equal(workflow.on.pull_request, null);
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.ok(workflow.on.schedule.length);
  assert.equal(steps[0].with["fetch-depth"], 2);
  assert.equal(steps[0].with["persist-credentials"], false);
  const actions = steps.filter((step) =>
    step.uses?.startsWith("github/codeql-action/"),
  );
  assert.equal(actions.length, 2);
  for (const step of actions)
    assert.equal(step.if, "steps.scope.outputs.native_only != 'true'");
});

test("only complete native diffs skip JS analysis, including on main", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "janosik-codeql-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cwd = join(temp, "work");
  mkdirSync(join(cwd, "src-tauri", "src"), { recursive: true });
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
  const skipped = (base, event = "pull_request", ref = "refs/heads/main") => {
    const out = join(temp, "output");
    writeFileSync(out, "");
    execFileSync("bash", ["-c", plan.run], {
      cwd,
      env: {
        ...clean,
        GITHUB_EVENT_NAME: event,
        GITHUB_REF: ref,
        BASE: base,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: join(temp, "summary"),
      },
    });
    return readFileSync(out, "utf8").trim() === "native_only=true";
  };
  git("init", "--quiet");
  writeFileSync(join(cwd, "web.ts"), "one");
  const base = commit();
  writeFileSync(join(cwd, "src-tauri", "src", "main.rs"), "native");
  writeFileSync(join(cwd, "src-tauri", "Cargo.lock"), "locked");
  const native = commit();
  assert.ok(skipped(base));
  assert.ok(skipped(base, "push"));
  assert.ok(!skipped(base, "schedule"));
  assert.ok(!skipped(base, "push", "refs/tags/v1.0.0"));
  assert.ok(!skipped("0".repeat(40)));
  assert.ok(!skipped(""));
  writeFileSync(join(cwd, "src-tauri", "src", "main.rs"), "new");
  writeFileSync(join(cwd, "src-tauri", "src", "extra.ts"), "web");
  const mixed = commit();
  assert.ok(!skipped(native));
  assert.ok(!skipped(base));
  git("mv", "web.ts", "src-tauri/src/moved.rs");
  commit();
  assert.ok(!skipped(mixed));
});

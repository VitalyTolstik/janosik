import { execFileSync } from "node:child_process";
import { log } from "node:console";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { argv, chdir, env } from "node:process";
import { desktopLocaleOnly } from "./fast-scope.mjs";

/** Compare the synthetic PR merge with the same base used for classification. */
export function changedFiles(base, cwd = process.cwd()) {
  if (!/^[0-9a-f]{40}$/u.test(base ?? "")) return null;
  const revision = execFileSync(
    "git",
    ["rev-list", "--parents", "--max-count=1", "HEAD"],
    { cwd, encoding: "utf8" },
  );
  if (revision.trim().split(" ")[1] !== base) return null;
  const paths = execFileSync(
    "git",
    ["diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--"],
    { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  return paths.split("\0").filter(Boolean);
}

export function selectApiTests(plan, changes) {
  const tests = new Set();
  if (plan.security === "true") {
    tests.add("test/api-token-scopes.e2e-spec.ts");
    tests.add("test/events-authz-1803.e2e-spec.ts");
    tests.add("test/share-authz-1803.e2e-spec.ts");
  }
  if (plan.cards === "true") tests.add("test/card-claim.e2e-spec.ts");
  if (plan.shared === "true") {
    tests.add("test/commands-batch.e2e-spec.ts");
    tests.add("test/commands-undo.e2e-spec.ts");
  }
  for (const path of changes ?? []) {
    if (
      path.startsWith("backend/test/") &&
      path.endsWith(".e2e-spec.ts") &&
      existsSync(path)
    ) {
      tests.add(path.slice("backend/".length));
    }
  }
  if (plan.security === "true") {
    // These run through npm run test:security in the same job.
    tests.delete("test/agent-control-security.e2e-spec.ts");
    tests.delete("test/agent-control-approval-security.e2e-spec.ts");
  }
  return [...tests];
}

function runApi(plan, changes) {
  const tests = selectApiTests(plan, changes);
  if (!tests.length) {
    if (plan.migrations === "true") return;
    throw new Error("Missing API selection");
  }
  for (const path of tests) {
    if (!existsSync("backend/" + path))
      throw new Error("Missing planned API test " + path);
  }
  execFileSync(
    "npm",
    ["run", "test:e2e", "-w", "backend", "--", "--runTestsByPath", ...tests],
    { stdio: "inherit" },
  );
}

/** Deleted modules cannot appear in the current import graph. */
export function relatedSources(plan, changes, read) {
  if (plan.ui_all === "true" || !changes) return;
  // The desktop job already checks its labels. A shared dictionary is
  // otherwise seen by Vitest as a change to every translated screen.
  const sources = changes.filter(
    (path) =>
      /^(?:ui|brand|shared)\/src\//u.test(path) &&
      !(plan.desktop_ui === "true" && desktopLocaleOnly(path, read)),
  );
  if (!sources.length || sources.some((path) => !existsSync(path))) return;
  return sources.map((path) => resolve(path));
}

/** Include directly changed tests without hiding a missing source match. */
export function selectUiTests(all, affected, changes) {
  if (!changes || !affected.length) return all;
  const wanted = new Set([
    ...changes,
    ...affected.map((spec) => spec.moduleId),
  ]);
  return all.filter((spec) => wanted.has(spec.moduleId));
}

async function runUi(changes) {
  // Match npm test -w ui. Tests read files from cwd as well as Vite's root.
  chdir("ui");
  const { createVitest } = await import("vitest/node");
  const sources = changes?.filter(
    (path) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path),
  );
  const related = sources?.length ? sources : changes;
  const vitest = await createVitest({
    watch: false,
    related,
  });
  try {
    await vitest.standalone();
    const all = await vitest.globTestSpecifications();
    const affected = related
      ? await vitest.getRelevantTestSpecifications()
      : all;
    const specs = selectUiTests(all, affected, changes);
    if (!specs.length) throw new Error("Missing UI tests");
    log("Selected " + specs.length + " of " + all.length + " UI test files.");
    // Vitest sets process.exitCode on a failed assertion or an unhandled error.
    await vitest.runTestSpecifications(specs);
  } finally {
    await vitest.close();
  }
}

if (import.meta.main) {
  const plan = JSON.parse(env.SCOPE);
  const changes = changedFiles(env.BASE);
  if (argv[2] === "api") runApi(plan, changes);
  else if (argv[2] === "ui") await runUi(relatedSources(plan, changes));
  else throw new Error("Unknown test runner");
}

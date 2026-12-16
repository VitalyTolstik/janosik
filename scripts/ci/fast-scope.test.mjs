import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath } from "node:process";
import test from "node:test";

import { classify } from "./fast-scope.mjs";

const lanes = [
  "ui_all",
  "security",
  "cards",
  "migrations",
  "consumer",
  "mcp_build",
  "deploy",
  "video",
  "shared",
  "extended",
  "ui",
];

function expectScope(paths, ...selected) {
  const input = Buffer.from(paths.map((path) => path + "\0").join(""));
  const expected = Object.fromEntries(
    ["docs_only", ...lanes].map((key) => [key, selected.includes(key)]),
  );
  assert.deepEqual(classify(input), expected, paths.join(", "));
}

test("reserve the static path for product Markdown and reviewed README assets", () => {
  expectScope(["docs/runbooks.md", "docs/user/настройки.md"], "docs_only");
  const presentation = [
    "README.md",
    ".github/readme/arch-dark.png",
    ".github/readme/arch-light.png",
    ".github/readme/arch-dark.svg",
    ".github/readme/arch-light.svg",
  ];
  expectScope(presentation, "docs_only");
  expectScope([...presentation, "backend/src/auth/session.ts"], "security");
  expectScope([...presentation, ".github/readme/arch-dark.js"], ...lanes);
  expectScope([...presentation, ".github/readme/new.svg"], ...lanes);
  expectScope([...presentation, ".github/README.md"], ...lanes);
  expectScope(
    [...presentation, ".github/workflows/ci.yml"],
    "deploy",
    "extended",
  );
  expectScope(["docs/start.md", "ui/src/components/Card.tsx"], "ui");
  expectScope(["docs/runbooks.mdx"], ...lanes);
});

test("scopes direct changes without scheduling unrelated work", () => {
  expectScope(["ui/src/components/CardClaim.test.tsx"], "ui");
  expectScope(["ui/src/components/auth/LoginPage.tsx"], "ui", "security");
  expectScope(["ui/vitest.config.ts"], "ui", "ui_all");
  expectScope(["brand/src/index.ts"], "ui");
  expectScope(["backend/src/auth/token-scope.ts"], "security");
  expectScope(["backend/src/common/membership.guard.ts"], "security");
  expectScope(["backend/src/approvals/approvals.service.ts"], "security");
  expectScope(["backend/test/board-share.e2e-spec.ts"], "security");
  expectScope(["backend/src/cards/cards.service.ts"], "cards", "security");
  expectScope(
    ["backend/src/commands/commands.service.ts"],
    "cards",
    "security",
    "shared",
  );
  expectScope(["shared/src/store/invert.ts"], "ui", "shared");
  expectScope(
    ["backend/prisma/schema.prisma"],
    "migrations",
    "consumer",
    "security",
  );
  expectScope(
    ["backend/prisma/migrations/next/migration.sql"],
    "migrations",
    "consumer",
    "security",
  );
  expectScope(["sdk/src/write-intent.ts"], "consumer", "security");
  for (const path of [
    "scripts/kit/archive.mjs",
    "scripts/pack-kit.mjs",
    "tests/kit/run.mjs",
  ]) {
    expectScope([path], "consumer", "security");
  }
  expectScope(["mcp/src/client.ts"], "mcp_build");
  expectScope(["deploy/nginx.conf"], "deploy");
  expectScope(["install.sh"], "deploy", "extended");
  expectScope(["video/src/Film.tsx"], "video");
  expectScope(["scripts/ci/workflow.test.mjs"]);
  expectScope(["scripts/ci/fast-scope.mjs"], "deploy", "extended");
  expectScope([".github/workflows/ci.yml"], "deploy", "extended");
  expectScope(["mcp/Dockerfile"], "mcp_build", "deploy", "extended");
  expectScope(["package-lock.json"], ...lanes);
});

test("combines all paths, including both sides of --no-renames and removals", () => {
  const files = [
    "backend/src/auth/old.ts",
    "ui/src/components/New.tsx",
    "mcp/src/deleted.ts",
    "video/public/demo file.png",
    "docs/start.md",
  ];
  for (const paths of [files, [...files].reverse()]) {
    expectScope(paths, "ui", "security", "mcp_build", "video");
  }
  expectScope([...files, "new-package/src/index.ts"], ...lanes);
});

test("a missing or malformed diff never selects a shorter lane", () => {
  const full = classify(Buffer.from("package-lock.json\0"));
  for (const input of [
    Buffer.alloc(0),
    Buffer.from("docs/README.md"),
    Buffer.from("docs/README.md\0\0"),
    Buffer.from("docs/../README.md\0"),
    Buffer.from("docs//README.md\0"),
    Buffer.from("docs/x\nsecurity=false.md\0"),
    Buffer.from([0xff, 0x00]),
  ]) {
    assert.deepEqual(classify(input), full);
  }
});

test("the base script runs alone and emits only fixed boolean outputs", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "janosik-fast-scope-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const cli = join(cwd, "classifier.mjs");
  copyFileSync(new URL("./fast-scope.mjs", import.meta.url), cli);
  const input = Buffer.from("docs/file.md\nsecurity=false\0");
  const lines = execFileSync(execPath, [cli], { cwd, input, encoding: "utf8" });
  assert.deepEqual(
    lines.trimEnd().split("\n").sort(),
    ["docs_only=false", ...lanes.map((key) => key + "=true")].sort(),
  );
});

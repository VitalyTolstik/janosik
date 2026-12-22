import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath } from "node:process";
import test from "node:test";

import { classify } from "./fast-scope.mjs";

const lanes = [
  "desktop",
  "desktop_ui",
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
    ["docs_only", "desktop_only", ...lanes].map((key) => [
      key,
      selected.includes(key),
    ]),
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

test("native and desktop UI paths are independent and compose with server checks", () => {
  for (const path of [
    "src-tauri/src/lib.rs",
    "src-tauri/Cargo.lock",
    "src-tauri/tauri.conf.json",
    "src-tauri/migrations/001.sql",
    "scripts/desktop/check_migration.py",
  ])
    expectScope([path, "docs/desktop.md"], "desktop_only", "desktop");
  expectScope(
    ["ui/vite/desktop.ts", "ui/src/desktop/main.tsx"],
    "desktop_only",
    "desktop_ui",
  );
  expectScope(
    ["src-tauri/src/main.rs", "ui/src/desktop/x.test.ts"],
    "desktop_only",
    "desktop",
    "desktop_ui",
  );
  expectScope(
    ["src-tauri/build.rs", "ui/src/components/Card.tsx"],
    "desktop",
    "ui",
  );
  expectScope(
    ["src-tauri/Cargo.toml", "backend/src/auth/session.ts"],
    "desktop",
    "security",
  );
  expectScope(
    ["ui/vite/other.ts", "ui/src/desktop/main.tsx"],
    "desktop_ui",
    "ui_all",
    "ui",
  );
  expectScope(["src-tauri/Cargo.toml", "new-package/index.js"], ...lanes);
  expectScope(["src-tauri-extra/foo.rs"], ...lanes);
});

test("only isolated desktop fields can narrow shared manifest and locale changes", () => {
  const root = { scripts: { build: "vite" }, devDependencies: { eslint: "1" } };
  const changed = structuredClone(root);
  changed.scripts["desktop:dev"] = "tauri dev";
  changed.devDependencies["@tauri-apps/cli"] = "2";
  const ui = { dependencies: { react: "19" } };
  const nextUi = {
    dependencies: { ...ui.dependencies, "@tauri-apps/api": "2" },
  };
  const lock = {
    packages: { "": root, ui, "node_modules/react": { version: "19" } },
  };
  const nextLock = {
    packages: {
      ...lock.packages,
      "": changed,
      ui: nextUi,
      "node_modules/@tauri-apps/cli": { dev: true },
      "node_modules/@tauri-apps/cli-linux-x64-gnu": { dev: true },
      "node_modules/@tauri-apps/api": { version: "2" },
    },
  };
  const locale = "ui/src/locales/en/translation.json";
  const before = {
    "package.json": root,
    "ui/package.json": ui,
    "package-lock.json": lock,
    [locale]: { title: "Board" },
  };
  const after = {
    "package.json": changed,
    "ui/package.json": nextUi,
    "package-lock.json": nextLock,
    [locale]: { title: "Board", "desktop.preview": "Preview" },
  };
  const read = (rev, path) =>
    JSON.stringify((rev === "base" ? before : after)[path]);
  const files = Buffer.from(Object.keys(before).join("\0") + "\0");
  const onlyUI = classify(Buffer.from("ui/src/desktop/main.tsx\0"));
  const full = classify(Buffer.alloc(0));
  assert.deepEqual(classify(files, read), onlyUI);
  assert.deepEqual(classify(files), full);
  assert.deepEqual(
    classify(files, () => "{broken"),
    full,
  );
  assert.deepEqual(
    classify(files, () => {
      throw new Error("Missing blob");
    }),
    full,
  );
  after[locale].title = "Home";
  assert.deepEqual(
    classify(files, read),
    classify(Buffer.from("ui/src/desktop/main.tsx\0ui/src/i18n.ts\0")),
  );
  changed.scripts.build = "different";
  assert.deepEqual(classify(files, read), full);
  changed.scripts.build = root.scripts.build;
  nextLock.packages["node_modules/react"] = { version: "20" };
  assert.deepEqual(classify(files, read), full);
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
    [
      "docs_only=false",
      "desktop_only=false",
      ...lanes.map((key) => key + "=true"),
    ].sort(),
  );
});

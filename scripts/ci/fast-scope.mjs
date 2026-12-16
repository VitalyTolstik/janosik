import { isUtf8 } from "node:buffer";
import { log } from "node:console";
import { readFileSync } from "node:fs";

// This file is copied from the PR base to a temporary directory on the
// runner. Keep it self-contained and never emit paths as workflow outputs.
const flags = [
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

const access = ["security"];
const runtime = ["consumer", "security"];
const board = ["cards", "security"];
const command = [...board, "shared"];
const database = ["migrations", ...runtime];
const infrastructure = ["deploy", "extended"];

const presentation = new Set([
  "README.md",
  ".github/readme/arch-dark.png",
  ".github/readme/arch-light.png",
  ".github/readme/arch-dark.svg",
  ".github/readme/arch-light.svg",
]);

// Prefixes ending with "/" cover a subtree. Other entries are exact files.
// A path can contribute to multiple lanes. Empty lists require the normal
// lint, type and unit jobs only. Unknown paths opt in to every lane.
const rules = [
  [
    [],
    [
      "LICENSE",
      "AGENTS.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "TRADEMARK.md",
      ".mailmap",
      ".gitignore",
      ".github/ISSUE_TEMPLATE/",
      "docs/guide/media/",
      "docs/assets/",
      "log-journal/",
      "e2e/tests/",
      "e2e/fixtures/",
      "e2e/helpers/",
      "e2e/data/",
      "backend/src/activity/",
      "backend/src/health/",
      "backend/src/notifications/",
      "backend/src/ops/",
      "backend/src/queues/",
    ],
  ],
  [["ui"], ["ui/src/", "brand/src/", "shared/src/"]],
  [
    ["ui_all", "ui"],
    [
      "ui/public/",
      "ui/vite/",
      "ui/src/test/",
      "ui/index.html",
      "ui/components.json",
      "ui/vite.config.ts",
      "ui/vite.library.ts",
      "ui/vitest.config.ts",
      "ui/tsconfig.json",
      "ui/tsconfig.app.json",
      "ui/tsconfig.node.json",
      "ui/tsconfig.library.json",
      "brand/assets/",
      "tests/ui-consumer/",
    ],
  ],
  [["shared"], ["shared/src/", "ui/src/store/"]],
  [
    access,
    [
      "ui/src/api/",
      "ui/src/auth/",
      "ui/src/admin/",
      "ui/src/share/",
      "ui/src/components/auth/",
      "ui/src/components/account/",
      "ui/src/components/agents/",
      "shared/src/types/",
      "shared/src/api.ts",
      "shared/src/share.ts",
      "backend/src/admin/",
      "backend/src/agents/",
      "backend/src/agent-sessions/",
      "backend/src/approvals/",
      "backend/src/attachments/",
      "backend/src/auth/",
      "backend/src/common/",
      "backend/src/config/",
      "backend/src/invitations/",
      "backend/src/mailer/",
      "backend/src/oauth/",
      "backend/src/plans/",
      "backend/src/realtime/",
      "backend/src/runs/",
      "backend/src/share/",
      "backend/src/users/",
      "backend/test/",
      "contracts/openapi.yaml",
    ],
  ],
  [
    board,
    ["backend/src/cards/", "backend/src/comments/", "backend/src/boards/"],
  ],
  [
    command,
    ["backend/src/commands/", "backend/src/common/board-write.service.ts"],
  ],
  [
    runtime,
    [
      "sdk/",
      "tests/consumer/",
      "tests/kit/",
      "scripts/kit/",
      "scripts/pack-kit.mjs",
      "backend/src/runtime.ts",
      "backend/src/main.ts",
      "backend/src/bootstrap.ts",
      "backend/src/app.module.ts",
      "backend/src/common/write-policy.ts",
      "backend/src/common/transaction-bridge.ts",
      "scripts/pack-runtime.mjs",
      "scripts/verify-runtime.mjs",
    ],
  ],
  [
    database,
    [
      "backend/prisma/",
      "backend/src/common/prisma/",
      "backend/scripts/check-command-log-migration.cjs",
      "backend/scripts/migrate-test-db.cjs",
    ],
  ],
  [["mcp_build"], ["mcp/", "skills/janosik/"]],
  [["deploy"], ["deploy/", "scripts/deploy/"]],
  [["video"], ["video/"]],
  [
    infrastructure,
    [
      ".github/workflows/",
      ".github/codeql/",
      "scripts/ci/",
      "scripts/perf/",
      "scripts/check-release-version.mjs",
      "scripts/check-release-version.test.mjs",
      "scripts/disposable-compose.sh",
      "scripts/install-public.test.sh",
      "scripts/self-host-smoke.sh",
      "CHANGELOG.md",
      "install.sh",
      "Dockerfile",
      "mcp/Dockerfile",
      ".dockerignore",
      "docker-entrypoint.sh",
      "docker-compose.yml",
      "docker-compose.scale.yml",
      "backend/docker/",
      "backend/docker-compose.yml",
      ".env.example",
      "backend/.env.example",
    ],
  ],
];

function allChecks() {
  return {
    docs_only: false,
    ...Object.fromEntries(flags.map((key) => [key, true])),
  };
}

/** Consume the raw bytes of git diff --no-renames --name-only -z. */
export function classify(input) {
  if (!isUtf8(input) || input.at(-1) !== 0) return allChecks();
  const files = input.toString("utf8").slice(0, -1).split("\0");
  const selected = new Set();
  let docsOnly = true;
  for (const file of files) {
    if (
      file.split("/").some((part) => !part || part === "." || part === "..") ||
      file.includes("\\") ||
      file.includes("\n") ||
      file.includes("\r")
    )
      return allChecks();
    if (
      presentation.has(file) ||
      (file.startsWith("docs/") && file.endsWith(".md"))
    )
      continue;
    docsOnly = false;
    // The static job already runs these tests on every change.
    if (/^scripts\/ci\/[^/]+\.test\.mjs$/u.test(file)) continue;
    let known = false;
    for (const [lanes, paths] of rules) {
      if (
        paths.some((path) =>
          path.endsWith("/") ? file.startsWith(path) : path === file,
        )
      ) {
        known = true;
        for (const lane of lanes) selected.add(lane);
      }
    }
    if (!known) return allChecks();
  }
  return {
    docs_only: docsOnly,
    ...Object.fromEntries(flags.map((key) => [key, selected.has(key)])),
  };
}

if (import.meta.main) {
  for (const [key, value] of Object.entries(classify(readFileSync(0)))) {
    log(key + "=" + value);
  }
}

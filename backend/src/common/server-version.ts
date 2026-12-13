import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Backend package version for the identity/whoami surface (TASK-166).
 *
 * The JSON ships next to `src`/`dist`, so `../../package.json` resolves to
 * `backend/package.json` both under ts-jest and in the compiled image.
 */
export function readServerVersion(): string {
  // A release without its package manifest is broken. Fail at startup instead
  // of advertising an invented version in identity, diagnostics and logs.
  const raw = readFileSync(join(__dirname, "../../package.json"), "utf8");
  const pkg = JSON.parse(raw) as { version?: unknown } | null;
  if (typeof pkg?.version !== "string" || !pkg.version.trim()) {
    throw new Error("Missing backend version in package.json");
  }
  return pkg.version.trim();
}

export const SERVER_VERSION = readServerVersion();

/** Public API major version advertised to agents. */
export const API_VERSION = "1";

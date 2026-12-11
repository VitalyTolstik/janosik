import { hostname } from "node:os";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const codes = new Set([
  "migrations_started",
  "migrations_retry",
  "migrations_completed",
  "migrations_failed",
  "indexes_started",
  "indexes_completed",
  "indexes_failed",
]);
const code = process.argv[2];
if (!codes.has(code)) process.exit(1);

const release = /^[a-f0-9]{7,40}$/.test(process.env.GIT_COMMIT ?? "")
  ? process.env.GIT_COMMIT
  : undefined;
const record = {
  source: "api",
  event: "runtime.deploy",
  level: code.endsWith("_failed")
    ? "error"
    : code.endsWith("_retry")
      ? "warn"
      : "info",
  code,
  release,
  runId:
    process.env.JANOSIK_BOOT_ID ??
    createHash("sha256").update(hostname()).digest("hex").slice(0, 16),
};
console.log(JSON.stringify(record));
try {
  if (process.env.JANOSIK_JOURNAL_URL) {
    const url = new URL("/records", process.env.JANOSIK_JOURNAL_URL);
    const file = process.env.JANOSIK_JOURNAL_WRITE_TOKEN_FILE;
    const token = file ? (await readFile(file, "utf8")).trim() : undefined;
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify([record]),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      redirect: "error",
      signal: AbortSignal.timeout(700),
    });
    await response.body?.cancel();
  }
} catch {
  // The local container log remains available during collector outages.
}

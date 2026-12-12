import { hostname } from "node:os";
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";

const codes = new Set([
  "api_start_failed",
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
const attempt = /^(?:[1-9]|10)$/.test(process.argv[3] ?? "")
  ? Number(process.argv[3])
  : 1;
const since = /^[0-9]{10}$/.test(process.argv[4] ?? "")
  ? Number(process.argv[4]) * 1000
  : undefined;
const bootId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
  process.env.JANOSIK_BOOT_ID ?? "",
)
  ? process.env.JANOSIK_BOOT_ID
  : undefined;
const record = {
  source: "api",
  event: code === "api_start_failed" ? "runtime.api" : "runtime.deploy",
  requestId: randomUUID(),
  durationMs: since ? Math.max(0, Date.now() - since) : undefined,
  context: {
    stage: "service",
    bootId,
    attemptId: randomUUID(),
    attempt,
    maxAttempts: code.startsWith("migrations_") ? 10 : 1,
    dependency:
      code === "api_start_failed"
        ? "runtime"
        : code.startsWith("migrations_")
          ? "migration"
          : "index",
    delayMs: code === "migrations_retry" ? 3000 : undefined,
  },
  level: code.endsWith("_failed")
    ? "error"
    : code.endsWith("_retry")
      ? "warn"
      : "info",
  code,
  release,
  runId:
    bootId ??
    createHash("sha256").update(hostname()).digest("hex").slice(0, 16),
};
console.log(JSON.stringify(record));
try {
  if (process.env.JANOSIK_JOURNAL_URL) {
    const url = new URL("/records", process.env.JANOSIK_JOURNAL_URL);
    const file = process.env.JANOSIK_JOURNAL_WRITE_TOKEN_FILE;
    const token = file ? (await readFile(file, "utf8")).trim() : undefined;
    if (!token || !/^[a-f0-9]{64}$/.test(token))
      throw Error("Missing journal credential");
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify([record]),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(700),
    });
    await response.body?.cancel();
  }
} catch {
  // The local container log remains available during collector outages.
}

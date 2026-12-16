import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

// This fixture runs inside the isolated consumer image. Register the API
// contract first so its migrations finish before the CLI uses that database.
import "../dist/contract.test.js";
import { createJournalAuthorization } from "./log-journal/auth.mjs";
import { createJournalServer } from "./log-journal/server.mjs";
import { JournalStore } from "./log-journal/store.mjs";

const exec = promisify(execFile);

test("the packaged master CLI creates and lists the first owner", async () => {
  const { DATABASE_URL } = process.env;
  assert.equal(
    DATABASE_URL,
    "postgresql://consumer:local-test-only@127.0.0.1:5432/consumer_test",
  );
  const cli = join(import.meta.dirname, "backend/scripts/admin-cli.cjs");
  const email = "owner@example.invalid";
  await exec(process.execPath, [cli, "create", "--email", email], {
    env: { DATABASE_URL, ADMIN_PASSWORD: randomBytes(32).toString("hex") },
  });
  const { stdout } = await exec(process.execPath, [cli, "list"], {
    env: { DATABASE_URL },
  });
  assert.deepEqual(stdout.trim().split(/\s+/).slice(0, 2), [email, "owner"]);
});

test("the packaged journal persists and serves a boot event", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kit-journal-"));
  const files = Object.fromEntries(
    ["write", "mcp", "read", "manage"].map((role) => [
      role,
      join(directory, role),
    ]),
  );
  try {
    const authorize = createJournalAuthorization(files);
    await using server = createJournalServer(new JournalStore(directory), {
      authorize,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const boot = join(import.meta.dirname, "log-journal/boot.mjs");
    const { stdout } = await exec(
      process.execPath,
      [boot, "migrations_completed"],
      {
        env: {
          JANOSIK_JOURNAL_URL: origin,
          JANOSIK_JOURNAL_WRITE_TOKEN_FILE: files.write,
        },
      },
    );
    const { requestId } = JSON.parse(stdout);
    const token = (await readFile(files.read, "utf8")).trim();
    const response = await fetch(origin + "/records?requestId=" + requestId, {
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const { records } = await response.json();
    assert.ok(
      records.some(
        (record) =>
          record.requestId === requestId &&
          record.code === "migrations_completed",
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

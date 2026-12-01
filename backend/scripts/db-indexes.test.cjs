// INBOX-11 prebuild regression: db-indexes.cjs must be runnable against the
// previous release's schema, where AttentionNotification.cardId does not exist
// yet. The script is the documented step *before* `prisma migrate deploy`, so
// a bare CONCURRENTLY index would fail with 42703 on an existing install.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");
const { PrismaClient } = require("@prisma/client");

require("dotenv").config();

const BACKEND_ROOT = path.resolve(__dirname, "..");

function withDatabase(url, database) {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

test("db-indexes prebuilds cardId on the previous-release schema", async () => {
  const baseUrl = process.env.DATABASE_URL;
  assert.ok(baseUrl, "DATABASE_URL is required");

  const tempDatabase = `janosik_idx_test_${process.pid}_${Date.now()}`;
  const admin = new PrismaClient({
    datasources: { db: { url: withDatabase(baseUrl, "postgres") } },
  });
  const tempUrl = withDatabase(baseUrl, tempDatabase);

  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${tempDatabase}"`);
    const temp = new PrismaClient({
      datasources: { db: { url: tempUrl } },
    });
    try {
      // The shape the previous release has: no cardId, but the columns the
      // other AttentionNotification indexes need are present.
      await temp.$executeRawUnsafe(`
        CREATE TABLE "AttentionNotification" (
          "id" TEXT NOT NULL,
          "userId" TEXT NOT NULL,
          "type" TEXT NOT NULL,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "AttentionNotification_pkey" PRIMARY KEY ("id")
        )
      `);

      execFileSync(process.execPath, ["scripts/db-indexes.cjs"], {
        cwd: BACKEND_ROOT,
        env: { ...process.env, DATABASE_URL: tempUrl },
        stdio: "inherit",
      });

      const columns = await temp.$queryRawUnsafe(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'AttentionNotification'
           AND column_name = 'cardId'`,
      );
      assert.equal(columns.length, 1, "cardId column was not added");

      const indexes = await temp.$queryRawUnsafe(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = current_schema()
           AND tablename = 'AttentionNotification'`,
      );
      const names = new Set(indexes.map((row) => row.indexname));
      assert.ok(
        names.has("AttentionNotification_cardId_idx"),
        "cardId index was not built",
      );
      assert.ok(
        names.has("AttentionNotification_userId_type_createdAt_idx"),
        "the existing category index was not built",
      );
    } finally {
      await temp.$disconnect();
    }
  } finally {
    await admin
      .$executeRawUnsafe(
        `DROP DATABASE IF EXISTS "${tempDatabase}" WITH (FORCE)`,
      )
      .catch(() => undefined);
    await admin.$disconnect();
  }
});

// TASK-148 (B8) — build the retention indexes on a live instance without
// blocking writes.
//
// `prisma migrate deploy` runs each migration inside a transaction, where
// `CREATE INDEX CONCURRENTLY` is illegal. The retention migrations create
// indexes inline, which is fine on a fresh install. On an existing instance
// with large content, command or agent-history tables, run this script first:
//
//   npm run db:indexes --workspace backend
//
// Prisma's `$executeRawUnsafe` runs each statement in autocommit, so the
// CONCURRENTLY build takes only a brief lock. The following migration then
// sees `IF NOT EXISTS` satisfied and is a no-op.
//
// Additive column prerequisites (e.g. INBOX-11's `cardId`) run first, also
// with IF NOT EXISTS, because this script is documented to run *before* the
// release migration on the previous release's schema.
//
// Exception: `Card_issueKey_key` indexes a column added by the card-keys
// migration. Run this script after that metadata migration; before it exists
// the statement is skipped with a clear message.
require("dotenv").config();

const { PrismaClient } = require("@prisma/client");

/**
 * Column additions that must exist before their CONCURRENTLY index can be
 * built. On an existing install the previous release's schema does not have
 * them yet, and this script runs *before* `prisma migrate deploy`. Each
 * statement is additive and idempotent; the matching migration also uses
 * `IF NOT EXISTS`, so whichever runs first wins.
 */
const PREREQUISITES = [
  {
    table: "AttentionNotification",
    column: "cardId",
    sql: `ALTER TABLE "AttentionNotification" ADD COLUMN IF NOT EXISTS "cardId" TEXT`,
  },
];

const STATEMENTS = [
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Board_deletedAt_idx" ON "Board"("deletedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Column_deletedAt_idx" ON "Column"("deletedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Card_deletedAt_idx" ON "Card"("deletedAt")`,
  // Card keys: the migration defers this unique index on a large Card table
  // so boot cannot take a SHARE lock. Run this *after* the metadata migration.
  `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Card_issueKey_key" ON "Card"("issueKey")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "CardLink_deletedAt_idx" ON "CardLink"("deletedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Label_deletedAt_idx" ON "Label"("deletedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Checklist_deletedAt_idx" ON "Checklist"("deletedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "ChecklistItem_deletedAt_idx" ON "ChecklistItem"("deletedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Comment_deletedAt_idx" ON "Comment"("deletedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "RefreshToken_expiresAt_idx" ON "RefreshToken"("expiresAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "RefreshToken_revokedAt_idx" ON "RefreshToken"("revokedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "AdminRefreshToken_expiresAt_idx" ON "AdminRefreshToken"("expiresAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "AdminRefreshToken_revokedAt_idx" ON "AdminRefreshToken"("revokedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "BoardShare_expiresAt_idx" ON "BoardShare"("expiresAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "BoardShare_revokedAt_idx" ON "BoardShare"("revokedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "AgentSession_endedAt_idx" ON "AgentSession"("endedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "ApprovalRequest_status_decidedAt_idx" ON "ApprovalRequest"("status", "decidedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "ApprovalRequest_status_consumedAt_idx" ON "ApprovalRequest"("status", "consumedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "BoardMember_expiresAt_idx" ON "BoardMember"("expiresAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Activity_createdAt_idx" ON "Activity"("createdAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "ReminderSent_dueDate_idx" ON "ReminderSent"("dueDate")`,
  // INBOX-01: category-filtered inbox pages and per-category counts.
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "AttentionNotification_userId_type_createdAt_idx" ON "AttentionNotification"("userId", "type", "createdAt")`,
  // INBOX-11: find and delete every notification of a card during its lifecycle.
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "AttentionNotification_cardId_idx" ON "AttentionNotification"("cardId")`,
  // TASK-156: the code sweeps filtered an unindexed column pair.
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailVerificationCode_expiresAt_idx" ON "EmailVerificationCode"("expiresAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailVerificationCode_consumedAt_idx" ON "EmailVerificationCode"("consumedAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailChangeCode_expiresAt_idx" ON "EmailChangeCode"("expiresAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailChangeCode_consumedAt_idx" ON "EmailChangeCode"("consumedAt")`,
  // TASK-185.2 deliberately does not prebuild `Activity_commentId_idx`: the
  // `commentId` column is added by migration 20261122120000, so a concurrent
  // prebuild would fail on an older install. That migration creates the
  // index inline with IF NOT EXISTS instead.
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Activity_revisionId_expr_idx" ON "Activity" ((("details"->>'revisionId')))`,
];

(async () => {
  const prisma = new PrismaClient();
  try {
    for (const prerequisite of PREREQUISITES) {
      const [{ exists }] = await prisma.$queryRaw`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_name = ${prerequisite.table}
        ) AS "exists"
      `;
      if (!exists) {
        console.log(
          `skip ${prerequisite.table}.${prerequisite.column} (missing ${prerequisite.table})`,
        );
        continue;
      }
      const started = Date.now();
      await prisma.$executeRawUnsafe(prerequisite.sql);
      console.log(
        `ok ${prerequisite.table}.${prerequisite.column} (${Date.now() - started} ms)`,
      );
    }
    for (const sql of STATEMENTS) {
      const [, name, table] = sql.match(/"(\w+)" ON "(\w+)"/);
      const [{ exists }] = await prisma.$queryRaw`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_name = ${table}
        ) AS "exists"
      `;
      // Older releases may predate some of the indexed tables.
      if (!exists) {
        console.log(`skip ${name} (missing ${table})`);
        continue;
      }
      if (name === "Card_issueKey_key") {
        const [{ hasColumn }] = await prisma.$queryRaw`
          SELECT EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'Card'
              AND column_name = 'issueKey'
          ) AS "hasColumn"
        `;
        if (!hasColumn) {
          console.log(
            `skip ${name} (missing Card.issueKey; run after the card-keys metadata migration)`,
          );
          continue;
        }
      }
      const started = Date.now();
      // An interrupted CONCURRENTLY build leaves the index present but
      // `indisvalid = false`; `IF NOT EXISTS` would keep it forever
      // (TASK-156). Drop that husk and rebuild.
      const existing = await prisma.$queryRaw`
        SELECT i.indisvalid AS valid
        FROM pg_index i
        JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_class tbl ON tbl.oid = i.indrelid
        JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
        WHERE idx.relname = ${name}
          AND tbl.relname = ${table}
          AND ns.nspname = current_schema()
      `;
      if (existing.length > 0 && existing[0].valid === false) {
        console.log(`drop invalid ${name}`);
        await prisma.$executeRawUnsafe(
          `DROP INDEX CONCURRENTLY IF EXISTS "${name}"`,
        );
      }
      await prisma.$executeRawUnsafe(sql);
      console.log(`ok ${name} (${Date.now() - started} ms)`);
    }
    console.log("retention indexes ready");
  } finally {
    await prisma.$disconnect();
  }
})().catch((error) => {
  console.error(`db:indexes failed: ${error.message}`);
  process.exit(1);
});

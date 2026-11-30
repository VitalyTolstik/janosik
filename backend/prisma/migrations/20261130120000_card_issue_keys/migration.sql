-- TASK card-keys: human-readable board prefixes and card issue keys.
--
-- Staged rollout (safe on a live instance):
--   1. This migration adds the namespace table and the nullable `issueKey`
--      column with its unique index. Nothing writes the column yet, so an old
--      application version keeps working unchanged.
--   2. Deploy the new application image. New cards receive keys on creation;
--      existing cards stay NULL until the backfill runs.
--   3. Run the idempotent backfill (`npm run backfill:card-keys -w backend`)
--      before announcing keys. It is resumable and uses bounded batches.
--   4. A later release may enforce `NOT NULL` after the backfill has filled
--      every live/archived/soft-deleted card. Do not do it in this migration:
--      a rolling deploy may still run the old writer for a few minutes.
--
-- Postgres unique indexes allow multiple NULLs, so the unique key constraint
-- can exist immediately without blocking rows the backfill has not reached.
CREATE TABLE "BoardCardKeyNamespace" (
    "id" TEXT NOT NULL,
    "prefix" VARCHAR(12) NOT NULL,
    "boardId" TEXT,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BoardCardKeyNamespace_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BoardCardKeyNamespace_lastNumber_check" CHECK ("lastNumber" >= 0)
);

ALTER TABLE "Card" ADD COLUMN "issueKey" VARCHAR(32);

CREATE UNIQUE INDEX "BoardCardKeyNamespace_prefix_key" ON "BoardCardKeyNamespace"("prefix");
CREATE UNIQUE INDEX "BoardCardKeyNamespace_boardId_key" ON "BoardCardKeyNamespace"("boardId");
CREATE UNIQUE INDEX "Card_issueKey_key" ON "Card"("issueKey");

ALTER TABLE "BoardCardKeyNamespace" ADD CONSTRAINT "BoardCardKeyNamespace_boardId_fkey"
    FOREIGN KEY ("boardId") REFERENCES "Board"("id") ON DELETE SET NULL ON UPDATE CASCADE;

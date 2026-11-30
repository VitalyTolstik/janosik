-- TASK card-keys: human-readable board prefixes and card issue keys.
--
-- Staged rollout:
--   1. This migration adds the namespace table and the nullable `issueKey`
--      column. It also builds the unique index inline when the `Card` table is
--      small (fresh installs/CI). On a large live table the build is skipped
--      and the migration is a metadata-only no-op for writes.
--   2. On a large table run `npm run db:indexes -w backend` now: the column
--      exists, and the script uses CREATE UNIQUE INDEX CONCURRENTLY outside a
--      transaction. Otherwise schedule a maintenance window instead of
--      skipping this step. See `backend/scripts/db-indexes.cjs`.
--   3. Deploy the new application image. New boards get a completed namespace
--      immediately; an old board without keys refuses live allocation until
--      its backfill has finished (409 `card_keys_backfilling`).
--   4. Run the idempotent backfill (`npm run backfill:card-keys -w backend`).
--      It assigns old cards in `createdAt,id` order, stamps
--      `BoardCardKeyNamespace.backfillCompletedAt`, and only then allows new
--      numbers. It is resumable and uses bounded batches.
--   5. A later release may enforce `NOT NULL` after every live/archived/
--      soft-deleted card has a key.
--
-- Rollback: the previous app version ignores the new table/column and issued
-- keys remain. Rolling the schema back removes `Card.issueKey` and the
-- registry — all issued keys are destroyed and cannot be recovered.
--
-- Postgres unique indexes allow multiple NULLs, so the unique key constraint
-- can exist immediately without blocking rows the backfill has not reached.
CREATE TABLE "BoardCardKeyNamespace" (
    "id" TEXT NOT NULL,
    "prefix" VARCHAR(12) NOT NULL,
    "boardId" TEXT,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,
    "backfillCompletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BoardCardKeyNamespace_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BoardCardKeyNamespace_lastNumber_check" CHECK ("lastNumber" >= 0)
);

-- Bound the AccessExclusive lock wait for the column add as well; SET LOCAL
-- applies to this migration transaction.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "Card" ADD COLUMN "issueKey" VARCHAR(32);

CREATE UNIQUE INDEX "BoardCardKeyNamespace_prefix_key" ON "BoardCardKeyNamespace"("prefix");
CREATE UNIQUE INDEX "BoardCardKeyNamespace_boardId_key" ON "BoardCardKeyNamespace"("boardId");

-- A plain CREATE UNIQUE INDEX takes a SHARE lock and blocks every Card write
-- while it scans. Keep the safe inline build for small tables; a large table
-- is deferred to `npm run db:indexes -w backend` (CONCURRENTLY), which runs
-- after this metadata migration and before the API starts (the entrypoint
-- does it automatically).

DO $$
DECLARE
  card_rows bigint;
  card_bytes bigint;
  card_pages_bytes bigint;
BEGIN
  SELECT GREATEST(c.reltuples, 0)::bigint,
         pg_total_relation_size(c.oid)::bigint,
         GREATEST(c.relpages, 0)::bigint * 8192
    INTO card_rows, card_bytes, card_pages_bytes
    FROM pg_class c
   WHERE c.relname = 'Card'
     AND c.relnamespace = current_schema()::regnamespace;

  IF COALESCE(card_bytes, 0) >= 67108864
     OR COALESCE(card_pages_bytes, 0) >= 67108864
     OR COALESCE(card_rows, 0) >= 1000000 THEN
    RAISE NOTICE
      'card keys: Card is % bytes (% pages-bytes) / % rows; deferring Card_issueKey_key to db:indexes (CREATE UNIQUE INDEX CONCURRENTLY)',
      card_bytes, card_pages_bytes, card_rows;
    RETURN;
  END IF;

  EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS "Card_issueKey_key" ON "Card"("issueKey")';
END;
$$;

ALTER TABLE "BoardCardKeyNamespace" ADD CONSTRAINT "BoardCardKeyNamespace_boardId_fkey"
    FOREIGN KEY ("boardId") REFERENCES "Board"("id") ON DELETE SET NULL ON UPDATE CASCADE;

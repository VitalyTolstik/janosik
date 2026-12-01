-- INBOX-11: card-scoped attention rows and their lifecycle cleanup.
--
-- 1. `cardId` gives DELETE_CARD / DELETE_COLUMN / the hard purge an indexed
--    key instead of a JSON scan. It is nullable and has no FK, exactly like
--    `commentId`: a card tombstone or purge must never be blocked by, or
--    cascade into, a notification row.
-- 2. Existing mention/agent/claim/assignment rows already carry the card id
--    in `data.cardId` (assignment only for a single-card event). Backfill the
--    column from that snapshot so the first deletion after the upgrade cleans
--    legacy rows too. Rows whose card cannot be resolved stay NULL; the list
--    DTO reports them as deleted and the UI renders them without a link.
--
-- On an existing instance with a large AttentionNotification table the inline
-- index build takes a SHARE lock while it scans. Prebuild it after pulling the
-- release code and before `prisma migrate deploy`:
--
--   npm run db:indexes -w backend
--   npm run prisma:deploy -w backend
--
-- The upstream pass uses CONCURRENTLY; `IF NOT EXISTS` here then makes the
-- migration a no-op. A fresh install gets the index inline.

ALTER TABLE "AttentionNotification"
  ADD COLUMN IF NOT EXISTS "cardId" TEXT;

CREATE INDEX IF NOT EXISTS "AttentionNotification_cardId_idx"
  ON "AttentionNotification"("cardId");

UPDATE "AttentionNotification"
SET "cardId" = "data"->>'cardId'
WHERE "cardId" IS NULL
  AND "data" IS NOT NULL
  AND jsonb_typeof("data") = 'object'
  AND "data"->>'cardId' IS NOT NULL
  AND "data"->>'cardId' <> ''
  AND "type" IN (
    'comment.mention',
    'agent.blocked',
    'agent.needs_human',
    'claim.expired',
    'card.assigned'
  );

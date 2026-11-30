-- INBOX-01: serve category-filtered inbox pages and per-category counts.
--
-- On an existing instance with a large AttentionNotification table this
-- inline CREATE INDEX takes a SHARE lock while it scans. The additive index
-- can be prebuilt without blocking writes first:
--
--   npm run db:indexes --workspace backend
--
-- That script runs the same statement with CONCURRENTLY; `IF NOT EXISTS`
-- here then makes the migration a no-op. A fresh install gets it inline.

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AttentionNotification_userId_type_createdAt_idx"
  ON "AttentionNotification"("userId", "type", "createdAt");

-- INBOX-01: serve category-filtered inbox pages and per-category counts.
--
-- On an existing instance with a large AttentionNotification table this
-- inline CREATE INDEX takes a SHARE lock while it scans. The additive index
-- MUST be prebuilt after pulling the release code and BEFORE
-- `prisma migrate deploy` (the container entrypoint migrates on boot):
--
--   npm run db:indexes -w backend
--   npm run prisma:deploy -w backend
--
-- The index pass runs the same statement with CONCURRENTLY; `IF NOT EXISTS`
-- here then makes the migration a no-op. A fresh install gets it inline. On
-- Compose, schedule the upgrade in a quiet window when the prebuild was not
-- run: the entrypoint's index pass runs after migrations, so a large inbox
-- would otherwise build this index inline inside the migrate step.

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AttentionNotification_userId_type_createdAt_idx"
  ON "AttentionNotification"("userId", "type", "createdAt");

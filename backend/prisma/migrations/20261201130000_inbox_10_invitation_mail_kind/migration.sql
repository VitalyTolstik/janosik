-- INBOX-10: transactional invitation letters in the durable mail outbox.
--
-- Additive enum value: existing `broadcast`, `attention`, `digest` and
-- `reminder` rows are untouched. PostgreSQL 12+ allows ADD VALUE inside the
-- migration transaction; this migration does not insert an `invitation` row
-- in the same transaction, so no deferred-value split is needed.
--
-- Rollback: PostgreSQL cannot drop one enum value in place. A downgrade
-- deploys the previous application version against the same database and
-- leaves the extra `invitation` label harmless (the old code never reads it).
-- Dropping it requires a maintenance window that recreates the type; drain
-- the mail queue and delete `kind = 'invitation'` rows first.

ALTER TYPE "NotificationMailKind" ADD VALUE IF NOT EXISTS 'invitation';

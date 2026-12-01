-- INBOX-10: transactional invitation letters in the durable mail outbox.
--
-- Additive enum value: existing `broadcast`, `attention`, `digest` and
-- `reminder` rows are untouched. PostgreSQL 12+ allows ADD VALUE inside the
-- migration transaction; this migration does not insert an `invitation` row
-- in the same transaction, so no deferred-value split is needed.

ALTER TYPE "NotificationMailKind" ADD VALUE IF NOT EXISTS 'invitation';

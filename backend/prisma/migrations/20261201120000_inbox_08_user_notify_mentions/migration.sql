-- INBOX-08: separate mention e-mails from operational attention e-mails.
--
-- Adding a NOT NULL column with a default rewrites existing rows in the same
-- statement on PostgreSQL 11+, so every account is backfilled to `true` and
-- mention mail keeps working after the upgrade. The in-app inbox is not
-- affected: `notifyAttention` continues to gate operational letters only.

ALTER TABLE "User"
  ADD COLUMN "notifyMentions" BOOLEAN NOT NULL DEFAULT true;

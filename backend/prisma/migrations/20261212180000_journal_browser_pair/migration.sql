-- A client-reported response ID alone is not evidence that the attempts match.
ALTER TABLE "JournalAttempt" ADD COLUMN "clientPair" VARCHAR(64);
CREATE INDEX "JournalAttempt_clientPair_source_idx" ON "JournalAttempt" ("clientPair","source");

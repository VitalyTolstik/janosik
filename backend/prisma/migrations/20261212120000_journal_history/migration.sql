-- Keep this compact ledger independent of Command and Activity retention.
CREATE TABLE "JournalAttempt" (
    "seq" BIGSERIAL PRIMARY KEY,
    "attempt" UUID NOT NULL UNIQUE,
    "requestId" VARCHAR(128) NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "event" VARCHAR(64) NOT NULL,
    "method" VARCHAR(8),
    "route" VARCHAR(128),
    "source" VARCHAR(12) NOT NULL DEFAULT 'api',
    "level" VARCHAR(8) NOT NULL DEFAULT 'info',
    "outcome" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "actor" VARCHAR(16),
    "code" VARCHAR(64),
    "status" INTEGER,
    "durationMs" INTEGER
);
CREATE INDEX "JournalAttempt_requestId_seq_idx" ON "JournalAttempt"("requestId","seq");
CREATE INDEX "JournalAttempt_startedAt_idx" ON "JournalAttempt"("startedAt");
CREATE TABLE "JournalRelation" (
    "seq" BIGINT NOT NULL REFERENCES "JournalAttempt"("seq") ON DELETE CASCADE ON UPDATE CASCADE,
    "kind" VARCHAR(24) NOT NULL,
    "ref" VARCHAR(64) NOT NULL,
    "boardId" VARCHAR(64) NOT NULL DEFAULT '',
    "role" VARCHAR(16) NOT NULL,
    "key" VARCHAR(32),
    PRIMARY KEY ("seq","kind","ref","boardId","role")
);
CREATE INDEX "JournalRelation_kind_ref_seq_idx" ON "JournalRelation"("kind","ref","seq");
CREATE INDEX "JournalRelation_kind_key_boardId_idx" ON "JournalRelation"("kind","key","boardId");

ALTER TABLE "JournalAttempt"
  ADD COLUMN "delivery" VARCHAR(12) NOT NULL DEFAULT 'disabled',
  ADD COLUMN "schemaVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "parentRequestId" VARCHAR(128);
CREATE INDEX "JournalAttempt_parentRequestId_seq_idx" ON "JournalAttempt"("parentRequestId","seq");
CREATE TABLE "JournalDelivery" (
    "id" UUID PRIMARY KEY REFERENCES "JournalAttempt"("attempt") ON DELETE CASCADE ON UPDATE CASCADE,
    "record" JSONB NOT NULL,
    "due" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "tries" INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX "JournalDelivery_due_id_idx" ON "JournalDelivery"("due","id");
CREATE TABLE "JournalRegistry" (
    "id" INTEGER PRIMARY KEY,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "namespace" UUID NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO "JournalRegistry" ("id") VALUES (1);

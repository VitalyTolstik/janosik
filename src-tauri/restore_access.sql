-- Restore only. Run against a validated staging database BEFORE exposing any API.
-- Do not put this script in migrations. Abort on the first error and discard staging.
-- The caller owns a single BEGIN IMMEDIATE transaction, with foreign_keys=ON.
UPDATE ApiToken SET revokedAt=unixepoch('now')*1000 WHERE revokedAt IS NULL;
UPDATE AgentSession SET status='cancelled', endedAt=unixepoch('now')*1000,
  endReason='cancelled',currentCardId=NULL,currentRunId=NULL WHERE endedAt IS NULL;
UPDATE ApprovalRequest SET status='cancelled', decidedAt=unixepoch('now')*1000
  WHERE status IN ('pending','approved') AND consumedAt IS NULL;
UPDATE Board SET aggregateRevision=aggregateRevision+1
  WHERE EXISTS (SELECT 1 FROM "Column" c JOIN Card k ON k.columnId=c.id
    WHERE c.boardId=Board.id AND (k.claimedBy IS NOT NULL OR k.claimedByTokenId IS NOT NULL
       OR k.claimedBySessionId IS NOT NULL OR k.leaseUntil IS NOT NULL));
UPDATE Card SET claimedBy=NULL,claimedByTokenId=NULL,claimedBySessionId=NULL,leaseUntil=NULL,
  version=CASE WHEN deletedAt IS NULL THEN version+1 ELSE version END,
  updatedAt=CASE WHEN deletedAt IS NULL THEN unixepoch('now')*1000 ELSE updatedAt END
  WHERE claimedBy IS NOT NULL OR claimedByTokenId IS NOT NULL
     OR claimedBySessionId IS NOT NULL OR leaseUntil IS NOT NULL;
DELETE FROM IdempotencyRecord;
DELETE FROM DataExport;

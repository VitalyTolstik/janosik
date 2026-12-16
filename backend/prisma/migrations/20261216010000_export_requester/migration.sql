-- Historical jobs have no trustworthy principal. Leave both columns NULL.
ALTER TABLE "DataExport"
    ADD COLUMN "requestedByAdminId" TEXT,
    ADD COLUMN "requestedByUserId" TEXT,
    ADD CONSTRAINT "DataExport_requester_check" CHECK (
        "requestedByUserId" IS NULL
        OR ("requestedByAdminId" IS NULL AND "requestedByUserId" = "userId")
    );

-- A historical pending job cannot be resumed safely. Release it immediately
-- so the UI can offer a fresh request while preserving any ready artifact.
UPDATE "DataExport"
SET "status" = 'failed', "error" = 'export_access_revoked'
WHERE "status" = 'pending'
  AND "requestedByAdminId" IS NULL AND "requestedByUserId" IS NULL;

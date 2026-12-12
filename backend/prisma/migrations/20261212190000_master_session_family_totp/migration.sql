-- Every existing live cookie starts its own family. Access tokens issued
-- before this change have no sid and must be renewed using that cookie.
ALTER TABLE "AdminRefreshToken"
    ADD COLUMN "familyId" TEXT NOT NULL DEFAULT (gen_random_uuid())::text;

CREATE INDEX "AdminRefreshToken_adminId_familyId_revokedAt_idx"
    ON "AdminRefreshToken" ("adminId", "familyId", "revokedAt");
DROP INDEX "AdminRefreshToken_adminId_idx";

ALTER TABLE "AdminUser" ADD COLUMN "lastTotpStep" INTEGER;

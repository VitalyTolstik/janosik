ALTER TABLE "ApiToken" ADD COLUMN "journalRead" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "NotificationMail" ADD COLUMN "requestId" TEXT;

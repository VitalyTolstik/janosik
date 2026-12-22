-- Janosik desktop | SQLite 3.51.3+ (production) | enable foreign_keys on every connection

CREATE TABLE "User" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "email" TEXT NOT NULL UNIQUE,
  "displayName" TEXT,
  "avatarColor" TEXT,
  "avatarPath" TEXT,
  "disabledAt" INTEGER,
  "locale" TEXT,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
) STRICT;
CREATE INDEX "User_createdAt_idx" ON "User" ("createdAt");

CREATE TABLE "Board" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "title" TEXT NOT NULL CHECK(length("title") <= 100),
  "columnStyle" TEXT,
  "workflow" TEXT CHECK("workflow" IS NULL OR json_valid("workflow")),
  "agentPolicy" TEXT CHECK("agentPolicy" IS NULL OR json_valid("agentPolicy")),
  "agentPolicyVersion" INTEGER NOT NULL DEFAULT 1 CHECK("agentPolicyVersion" BETWEEN -2147483648 AND 2147483647),
  "agentsPausedAt" INTEGER,
  "agentsPausedBy" TEXT,
  "agentsPauseReason" TEXT,
  "archivedAt" INTEGER,
  "deletedAt" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0 CHECK("version" BETWEEN -2147483648 AND 2147483647),
  "aggregateRevision" INTEGER NOT NULL DEFAULT 0,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "updatedAt" INTEGER NOT NULL,
  "lastEpicNumber" INTEGER NOT NULL DEFAULT 0 CHECK("lastEpicNumber" BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE INDEX "Board_deletedAt_idx" ON "Board" ("deletedAt");

CREATE TABLE "BoardCardKeyNamespace" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "prefix" TEXT NOT NULL UNIQUE CHECK(length("prefix") <= 12),
  "boardId" TEXT UNIQUE,
  "lastNumber" INTEGER NOT NULL DEFAULT 0 CHECK("lastNumber" BETWEEN 0 AND 2147483647),
  "backfillCompletedAt" INTEGER,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "updatedAt" INTEGER NOT NULL,
  FOREIGN KEY ("boardId") REFERENCES "Board" ("id") ON DELETE SET NULL ON UPDATE CASCADE
) STRICT;


CREATE TABLE "ApiToken" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "boardId" TEXT,
  "readOnly" INTEGER NOT NULL DEFAULT false CHECK("readOnly" IN (0,1)),
  "rateLimitPerMinute" INTEGER CHECK("rateLimitPerMinute" BETWEEN -2147483648 AND 2147483647),
  "scopePreset" TEXT NOT NULL DEFAULT 'worker',
  "trustedCi" INTEGER NOT NULL DEFAULT false CHECK("trustedCi" IN (0,1)),
  "individualPausedAt" INTEGER,
  "individualPausedBy" TEXT,
  "individualPausedReason" TEXT,
  "stopAllPausedAt" INTEGER,
  "stopAllPausedBy" TEXT,
  "lastUsedAt" INTEGER,
  "expiresAt" INTEGER,
  "revokedAt" INTEGER,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "ApiToken_userId_idx" ON "ApiToken" ("userId");
CREATE INDEX "ApiToken_userId_individualPausedAt_idx" ON "ApiToken" ("userId", "individualPausedAt");
CREATE INDEX "ApiToken_userId_stopAllPausedAt_idx" ON "ApiToken" ("userId", "stopAllPausedAt");

CREATE TABLE "Command" (
  "id" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "actorType" TEXT NOT NULL DEFAULT 'human',
  "apiTokenId" TEXT,
  "agentSessionId" TEXT,
  "runId" TEXT,
  "agentName" TEXT,
  "seq" INTEGER NOT NULL CHECK("seq" BETWEEN 1 AND 9007199254740991),
  "type" TEXT NOT NULL,
  "payload" TEXT NOT NULL CHECK("payload" IS NULL OR json_valid("payload")),
  "result" TEXT NOT NULL CHECK("result" IS NULL OR json_valid("result")),
  "touches" TEXT NOT NULL CHECK(json_valid("touches") AND json_type("touches")='array'),
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  PRIMARY KEY ("id", "createdAt"),
  FOREIGN KEY ("boardId") REFERENCES "Board" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("actorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Command_boardId_seq_idx" ON "Command" ("boardId", "seq");
CREATE INDEX "Command_createdAt_idx" ON "Command" ("createdAt");
CREATE INDEX "Command_boardId_createdAt_seq_idx" ON "Command" ("boardId", "createdAt", "seq");
CREATE INDEX "Command_actorId_createdAt_idx" ON "Command" ("actorId", "createdAt");
CREATE INDEX "Command_type_createdAt_idx" ON "Command" ("type", "createdAt");
CREATE INDEX "Command_apiTokenId_createdAt_idx" ON "Command" ("apiTokenId", "createdAt");
CREATE INDEX "Command_agentSessionId_createdAt_idx" ON "Command" ("agentSessionId", "createdAt");
CREATE INDEX "Command_runId_idx" ON "Command" ("runId");

CREATE TABLE "CommandKey" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "boardId" TEXT NOT NULL,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
) STRICT;
CREATE INDEX "CommandKey_boardId_idx" ON "CommandKey" ("boardId");
CREATE INDEX "CommandKey_createdAt_idx" ON "CommandKey" ("createdAt");

CREATE TABLE "CommandDetail" (
  "commandId" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "data" TEXT NOT NULL CHECK("data" IS NULL OR json_valid("data")),
  PRIMARY KEY ("commandId", "createdAt")
) STRICT;
CREATE INDEX "CommandDetail_boardId_commandId_idx" ON "CommandDetail" ("boardId", "commandId");

CREATE TABLE "CommandPreimage" (
  "commandId" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "runId" TEXT,
  "data" TEXT NOT NULL CHECK("data" IS NULL OR json_valid("data")),
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  PRIMARY KEY ("commandId", "createdAt")
) STRICT;
CREATE INDEX "CommandPreimage_boardId_runId_idx" ON "CommandPreimage" ("boardId", "runId");
CREATE INDEX "CommandPreimage_createdAt_idx" ON "CommandPreimage" ("createdAt");

CREATE TABLE "AgentSession" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "apiTokenId" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "name" TEXT CHECK(length("name") <= 100),
  "clientName" TEXT CHECK(length("clientName") <= 100),
  "model" TEXT CHECK(length("model") <= 100),
  "status" TEXT NOT NULL DEFAULT 'active',
  "currentCardId" TEXT,
  "currentRunId" TEXT,
  "startedAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "lastHeartbeatAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "lastHeartbeatPublishedAt" INTEGER,
  "endedAt" INTEGER,
  "endReason" TEXT,
  "pausedAt" INTEGER,
  "pausedBy" TEXT,
  "pausedReason" TEXT,
  "summary" TEXT
) STRICT;
CREATE INDEX "AgentSession_apiTokenId_status_idx" ON "AgentSession" ("apiTokenId", "status");
CREATE INDEX "AgentSession_boardId_status_lastHeartbeatAt_idx" ON "AgentSession" ("boardId", "status", "lastHeartbeatAt");
CREATE INDEX "AgentSession_boardId_startedAt_idx" ON "AgentSession" ("boardId", "startedAt");
CREATE INDEX "AgentSession_userId_startedAt_idx" ON "AgentSession" ("userId", "startedAt");
CREATE INDEX "AgentSession_lastHeartbeatAt_idx" ON "AgentSession" ("lastHeartbeatAt");
CREATE INDEX "AgentSession_endedAt_idx" ON "AgentSession" ("endedAt");

CREATE TABLE "AgentRun" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "boardId" TEXT NOT NULL,
  "apiTokenId" TEXT,
  "agentSessionId" TEXT,
  "actorId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'applied',
  "clientRunId" TEXT,
  "planHash" TEXT,
  "approvalId" TEXT UNIQUE,
  "commandCount" INTEGER NOT NULL DEFAULT 0 CHECK("commandCount" BETWEEN -2147483648 AND 2147483647),
  "firstSeq" INTEGER CHECK(firstSeq BETWEEN 1 AND 9007199254740991),
  "lastSeq" INTEGER CHECK(lastSeq BETWEEN 1 AND 9007199254740991),
  "revertsRunId" TEXT,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "appliedAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "revertedAt" INTEGER,
  UNIQUE ("boardId", "clientRunId")
) STRICT;
CREATE INDEX "AgentRun_boardId_createdAt_idx" ON "AgentRun" ("boardId", "createdAt");
CREATE INDEX "AgentRun_agentSessionId_createdAt_idx" ON "AgentRun" ("agentSessionId", "createdAt");
CREATE INDEX "AgentRun_apiTokenId_createdAt_idx" ON "AgentRun" ("apiTokenId", "createdAt");

CREATE TABLE "ApprovalRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "boardId" TEXT NOT NULL,
  "cardId" TEXT,
  "requestedBy" TEXT NOT NULL,
  "requestedByTokenId" TEXT NOT NULL,
  "agentSessionId" TEXT,
  "kind" TEXT NOT NULL,
  "actionType" TEXT NOT NULL,
  "summary" TEXT NOT NULL CHECK(length("summary") <= 500),
  "risk" TEXT NOT NULL DEFAULT 'medium',
  "plan" TEXT NOT NULL CHECK("plan" IS NULL OR json_valid("plan")),
  "planHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "expiresAt" INTEGER NOT NULL,
  "decidedBy" TEXT,
  "decidedAt" INTEGER,
  "decisionComment" TEXT,
  "runId" TEXT,
  "consumedAt" INTEGER,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
) STRICT;
CREATE INDEX "ApprovalRequest_boardId_status_createdAt_idx" ON "ApprovalRequest" ("boardId", "status", "createdAt");
CREATE INDEX "ApprovalRequest_boardId_agentSessionId_status_idx" ON "ApprovalRequest" ("boardId", "agentSessionId", "status");
CREATE INDEX "ApprovalRequest_requestedByTokenId_status_idx" ON "ApprovalRequest" ("requestedByTokenId", "status");
CREATE INDEX "ApprovalRequest_expiresAt_status_idx" ON "ApprovalRequest" ("expiresAt", "status");
CREATE INDEX "ApprovalRequest_status_decidedAt_idx" ON "ApprovalRequest" ("status", "decidedAt");
CREATE INDEX "ApprovalRequest_status_consumedAt_idx" ON "ApprovalRequest" ("status", "consumedAt");
CREATE INDEX "ApprovalRequest_planHash_idx" ON "ApprovalRequest" ("planHash");

CREATE TABLE "IdempotencyRecord" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "scope" TEXT NOT NULL,
  "actorKey" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'in_progress',
  "responseStatus" INTEGER CHECK("responseStatus" BETWEEN -2147483648 AND 2147483647),
  "responseBody" TEXT CHECK("responseBody" IS NULL OR json_valid("responseBody")),
  "resourceId" TEXT,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "expiresAt" INTEGER NOT NULL,
  UNIQUE ("scope", "actorKey", "key")
) STRICT;
CREATE INDEX "IdempotencyRecord_expiresAt_idx" ON "IdempotencyRecord" ("expiresAt");

CREATE TABLE "Column" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "boardId" TEXT NOT NULL,
  "title" TEXT NOT NULL CHECK(length("title") <= 100),
  "wipLimit" INTEGER CHECK("wipLimit" BETWEEN -2147483648 AND 2147483647),
  "accentType" TEXT,
  "accentValue" TEXT,
  "position" INTEGER NOT NULL CHECK("position" BETWEEN -2147483648 AND 2147483647),
  "deletedAt" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0 CHECK("version" BETWEEN -2147483648 AND 2147483647),
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "updatedAt" INTEGER NOT NULL,
  FOREIGN KEY ("boardId") REFERENCES "Board" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Column_boardId_position_idx" ON "Column" ("boardId", "position");
CREATE INDEX "Column_boardId_id_idx" ON "Column" ("boardId", "id");
CREATE INDEX "Column_deletedAt_idx" ON "Column" ("deletedAt");

CREATE TABLE "Card" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "issueKey" TEXT UNIQUE CHECK(length("issueKey") <= 32),
  "columnId" TEXT NOT NULL,
  "epicId" TEXT,
  "title" TEXT NOT NULL CHECK(length("title") <= 300),
  "description" TEXT,
  "descriptionLength" INTEGER NOT NULL DEFAULT 0 CHECK("descriptionLength" BETWEEN -2147483648 AND 2147483647),
  "coverType" TEXT,
  "coverValue" TEXT,
  "dueDate" INTEGER,
  "priority" TEXT,
  "assigneeId" TEXT,
  "claimedBy" TEXT,
  "claimedByTokenId" TEXT,
  "claimedBySessionId" TEXT,
  "leaseUntil" INTEGER,
  "acceptanceCriteria" TEXT NOT NULL CHECK(json_valid("acceptanceCriteria") AND json_type("acceptanceCriteria")='array'),
  "definitionOfDone" TEXT NOT NULL CHECK(json_valid("definitionOfDone") AND json_type("definitionOfDone")='array'),
  "archivedAt" INTEGER,
  "archivedFromColumnId" TEXT,
  "deletedAt" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0 CHECK("version" BETWEEN -2147483648 AND 2147483647),
  "position" INTEGER NOT NULL CHECK("position" BETWEEN -2147483648 AND 2147483647),
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "updatedAt" INTEGER NOT NULL,
  "lastActorId" TEXT,
  "attachmentCount" INTEGER NOT NULL DEFAULT 0 CHECK("attachmentCount" BETWEEN -2147483648 AND 2147483647),
  FOREIGN KEY ("columnId") REFERENCES "Column" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("epicId") REFERENCES "Epic" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  FOREIGN KEY ("assigneeId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Card_columnId_position_idx" ON "Card" ("columnId", "position");
CREATE INDEX "Card_columnId_id_idx" ON "Card" ("columnId", "id");
CREATE INDEX "Card_columnId_deletedAt_idx" ON "Card" ("columnId", "deletedAt");
CREATE INDEX "Card_id_deletedAt_idx" ON "Card" ("id", "deletedAt");
CREATE INDEX "Card_createdAt_idx" ON "Card" ("createdAt");
CREATE INDEX "Card_priority_updatedAt_idx" ON "Card" ("priority", "updatedAt");
CREATE INDEX "Card_attachmentCount_updatedAt_idx" ON "Card" ("attachmentCount", "updatedAt");
CREATE INDEX "Card_epicId_idx" ON "Card" ("epicId");
CREATE INDEX "Card_assigneeId_idx" ON "Card" ("assigneeId");
CREATE INDEX "Card_claimedByTokenId_idx" ON "Card" ("claimedByTokenId");
CREATE INDEX "Card_claimedBySessionId_idx" ON "Card" ("claimedBySessionId");
CREATE INDEX "Card_leaseUntil_idx" ON "Card" ("leaseUntil");
CREATE INDEX "Card_dueDate_idx" ON "Card" ("dueDate");
CREATE INDEX "Card_deletedAt_idx" ON "Card" ("deletedAt");

CREATE TABLE "CardLink" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "boardId" TEXT NOT NULL,
  "fromCardId" TEXT NOT NULL,
  "toCardId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0 CHECK("position" BETWEEN -2147483648 AND 2147483647),
  "deletedAt" INTEGER,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  FOREIGN KEY ("boardId") REFERENCES "Board" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("fromCardId") REFERENCES "Card" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("toCardId") REFERENCES "Card" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "CardLink_boardId_idx" ON "CardLink" ("boardId");
CREATE INDEX "CardLink_fromCardId_position_idx" ON "CardLink" ("fromCardId", "position");
CREATE INDEX "CardLink_toCardId_idx" ON "CardLink" ("toCardId");
CREATE INDEX "CardLink_createdAt_idx" ON "CardLink" ("createdAt");
CREATE INDEX "CardLink_type_createdAt_idx" ON "CardLink" ("type", "createdAt");
CREATE INDEX "CardLink_boardId_type_createdAt_idx" ON "CardLink" ("boardId", "type", "createdAt");
CREATE INDEX "CardLink_deletedAt_idx" ON "CardLink" ("deletedAt");

CREATE TABLE "Epic" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "boardId" TEXT NOT NULL,
  "title" TEXT NOT NULL CHECK(length("title") <= 200),
  "description" TEXT,
  "color" TEXT NOT NULL DEFAULT 'rose',
  "status" TEXT NOT NULL DEFAULT 'active',
  "ownerId" TEXT,
  "startDate" INTEGER,
  "dueDate" INTEGER,
  "position" INTEGER NOT NULL DEFAULT 0 CHECK("position" BETWEEN -2147483648 AND 2147483647),
  "issueNumber" INTEGER NOT NULL CHECK("issueNumber" BETWEEN 1 AND 9007199254740991),
  "completedAt" INTEGER,
  "deletedAt" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0 CHECK("version" BETWEEN -2147483648 AND 2147483647),
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "updatedAt" INTEGER NOT NULL,
  UNIQUE ("boardId", "issueNumber"),
  FOREIGN KEY ("boardId") REFERENCES "Board" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Epic_boardId_deletedAt_status_position_idx" ON "Epic" ("boardId", "deletedAt", "status", "position");
CREATE INDEX "Epic_boardId_status_idx" ON "Epic" ("boardId", "status");
CREATE INDEX "Epic_ownerId_idx" ON "Epic" ("ownerId");
CREATE INDEX "Epic_dueDate_idx" ON "Epic" ("dueDate");

CREATE TABLE "Label" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "boardId" TEXT NOT NULL,
  "name" TEXT NOT NULL CHECK(length("name") <= 50),
  "color" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0 CHECK("position" BETWEEN -2147483648 AND 2147483647),
  "deletedAt" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0 CHECK("version" BETWEEN -2147483648 AND 2147483647),
  FOREIGN KEY ("boardId") REFERENCES "Board" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Label_boardId_position_idx" ON "Label" ("boardId", "position");
CREATE INDEX "Label_deletedAt_idx" ON "Label" ("deletedAt");

CREATE TABLE "CardLabel" (
  "cardId" TEXT NOT NULL,
  "labelId" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0 CHECK("position" BETWEEN -2147483648 AND 2147483647),
  PRIMARY KEY ("cardId", "labelId"),
  FOREIGN KEY ("cardId") REFERENCES "Card" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("labelId") REFERENCES "Label" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "CardLabel_labelId_idx" ON "CardLabel" ("labelId");
CREATE INDEX "CardLabel_labelId_cardId_idx" ON "CardLabel" ("labelId", "cardId");

CREATE TABLE "Checklist" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "cardId" TEXT NOT NULL,
  "title" TEXT NOT NULL CHECK(length("title") <= 100),
  "position" INTEGER NOT NULL CHECK("position" BETWEEN -2147483648 AND 2147483647),
  "deletedAt" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0 CHECK("version" BETWEEN -2147483648 AND 2147483647),
  FOREIGN KEY ("cardId") REFERENCES "Card" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Checklist_cardId_position_idx" ON "Checklist" ("cardId", "position");
CREATE INDEX "Checklist_deletedAt_idx" ON "Checklist" ("deletedAt");

CREATE TABLE "ChecklistItem" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "checklistId" TEXT NOT NULL,
  "text" TEXT NOT NULL CHECK(length("text") <= 500),
  "done" INTEGER NOT NULL DEFAULT false CHECK("done" IN (0,1)),
  "position" INTEGER NOT NULL CHECK("position" BETWEEN -2147483648 AND 2147483647),
  "deletedAt" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0 CHECK("version" BETWEEN -2147483648 AND 2147483647),
  FOREIGN KEY ("checklistId") REFERENCES "Checklist" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "ChecklistItem_checklistId_position_idx" ON "ChecklistItem" ("checklistId", "position");
CREATE INDEX "ChecklistItem_deletedAt_idx" ON "ChecklistItem" ("deletedAt");

CREATE TABLE "Activity" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "boardId" TEXT NOT NULL,
  "cardId" TEXT,
  "type" TEXT NOT NULL,
  "commentId" TEXT,
  "actorId" TEXT NOT NULL,
  "actorType" TEXT NOT NULL DEFAULT 'human',
  "apiTokenId" TEXT,
  "agentSessionId" TEXT,
  "runId" TEXT,
  "agentName" TEXT,
  "details" TEXT CHECK("details" IS NULL OR json_valid("details")),
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  FOREIGN KEY ("boardId") REFERENCES "Board" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("cardId") REFERENCES "Card" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  FOREIGN KEY ("actorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Activity_boardId_createdAt_idx" ON "Activity" ("boardId", "createdAt");
CREATE INDEX "Activity_cardId_createdAt_idx" ON "Activity" ("cardId", "createdAt");
CREATE INDEX "Activity_commentId_idx" ON "Activity" ("commentId");
CREATE INDEX "Activity_createdAt_idx" ON "Activity" ("createdAt");
CREATE INDEX "Activity_actorId_createdAt_idx" ON "Activity" ("actorId", "createdAt");
CREATE INDEX "Activity_type_createdAt_idx" ON "Activity" ("type", "createdAt");
CREATE INDEX "Activity_apiTokenId_createdAt_idx" ON "Activity" ("apiTokenId", "createdAt");
CREATE INDEX "Activity_agentSessionId_createdAt_idx" ON "Activity" ("agentSessionId", "createdAt");
CREATE INDEX "Activity_runId_idx" ON "Activity" ("runId");

CREATE TABLE "Comment" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "cardId" TEXT NOT NULL,
  "authorId" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'note',
  "actorType" TEXT NOT NULL DEFAULT 'human',
  "apiTokenId" TEXT,
  "agentSessionId" TEXT,
  "agentName" TEXT,
  "deletedAt" INTEGER,
  "editedAt" INTEGER,
  "lastRevisionNumber" INTEGER NOT NULL DEFAULT 0 CHECK("lastRevisionNumber" BETWEEN -2147483648 AND 2147483647),
  "historyCutoverAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "historyVerifiedEditedAt" INTEGER,
  "historyVerifiedRevisionNumber" INTEGER CHECK("historyVerifiedRevisionNumber" BETWEEN -2147483648 AND 2147483647),
  "historyIncompleteReason" TEXT CHECK("historyIncompleteReason" IN ('legacy_cutover', 'revision_limit', 'gdpr_erase', 'writer_gap')),
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "updatedAt" INTEGER NOT NULL,
  FOREIGN KEY ("cardId") REFERENCES "Card" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Comment_cardId_createdAt_idx" ON "Comment" ("cardId", "createdAt");
CREATE INDEX "Comment_authorId_createdAt_idx" ON "Comment" ("authorId", "createdAt");
CREATE INDEX "Comment_kind_createdAt_idx" ON "Comment" ("kind", "createdAt");
CREATE INDEX "Comment_createdAt_idx" ON "Comment" ("createdAt");
CREATE INDEX "Comment_deletedAt_idx" ON "Comment" ("deletedAt");
CREATE INDEX "Comment_apiTokenId_createdAt_idx" ON "Comment" ("apiTokenId", "createdAt");
CREATE INDEX "Comment_agentSessionId_createdAt_idx" ON "Comment" ("agentSessionId", "createdAt");

CREATE TABLE "CommentRevision" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "commentId" TEXT NOT NULL,
  "revisionNumber" INTEGER NOT NULL CHECK("revisionNumber" BETWEEN -2147483648 AND 2147483647),
  "beforeText" TEXT NOT NULL,
  "afterText" TEXT NOT NULL,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "editorId" TEXT,
  "actorType" TEXT NOT NULL DEFAULT 'human',
  "apiTokenId" TEXT,
  "agentSessionId" TEXT,
  "agentName" TEXT,
  "cause" TEXT NOT NULL CHECK("cause" IN ('author_edit', 'attachment_deleted', 'system')),
  UNIQUE ("commentId", "revisionNumber"),
  FOREIGN KEY ("commentId") REFERENCES "Comment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("editorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "CommentRevision_editorId_idx" ON "CommentRevision" ("editorId");

CREATE TABLE "Attachment" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "cardId" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "fileName" TEXT NOT NULL,
  "storedName" TEXT NOT NULL UNIQUE,
  "mimeType" TEXT NOT NULL,
  "mimeFamily" TEXT NOT NULL DEFAULT 'other',
  "sizeBytes" INTEGER NOT NULL CHECK("sizeBytes" BETWEEN -2147483648 AND 2147483647),
  "uploadedById" TEXT NOT NULL,
  "uploadedByTokenId" TEXT,
  "uploadedBySessionId" TEXT,
  "isInline" INTEGER NOT NULL DEFAULT false CHECK("isInline" IN (0,1)),
  "descriptionEmbed" INTEGER NOT NULL DEFAULT false CHECK("descriptionEmbed" IN (0,1)),
  "descriptionDetached" INTEGER NOT NULL DEFAULT false CHECK("descriptionDetached" IN (0,1)),
  "thumbnailName" TEXT,
  "deletedAt" INTEGER,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  FOREIGN KEY ("cardId") REFERENCES "Card" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("uploadedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
) STRICT;
CREATE INDEX "Attachment_cardId_createdAt_idx" ON "Attachment" ("cardId", "createdAt");
CREATE INDEX "Attachment_boardId_createdAt_idx" ON "Attachment" ("boardId", "createdAt");
CREATE INDEX "Attachment_createdAt_idx" ON "Attachment" ("createdAt");
CREATE INDEX "Attachment_uploadedById_createdAt_idx" ON "Attachment" ("uploadedById", "createdAt");
CREATE INDEX "Attachment_mimeFamily_createdAt_idx" ON "Attachment" ("mimeFamily", "createdAt");
CREATE INDEX "Attachment_deletedAt_idx" ON "Attachment" ("deletedAt");
CREATE INDEX "Attachment_uploadedByTokenId_idx" ON "Attachment" ("uploadedByTokenId");
CREATE INDEX "Attachment_uploadedBySessionId_idx" ON "Attachment" ("uploadedBySessionId");

CREATE TABLE "DataExport" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "userEmail" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "filename" TEXT NOT NULL,
  "storedName" TEXT,
  "sizeBytes" INTEGER CHECK("sizeBytes" BETWEEN -2147483648 AND 2147483647),
  "error" TEXT,
  "createdBy" TEXT NOT NULL,
  "requestedByUserId" TEXT CHECK("requestedByUserId" IS NULL OR "requestedByUserId"="userId"),
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  "expiresAt" INTEGER NOT NULL
) STRICT;
CREATE INDEX "DataExport_userId_idx" ON "DataExport" ("userId");
CREATE INDEX "DataExport_expiresAt_idx" ON "DataExport" ("expiresAt");

CREATE TABLE "ReminderSent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "cardId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "dueDate" INTEGER NOT NULL,
  "sentAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),
  UNIQUE ("cardId", "userId", "dueDate")
) STRICT;
CREATE INDEX "ReminderSent_sentAt_idx" ON "ReminderSent" ("sentAt");
CREATE INDEX "ReminderSent_dueDate_idx" ON "ReminderSent" ("dueDate");

CREATE TABLE "AttentionNotification" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "boardId" TEXT,
  "type" TEXT NOT NULL,
  "commentId" TEXT,
  "cardId" TEXT,
  "dedupKey" TEXT NOT NULL UNIQUE CHECK(length("dedupKey") <= 300),
  "title" TEXT NOT NULL CHECK(length("title") <= 300),
  "body" TEXT,
  "data" TEXT CHECK("data" IS NULL OR json_valid("data")),
  "readAt" INTEGER,
  "createdAt" INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
) STRICT;
CREATE INDEX "AttentionNotification_userId_createdAt_idx" ON "AttentionNotification" ("userId", "createdAt");
CREATE INDEX "AttentionNotification_userId_readAt_idx" ON "AttentionNotification" ("userId", "readAt");
CREATE INDEX "AttentionNotification_userId_type_createdAt_idx" ON "AttentionNotification" ("userId", "type", "createdAt");
CREATE INDEX "AttentionNotification_boardId_createdAt_idx" ON "AttentionNotification" ("boardId", "createdAt");
CREATE INDEX "AttentionNotification_commentId_idx" ON "AttentionNotification" ("commentId");
CREATE INDEX "AttentionNotification_cardId_idx" ON "AttentionNotification" ("cardId");
CREATE INDEX "AttentionNotification_createdAt_idx" ON "AttentionNotification" ("createdAt");

CREATE TRIGGER "Command_touches_INS" BEFORE INSERT ON "Command"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."touches") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT,'Expected string array'); END;

CREATE TRIGGER "Command_touches_UPD" BEFORE UPDATE OF "touches" ON "Command"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."touches") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT,'Expected string array'); END;

CREATE TRIGGER "Card_acceptanceCriteria_INS" BEFORE INSERT ON "Card"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."acceptanceCriteria") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT,'Expected string array'); END;

CREATE TRIGGER "Card_acceptanceCriteria_UPD" BEFORE UPDATE OF "acceptanceCriteria" ON "Card"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."acceptanceCriteria") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT,'Expected string array'); END;

CREATE TRIGGER "Card_definitionOfDone_INS" BEFORE INSERT ON "Card"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."definitionOfDone") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT,'Expected string array'); END;

CREATE TRIGGER "Card_definitionOfDone_UPD" BEFORE UPDATE OF "definitionOfDone" ON "Card"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."definitionOfDone") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT,'Expected string array'); END;

CREATE TABLE "DesktopProfile" (
  id INTEGER PRIMARY KEY CHECK(id=1), ownerId TEXT NOT NULL REFERENCES "User"(id) ON DELETE RESTRICT,
  commandSeq INTEGER NOT NULL DEFAULT 0 CHECK(commandSeq BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE UNIQUE INDEX User_singleton ON "User" ((1));
CREATE UNIQUE INDEX Command_seq ON "Command"(seq);
CREATE TRIGGER command_register BEFORE INSERT ON "Command"
BEGIN INSERT INTO CommandKey(id,boardId,createdAt) VALUES(NEW.id,NEW.boardId,NEW.createdAt); END;
CREATE TRIGGER command_remove AFTER DELETE ON "Command"
BEGIN
  DELETE FROM CommandDetail WHERE commandId=OLD.id AND createdAt=OLD.createdAt;
  DELETE FROM CommandPreimage WHERE commandId=OLD.id AND createdAt=OLD.createdAt;
  DELETE FROM CommandKey WHERE id=OLD.id;
END;
CREATE TRIGGER description_insert AFTER INSERT ON Card WHEN NEW.descriptionLength<>length(coalesce(NEW.description,''))
BEGIN UPDATE Card SET descriptionLength=length(coalesce(NEW.description,'')) WHERE id=NEW.id; END;
CREATE TRIGGER description_update AFTER UPDATE OF description ON Card
BEGIN UPDATE Card SET descriptionLength=length(coalesce(NEW.description,'')) WHERE id=NEW.id; END;

-- Keep command identity stable across replay, retention and deletion.
CREATE TRIGGER command_identity_guard BEFORE UPDATE OF id,boardId,seq,createdAt,actorId,actorType,apiTokenId ON "Command"
WHEN NEW.id IS NOT OLD.id OR NEW.boardId IS NOT OLD.boardId
 OR NEW.seq IS NOT OLD.seq OR NEW.createdAt IS NOT OLD.createdAt
 OR NEW.actorId IS NOT OLD.actorId OR NEW.actorType IS NOT OLD.actorType
 OR NEW.apiTokenId IS NOT OLD.apiTokenId
BEGIN SELECT RAISE(ABORT,'Immutable command identity'); END;

CREATE INDEX archivePage ON Card(archivedAt DESC,id DESC,columnId)
 WHERE archivedAt IS NOT NULL AND deletedAt IS NULL;

-- Only card touches are queried by the per-card feed.
CREATE TABLE CommandCardTouch (
  boardId TEXT NOT NULL,
  touch TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  seq INTEGER NOT NULL REFERENCES "Command"(seq) ON DELETE CASCADE,
  PRIMARY KEY(boardId,touch,createdAt,seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX CommandCardTouch_seq ON CommandCardTouch(seq);
CREATE TRIGGER touch_insert AFTER INSERT ON "Command"
BEGIN
  INSERT INTO CommandCardTouch(boardId,touch,createdAt,seq)
  SELECT DISTINCT NEW.boardId,value,NEW.createdAt,NEW.seq
  FROM json_each(NEW.touches) WHERE value GLOB 'card:*';
END;
CREATE TRIGGER touch_update AFTER UPDATE OF touches ON "Command"
WHEN NEW.touches IS NOT OLD.touches
BEGIN
  DELETE FROM CommandCardTouch WHERE seq=OLD.seq;
  INSERT INTO CommandCardTouch(boardId,touch,createdAt,seq)
  SELECT DISTINCT NEW.boardId,value,NEW.createdAt,NEW.seq
  FROM json_each(NEW.touches) WHERE value GLOB 'card:*';
END;

-- The pool can hand a former writer connection back to a later Writer.
-- There is never a durable outbox, nor a trigger on any reader connection.
CREATE TEMP TABLE IF NOT EXISTS writerHints(
    ordinal INTEGER PRIMARY KEY,
    target TEXT NOT NULL,
    seq INTEGER,
    activity TEXT,
    notification TEXT,
    run TEXT,
    approval TEXT,
    frame TEXT,
    attachmentCard TEXT,
    coveredCard TEXT,
    UNIQUE(target,attachmentCard)
);
CREATE TEMP TABLE IF NOT EXISTS writerSignals(accessChanged INTEGER,marked INTEGER);
DELETE FROM temp.writerHints;
DELETE FROM temp.writerSignals;
INSERT INTO temp.writerSignals VALUES(0,0);

-- Keep a sentinel above 512. Dropping later hints must not skip the owning
-- statement, its other triggers, or the independent access-change signal.
CREATE TEMP TRIGGER IF NOT EXISTS writerLimit AFTER INSERT ON temp.writerHints
WHEN NEW.ordinal>513 BEGIN
    DELETE FROM writerHints WHERE ordinal=NEW.ordinal;
END;

CREATE TEMP TRIGGER IF NOT EXISTS writerCommand AFTER INSERT ON main.Command BEGIN
    INSERT INTO writerHints(target,seq) VALUES(NEW.boardId,NEW.seq);
    -- Reference reconciliation precedes the command insert. Keep attribution
    -- on its own card, not on other cards whose files were affected.
    INSERT INTO writerHints(target,attachmentCard,frame)
    SELECT NEW.boardId,NEW.payload->>'cardId',json_object('type','activity','kind','attachment_updated',
        'id',NEW.id,'boardId',NEW.boardId,'cardId',NEW.payload->>'cardId',
        'actorId',NEW.actorId,'at',NEW.createdAt)
    WHERE NEW.type='UPDATE_CARD' AND json_type(NEW.payload,'$.description') IS NOT NULL
        AND json_type(NEW.payload,'$.cardId')='text'
    ON CONFLICT(target,attachmentCard) DO UPDATE SET frame=excluded.frame;
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerActivity AFTER INSERT ON main.Activity BEGIN
    INSERT INTO writerHints(target,activity,coveredCard) VALUES(NEW.boardId,NEW.id,
        CASE WHEN NEW.type IN ('attachment_added','attachment_deleted','attachment_restored','attachment_updated')
            THEN NEW.cardId END);
END;
-- Drafts count against the card's quota even before the first reference.
-- Multiple files and inline retirement only need one refresh per owner card.
CREATE TEMP TRIGGER IF NOT EXISTS writerDraft AFTER INSERT ON main.Attachment
WHEN NEW.deletedAt IS NULL AND NEW.descriptionDetached=1 AND (NEW.isInline OR NEW.descriptionEmbed) BEGIN
    INSERT INTO writerHints(target,attachmentCard) VALUES(NEW.boardId,NEW.cardId)
    ON CONFLICT(target,attachmentCard) DO NOTHING;
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerReferences
AFTER UPDATE OF descriptionDetached,deletedAt ON main.Attachment
WHEN (NEW.deletedAt IS NULL AND NEW.descriptionDetached<>OLD.descriptionDetached)
  OR (NEW.isInline AND OLD.deletedAt IS NULL AND NEW.deletedAt IS NOT NULL) BEGIN
    INSERT INTO writerHints(target,attachmentCard) VALUES(NEW.boardId,NEW.cardId)
    ON CONFLICT(target,attachmentCard) DO NOTHING;
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerNotification AFTER INSERT ON main.AttentionNotification BEGIN
    INSERT INTO writerHints(target,notification) VALUES(NEW.userId,NEW.id);
END;
-- A repeated read is silent. Read-all, even across thousands of rows,
-- needs only the one frame derived from its request and response.
CREATE TEMP TRIGGER IF NOT EXISTS writerMarked AFTER UPDATE OF readAt ON main.AttentionNotification
WHEN OLD.readAt IS NULL AND NEW.readAt IS NOT NULL BEGIN
    UPDATE writerSignals SET marked=1 WHERE marked=0;
END;

CREATE TEMP TRIGGER IF NOT EXISTS writerRun AFTER INSERT ON main.AgentRun BEGIN
    INSERT INTO writerHints(target,run) VALUES(NEW.boardId,NEW.id);
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerApproval AFTER INSERT ON main.ApprovalRequest BEGIN
    INSERT INTO writerHints(target,approval) VALUES(NEW.boardId,NEW.id);
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerDecision AFTER UPDATE OF status ON main.ApprovalRequest
WHEN OLD.status<>NEW.status AND NOT EXISTS(
    SELECT 1 FROM writerHints WHERE target=NEW.boardId AND approval=NEW.id
) BEGIN
    INSERT INTO writerHints(target,approval) VALUES(NEW.boardId,NEW.id);
END;

CREATE TEMP TRIGGER IF NOT EXISTS writerSession AFTER INSERT ON main.AgentSession
WHEN NEW.endedAt IS NULL BEGIN
    INSERT INTO writerHints(target,frame)
    VALUES(NEW.boardId,json_object('type','agent','op','started','sessionId',NEW.id,'at',NEW.startedAt));
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerSessionChanged
AFTER UPDATE OF status,endedAt,pausedAt,apiTokenId,userId,boardId ON main.AgentSession
WHEN OLD.status<>NEW.status OR OLD.endedAt IS NOT NEW.endedAt OR OLD.pausedAt IS NOT NEW.pausedAt
  OR OLD.apiTokenId<>NEW.apiTokenId OR OLD.userId<>NEW.userId OR OLD.boardId<>NEW.boardId BEGIN
    UPDATE writerSignals SET accessChanged=1;
    INSERT INTO writerHints(target,frame)
    SELECT NEW.boardId,json_object('type','agent','op','ended','sessionId',NEW.id,
        'at',coalesce(NEW.endedAt,CAST(unixepoch('subsec')*1000 AS INTEGER)))
    WHERE OLD.endedAt IS NULL AND OLD.status NOT IN ('completed','failed','cancelled')
        AND (NEW.endedAt IS NOT NULL OR NEW.status IN ('completed','failed','cancelled'));
    INSERT INTO writerHints(target,frame)
    SELECT NEW.boardId,json_object('type','agent','scope','session','sessionId',NEW.id,
        'op',iif(NEW.pausedAt IS NULL,'resumed','paused'),
        'at',coalesce(NEW.pausedAt,CAST(unixepoch('subsec')*1000 AS INTEGER)))
    WHERE NEW.endedAt IS NULL AND NEW.status NOT IN ('completed','failed','cancelled')
        AND (OLD.pausedAt IS NULL)<>(NEW.pausedAt IS NULL);
END;
-- Ordinary commands touch lastHeartbeatAt. Only the throttled publication
-- marker is an instruction to send a heartbeat to subscribers.
CREATE TEMP TRIGGER IF NOT EXISTS writerHeartbeat
AFTER UPDATE OF lastHeartbeatPublishedAt ON main.AgentSession
WHEN NEW.lastHeartbeatPublishedAt IS NOT NULL AND NEW.endedAt IS NULL
  AND OLD.lastHeartbeatPublishedAt IS NOT NEW.lastHeartbeatPublishedAt BEGIN
    INSERT INTO writerHints(target,frame) VALUES(NEW.boardId,json_object(
        'type','agent','op','heartbeat','sessionId',NEW.id,'scope','session',
        'at',NEW.lastHeartbeatPublishedAt));
END;

CREATE TEMP TRIGGER IF NOT EXISTS writerBoard
AFTER UPDATE OF agentsPausedAt,deletedAt,archivedAt,agentPolicy ON main.Board
WHEN OLD.agentsPausedAt IS NOT NEW.agentsPausedAt OR OLD.deletedAt IS NOT NEW.deletedAt
  OR OLD.archivedAt IS NOT NEW.archivedAt OR OLD.agentPolicy IS NOT NEW.agentPolicy BEGIN
    UPDATE writerSignals SET accessChanged=1;
    INSERT INTO writerHints(target,frame)
    SELECT NEW.id,json_object('type','agent','scope','board',
        'op',iif(NEW.agentsPausedAt IS NULL,'resumed','paused'),
        'at',coalesce(NEW.agentsPausedAt,CAST(unixepoch('subsec')*1000 AS INTEGER)))
    WHERE (OLD.agentsPausedAt IS NULL)<>(NEW.agentsPausedAt IS NULL);
END;

CREATE TEMP TRIGGER IF NOT EXISTS writerToken
AFTER UPDATE OF revokedAt,expiresAt,individualPausedAt,stopAllPausedAt,boardId,
    userId,scopePreset,readOnly,trustedCi,tokenHash ON main.ApiToken BEGIN
    UPDATE writerSignals SET accessChanged=1;
    -- A global token may hold sessions on more than one board. Do not send
    -- its ID or reason, or announce its state on unrelated boards.
    INSERT INTO writerHints(target,frame)
    SELECT affected.boardId,json_object('type','agent','scope','token',
        'op',CASE WHEN NEW.revokedAt IS NOT NULL THEN 'ended'
            WHEN NEW.individualPausedAt IS NOT NULL OR NEW.stopAllPausedAt IS NOT NULL
            THEN 'paused' ELSE 'resumed' END,
        'at',coalesce(NEW.revokedAt,NEW.individualPausedAt,NEW.stopAllPausedAt,
            CAST(unixepoch('subsec')*1000 AS INTEGER)))
    FROM (
        SELECT NEW.boardId AS boardId WHERE NEW.boardId IS NOT NULL
        UNION ALL
        SELECT DISTINCT s.boardId FROM AgentSession s
        WHERE NEW.boardId IS NULL AND s.apiTokenId=NEW.id AND s.userId=NEW.userId
            AND (s.endedAt IS NULL OR s.endedAt>=NEW.revokedAt-60000)
    ) affected
    WHERE OLD.revokedAt IS NULL AND (NEW.revokedAt IS NOT NULL OR
        (OLD.individualPausedAt IS NULL AND OLD.stopAllPausedAt IS NULL)<>
        (NEW.individualPausedAt IS NULL AND NEW.stopAllPausedAt IS NULL))
    LIMIT 513;
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerAccount AFTER UPDATE OF disabledAt ON main.User
WHEN OLD.disabledAt IS NOT NEW.disabledAt BEGIN
    UPDATE writerSignals SET accessChanged=1;
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerBoardDeleted AFTER DELETE ON main.Board BEGIN
    UPDATE writerSignals SET accessChanged=1;
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerTokenDeleted AFTER DELETE ON main.ApiToken BEGIN
    UPDATE writerSignals SET accessChanged=1;
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerSessionDeleted AFTER DELETE ON main.AgentSession BEGIN
    UPDATE writerSignals SET accessChanged=1;
END;
CREATE TEMP TRIGGER IF NOT EXISTS writerAccountDeleted AFTER DELETE ON main.User BEGIN
    UPDATE writerSignals SET accessChanged=1;
END;

-- Project filter and ordering keys only. Never fetch plans, preimages, full
-- summaries or command bodies just to count, search or advance a cursor.
WITH boards AS (
    SELECT id,title,agentsPausedAt FROM Board WHERE archivedAt IS NULL AND deletedAt IS NULL
      AND (?2 IS NULL OR id=?2)
),
candidates AS (
    SELECT a.id,a.boardId AS board,b.title AS board_title,a.requestedByTokenId AS token,
        a.agentSessionId AS agent,a.kind,a.createdAt AS created,
        iif(a.status='pending' AND a.expiresAt<=?3,'expired',a.status) AS status,
        iif(a.status='pending' AND a.expiresAt>?3,a.expiresAt,a.decidedAt) AS ordered,
        0 AS live,0 AS paused,0 AS stale,
        CASE WHEN ?6 THEN concat_ws(char(0),a.summary,a.actionType,a.kind,a.planHash,a.id,
            a.requestedByTokenId,a.agentSessionId,k.title,u.displayName,u.email) END AS search
    FROM ApprovalRequest a JOIN boards b ON b.id=a.boardId
    LEFT JOIN Card k ON ?6 AND k.id=a.cardId AND k.deletedAt IS NULL
        AND EXISTS(SELECT 1 FROM [Column] c WHERE c.id=k.columnId AND c.boardId=b.id)
    LEFT JOIN User u ON ?6 AND u.id=a.requestedBy AND u.id=?5 AND u.disabledAt IS NULL
    WHERE ?1='approvals'
    UNION ALL
    SELECT s.id,s.boardId,b.title,s.apiTokenId,s.id,NULL,s.startedAt,s.status,s.startedAt,
        s.endedAt IS NULL AND s.status IN ('active','idle','waiting_approval'),
        s.pausedAt IS NOT NULL OR b.agentsPausedAt IS NOT NULL,s.lastHeartbeatAt<=?4,
        CASE WHEN ?6 THEN concat_ws(char(0),s.name,s.clientName,s.model,s.id,s.apiTokenId,s.currentRunId,
            s.currentCardId,s.status,k.title,u.displayName,u.email) END
    FROM AgentSession s JOIN boards b ON b.id=s.boardId
    LEFT JOIN Card k ON ?6 AND k.id=s.currentCardId AND k.deletedAt IS NULL
        AND EXISTS(SELECT 1 FROM [Column] c WHERE c.id=k.columnId AND c.boardId=b.id)
    LEFT JOIN User u ON ?6 AND u.id=s.userId AND u.id=?5 AND u.disabledAt IS NULL
    WHERE ?1='sessions'
    UNION ALL
    SELECT r.id,r.boardId,b.title,r.apiTokenId,r.agentSessionId,r.kind,r.createdAt,r.status,r.createdAt,
        0,0,0,
        CASE WHEN ?6 THEN concat_ws(char(0),r.id,r.kind,r.status,r.clientRunId,r.planHash,r.approvalId,
            r.apiTokenId,r.agentSessionId,r.actorId,u.displayName,u.email) END
    FROM AgentRun r JOIN boards b ON b.id=r.boardId
    LEFT JOIN User u ON ?6 AND u.id=r.actorId AND u.id=?5 AND u.disabledAt IS NULL
    WHERE ?1='runs'
)
SELECT x.id,x.board,x.board_title,x.token,t.name AS token_name,x.agent,
    s.id AS visible_session,coalesce(s.name,s.clientName) AS session_name,
    x.kind,x.created,x.status,x.ordered,x.live,x.live AND x.stale AS stale,
    x.live AND (x.paused OR t.individualPausedAt IS NOT NULL OR t.stopAllPausedAt IS NOT NULL) AS paused,
    CASE WHEN ?6 THEN concat_ws(char(0),x.search,x.board_title,t.name,s.name,s.clientName) END AS search
FROM candidates x
LEFT JOIN ApiToken t ON t.id=x.token AND t.userId=?5
LEFT JOIN AgentSession s ON s.id=x.agent AND s.boardId=x.board AND s.userId=?5

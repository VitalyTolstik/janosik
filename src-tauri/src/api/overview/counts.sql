WITH boards AS (
    SELECT id,agentsPausedAt FROM Board WHERE deletedAt IS NULL AND archivedAt IS NULL
        AND (?1 IS NULL OR id=?1)
),
approvals AS (
    SELECT count(*) AS total,count(*) FILTER(WHERE a.status='pending' AND a.expiresAt>?2) AS pending
    FROM ApprovalRequest a JOIN boards b ON b.id=a.boardId
),
sessions AS (
    SELECT s.status,s.lastHeartbeatAt,
        s.endedAt IS NULL AND s.status IN ('active','idle','waiting_approval') AS live,
        s.pausedAt IS NOT NULL OR b.agentsPausedAt IS NOT NULL OR t.individualPausedAt IS NOT NULL
            OR t.stopAllPausedAt IS NOT NULL AS paused
    FROM AgentSession s JOIN boards b ON b.id=s.boardId
    LEFT JOIN ApiToken t ON t.id=s.apiTokenId AND t.userId=s.userId
)
SELECT json_object(
    'approvals',json_object('total',total,'pending',pending,'decided',total-pending),
    'sessions',json((SELECT json_object(
        'total',count(*),'live',count(*) FILTER(WHERE live),
        'active',count(*) FILTER(WHERE status='active'),
        'idle',count(*) FILTER(WHERE status='idle'),
        'waiting',count(*) FILTER(WHERE status='waiting_approval'),
        'stale',count(*) FILTER(WHERE live AND lastHeartbeatAt<=?3),
        'paused',count(*) FILTER(WHERE live AND paused)) FROM sessions)),
    'runs',json((SELECT json_object('total',count(*),
        'applied',count(*) FILTER(WHERE r.status='applied'),
        'reverted',count(*) FILTER(WHERE r.status='reverted'))
        FROM AgentRun r JOIN boards b ON b.id=r.boardId))
) FROM approvals

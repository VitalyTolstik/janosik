-- Only the selected ids (at most 100) reach JSON projections and detail joins.
WITH ids AS (SELECT value AS id,key AS n FROM json_each(?1)),
boards AS (SELECT id,title,agentsPausedAt FROM Board WHERE archivedAt IS NULL AND deletedAt IS NULL),
session_page AS (
    SELECT ids.n,s.*,b.title AS boardTitle,t.name AS tokenName,k.title AS cardTitle,k.issueKey,
        s.endedAt IS NULL AND s.status IN ('active','idle','waiting_approval') AS live,
        CASE WHEN s.endedAt IS NOT NULL OR s.status NOT IN ('active','idle','waiting_approval') THEN NULL
             WHEN t.individualPausedAt IS NOT NULL OR t.stopAllPausedAt IS NOT NULL THEN 'token'
             WHEN b.agentsPausedAt IS NOT NULL THEN 'board'
             WHEN s.pausedAt IS NOT NULL THEN 'session' END AS pauseScope
    FROM ids JOIN AgentSession s ON s.id=ids.id JOIN boards b ON b.id=s.boardId
    LEFT JOIN ApiToken t ON t.id=s.apiTokenId AND t.userId=?5
    LEFT JOIN Card k ON k.id=s.currentCardId AND k.deletedAt IS NULL
        AND EXISTS(SELECT 1 FROM [Column] c WHERE c.id=k.columnId AND c.boardId=b.id)
    WHERE ?2='sessions'
),
items AS (
    SELECT n,json_object(
        'id',id,'userId',userId,'apiTokenId',apiTokenId,'tokenName',tokenName,
        'boardId',boardId,'boardTitle',boardTitle,'boardRole','ADMIN',
        'name',name,'clientName',clientName,'model',model,'status',status,
        'currentCardId',currentCardId,'currentRunId',currentRunId,
        'cardIssueKey',issueKey,'cardTitle',cardTitle,'summary',summary,
        'startedAt',startedAt,'lastHeartbeatAt',lastHeartbeatAt,'endedAt',endedAt,'endReason',endReason,
        'paused',json(iif(pauseScope IS NULL,'false','true')),'pauseScope',pauseScope,
        'pausedAt',iif(live,pausedAt,NULL),'pausedBy',iif(live,pausedBy,NULL),
        'pausedReason',iif(live,pausedReason,NULL),
        'stale',json(iif(live AND lastHeartbeatAt<=?4,'true','false'))
    ) AS item FROM session_page
    UNION ALL
    SELECT ids.n,json_object(
        'id',a.id,'boardId',a.boardId,'boardTitle',b.title,'boardRole','ADMIN',
        'cardId',a.cardId,'cardIssueKey',k.issueKey,'cardTitle',k.title,
        'requestedBy',a.requestedBy,'requestedByTokenId',a.requestedByTokenId,
        'requestedByName',u.displayName,'requestedByEmail',u.email,'tokenName',t.name,
        'agentSessionId',a.agentSessionId,'sessionName',coalesce(s.name,s.clientName),
        'kind',a.kind,'actionType',a.actionType,'summary',a.summary,'risk',a.risk,'planHash',a.planHash,
        'storedStatus',a.status,'status',iif(a.status='pending' AND a.expiresAt<=?3,'expired',a.status),
        'expiresAt',a.expiresAt,'decidedBy',a.decidedBy,'decidedByName',d.displayName,'decidedAt',a.decidedAt,
        'decisionComment',a.decisionComment,'runId',a.runId,'consumedAt',a.consumedAt,'createdAt',a.createdAt,
        'commandCount',coalesce(json_array_length(a.plan,'$.commands'),0),
        'operationCount',coalesce(json_array_length(a.plan,'$.operations'),0),
        'impact',CASE WHEN a.actionType='DELETE_CARD' AND a.cardId IS NOT NULL THEN json_object(
            'comments',(SELECT count(*) FROM Comment WHERE cardId=k.id AND deletedAt IS NULL),
            'attachments',(SELECT count(*) FROM Attachment WHERE boardId=b.id AND cardId=k.id AND deletedAt IS NULL AND isInline=0)
        ) END
    )
    FROM ids JOIN ApprovalRequest a ON a.id=ids.id JOIN boards b ON b.id=a.boardId
    LEFT JOIN User u ON u.id=a.requestedBy AND u.id=?5 AND u.disabledAt IS NULL
    LEFT JOIN User d ON d.id=a.decidedBy AND d.id=?5 AND d.disabledAt IS NULL
    LEFT JOIN ApiToken t ON t.id=a.requestedByTokenId AND t.userId=?5
    LEFT JOIN AgentSession s ON s.id=a.agentSessionId AND s.userId=?5 AND s.boardId=b.id
    LEFT JOIN Card k ON k.id=a.cardId AND k.deletedAt IS NULL
        AND EXISTS(SELECT 1 FROM [Column] c WHERE c.id=k.columnId AND c.boardId=b.id)
    WHERE ?2='approvals'
    UNION ALL
    SELECT ids.n,json_object(
        'id',r.id,'boardId',r.boardId,'boardTitle',b.title,'boardRole','ADMIN',
        'actorId',r.actorId,'actorName',u.displayName,'apiTokenId',r.apiTokenId,'tokenName',t.name,
        'agentSessionId',r.agentSessionId,'sessionName',coalesce(s.name,s.clientName),'kind',r.kind,'status',r.status,
        'clientRunId',r.clientRunId,'planHash',r.planHash,'approvalId',r.approvalId,
        'commandCount',r.commandCount,'firstSeq',r.firstSeq,'lastSeq',r.lastSeq,'revertsRunId',r.revertsRunId,
        'createdAt',r.createdAt,'appliedAt',r.appliedAt,'revertedAt',r.revertedAt,
        'durationMs',max(0,r.appliedAt-r.createdAt),
        'commandSummary',json_object(
            'actionTypes',json((SELECT json_group_array(type) FROM (
                SELECT type FROM Command WHERE boardId=r.boardId AND runId=r.id GROUP BY type ORDER BY min(seq)
            ))),
            'title',(SELECT payload->>'title' FROM Command WHERE boardId=r.boardId AND runId=r.id
                AND json_type(payload,'$.title')='text' AND trim(payload->>'title')<>'' ORDER BY seq LIMIT 1))
    )
    FROM ids JOIN AgentRun r ON r.id=ids.id JOIN boards b ON b.id=r.boardId
    LEFT JOIN User u ON u.id=r.actorId AND u.id=?5 AND u.disabledAt IS NULL
    LEFT JOIN ApiToken t ON t.id=r.apiTokenId AND t.userId=?5
    LEFT JOIN AgentSession s ON s.id=r.agentSessionId AND s.boardId=b.id AND s.userId=?5
    WHERE ?2='runs'
)
SELECT item FROM items ORDER BY n

WITH page AS (
    SELECT * FROM AgentRun r
    WHERE r.boardId=?1 AND (?2 IS NULL OR r.id=?2)
      AND (?3 IS NULL OR r.status=?3) AND (?4 IS NULL OR r.kind=?4)
      AND (?5 IS NULL OR r.apiTokenId=?5) AND (?6 IS NULL OR r.agentSessionId=?6)
      AND (?7 IS NULL OR r.clientRunId=?7)
      AND (?8 IS NULL OR r.createdAt>=?8) AND (?9 IS NULL OR r.createdAt<=?9)
      AND (?10 IS NULL OR (r.createdAt,r.id)<(?10,?11))
    ORDER BY createdAt DESC,id DESC LIMIT ?12
)
SELECT json_object(
    'id',r.id,'boardId',r.boardId,'actorId',r.actorId,'actorName',coalesce(u.displayName,u.id),
    'apiTokenId',r.apiTokenId,'tokenName',t.name,'agentSessionId',r.agentSessionId,
    'sessionName',coalesce(s.name,s.clientName,s.id),'kind',r.kind,'status',r.status,
    'clientRunId',r.clientRunId,'planHash',r.planHash,'approvalId',r.approvalId,
    'commandCount',r.commandCount,'firstSeq',r.firstSeq,'lastSeq',r.lastSeq,
    'revertsRunId',r.revertsRunId,'createdAt',r.createdAt,'appliedAt',r.appliedAt,
    'revertedAt',r.revertedAt,
    'commandSummary',json_object(
        'actionTypes',json((SELECT json_group_array(type) FROM (
            SELECT type FROM Command WHERE boardId=r.boardId AND runId=r.id
            GROUP BY type ORDER BY min(seq)
        ))),
        'title',(SELECT payload->>'title' FROM Command WHERE boardId=r.boardId AND runId=r.id
            AND json_type(payload,'$.title')='text' AND trim(payload->>'title')<>''
            ORDER BY seq LIMIT 1)
    )
)
FROM page r
LEFT JOIN User u ON u.id=r.actorId
LEFT JOIN ApiToken t ON t.id=r.apiTokenId AND t.userId=r.actorId
LEFT JOIN AgentSession s ON s.id=r.agentSessionId AND s.userId=r.actorId
    AND s.apiTokenId=r.apiTokenId AND s.boardId=r.boardId
ORDER BY r.createdAt DESC,r.id DESC

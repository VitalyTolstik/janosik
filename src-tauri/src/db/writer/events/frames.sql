-- Resolve the final run and activity rows by board and identity, never by
-- timestamp. The only values read out of raw activity details are two IDs.
SELECT h.target,h.seq,h.notification,
    CASE
        WHEN a.id IS NOT NULL THEN json_patch('{}',json_object(
            'type','activity','id',a.id,'boardId',a.boardId,'cardId',a.cardId,
            'actorId',a.actorId,'actorType',a.actorType,'at',a.createdAt,'kind',a.type,
            'apiTokenId',a.apiTokenId,'agentSessionId',a.agentSessionId,
            'runId',a.runId,'agentName',a.agentName,'commentId',a.commentId,
            'detail',coalesce(a.commentId,CASE
                WHEN a.type IN ('attachment_added','attachment_deleted','attachment_updated')
                    AND json_type(a.details,'$.attachmentId')='text'
                THEN a.details->>'attachmentId' END),
            'revisionId',CASE WHEN a.type='comment_updated'
                AND json_type(a.details,'$.revisionId')='text'
                THEN a.details->>'revisionId' END
        ))
        WHEN r.id IS NOT NULL AND r.kind<>'revert' THEN
            json_object('type','run','op','created','runId',r.id,'at',r.createdAt)
        WHEN r.kind='revert' AND EXISTS(
            SELECT 1 FROM AgentRun original WHERE original.id=r.revertsRunId
                AND original.boardId=r.boardId
        ) THEN
            json_object('type','run','op','reverted','runId',r.revertsRunId,
                'revertRunId',r.id,'at',r.appliedAt)
        WHEN p.status IN ('pending','approved','rejected','expired','cancelled','consumed') THEN
            json_patch('{}',json_object('type','approval','approvalId',p.id,
                'status',p.status,'cardId',p.cardId,'at',coalesce(
                    CASE WHEN p.status='expired' THEN p.expiresAt END,
                    p.consumedAt,p.decidedAt,p.createdAt)))
        WHEN h.attachmentCard IS NOT NULL AND h.frame IS NULL THEN
            json_object('type','activity','kind','attachment_updated','id',lower(hex(randomblob(12))),
                'boardId',h.target,'cardId',h.attachmentCard,'at',CAST(unixepoch('subsec')*1000 AS INTEGER))
        ELSE h.frame
    END AS frame
FROM temp.writerHints h
LEFT JOIN Activity a ON a.id=h.activity AND a.boardId=h.target
LEFT JOIN AgentRun r ON r.id=h.run AND r.boardId=h.target
LEFT JOIN ApprovalRequest p ON p.id=h.approval AND p.boardId=h.target
-- Send synthetic refreshes after commands. A normal attachment activity
-- already refreshes that card, regardless of which trigger fired first.
WHERE h.attachmentCard IS NULL OR (
    EXISTS(SELECT 1 FROM Card k JOIN [Column] c ON c.id=k.columnId
        WHERE k.id=h.attachmentCard AND c.boardId=h.target)
    AND NOT EXISTS(SELECT 1 FROM temp.writerHints real
        WHERE real.target=h.target AND real.coveredCard=h.attachmentCard)
)
ORDER BY h.attachmentCard IS NOT NULL,h.ordinal

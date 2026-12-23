SELECT json_patch(json_object(
    'id',n.id,'type',n.type,'category',n.category,'boardId',n.boardId,
    'cardId',n.cardId,
    'cardState',CASE
        WHEN k.id IS NOT NULL THEN 'live'
        WHEN n.cardId IS NOT NULL OR n.type IN ('comment.mention','agent.blocked','agent.needs_human','claim.expired')
            THEN 'deleted'
    END,
    'boardArchived',json(iif(b.archivedAt IS NOT NULL,'true','false')),
    'title',n.title,'body',n.body,
    'data',json(CASE WHEN json_type(n.data)='object' THEN n.data END),
    'readAt',n.readAt,'createdAt',n.createdAt
),json_object('cardIssueKey',nullif(k.issueKey,''),'cardTitle',k.title))
FROM selected n
LEFT JOIN Board b ON b.id=n.boardId
LEFT JOIN Card k ON k.id=n.cardId AND k.deletedAt IS NULL AND EXISTS(
    SELECT 1 FROM [Column] c WHERE c.id=k.columnId AND c.boardId=n.boardId
        AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
)
ORDER BY n.ordinal

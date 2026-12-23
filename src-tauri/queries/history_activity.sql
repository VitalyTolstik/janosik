-- The caller supplies a constant board or card scoped CTE named events.
-- Only the public projection leaves SQLite. Text from a removed comment or
-- another card must not leak via a stored snapshot or an unrelated revision.
SELECT json_object(
    'source','activity', 'id',a.id, 'at',a.createdAt, 'type',a.type,
    'actorId',a.actorId, 'actorName',nullif(u.displayName,''),
    'actorEmail',u.email,
    'actorType',CASE WHEN a.actorType IN ('agent','admin') THEN a.actorType ELSE 'human' END,
    'apiTokenId',nullif(a.apiTokenId,''), 'agentSessionId',nullif(a.agentSessionId,''),
    'runId',nullif(a.runId,''), 'agentName',nullif(a.agentName,''), 'cardId',a.cardId,
    'commentId',m.id,
    'changes',CASE
        WHEN a.type='comment_updated' AND r.id IS NOT NULL THEN
            json_array(json_object('field','comment','from',r.beforeText,'to',r.afterText))
        WHEN m.id IS NOT NULL AND json_type(a.details,'$.text')='text' AND
             (a.type IN ('comment_added','comment_restored') OR
              (a.type='comment_updated' AND a.createdAt<m.historyCutoverAt)) THEN
            json_array(json_object('field','comment','from',NULL,'to',a.details->>'text'))
    END,
    'detail',CASE WHEN a.type IN ('attachment_added','attachment_deleted','attachment_restored')
                 AND json_type(a.details,'$.fileName')='text' THEN a.details->>'fileName' END,
    'details',CASE WHEN a.type IN ('attachment_added','attachment_deleted','attachment_restored')
                  AND json_type(a.details,'$.fileName')='text' THEN
        json_object('fileName',a.details->>'fileName','attachmentId',
                    CASE WHEN json_type(a.details,'$.attachmentId')='text' THEN a.details->>'attachmentId' END)
    END
)
FROM events AS a
JOIN User u ON u.id=a.actorId
LEFT JOIN Card k ON k.id=a.cardId
LEFT JOIN [Column] c ON c.id=k.columnId AND c.boardId=a.boardId
LEFT JOIN Comment m ON a.type IN ('comment_added','comment_deleted','comment_updated','comment_restored')
    AND m.id=coalesce(a.commentId,a.details->>'commentId') AND m.cardId=a.cardId
    AND m.deletedAt IS NULL AND k.deletedAt IS NULL AND c.deletedAt IS NULL
LEFT JOIN CommentRevision r ON a.type='comment_updated'
    AND r.id=a.details->>'revisionId' AND r.commentId=m.id
WHERE a.createdAt>=?3 AND (a.createdAt,a.id)<(?4,?5)
  AND (?6 IS NULL OR a.actorType=?6)
  AND (?7 IS NULL OR a.apiTokenId=?7)
  AND (?8 IS NULL OR a.agentSessionId=?8)
  AND (?9 IS NULL OR a.runId=?9)
  AND (?10 IS NULL OR a.type=?10)
  AND (a.cardId IS NULL OR c.id IS NOT NULL)
  AND (a.type<>'comment_updated' OR m.id IS NOT NULL)
ORDER BY a.createdAt DESC, a.id DESC
LIMIT ?11

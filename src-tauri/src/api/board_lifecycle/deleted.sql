-- Only show children whose parents are live. Column deletion has one
-- restore action for the entire snapshot, not one action per hidden card.
WITH cutoff(at) AS (SELECT CAST(unixepoch('subsec')*1000 AS INTEGER) - ?2)
SELECT 'cards' AS kind,k.id,k.title,k.deletedAt,
       CASE WHEN c.deletedAt IS NULL THEN json_object('columnTitle',c.title) ELSE '{}' END
FROM Card k JOIN [Column] c ON c.id=k.columnId
WHERE c.boardId=?1 AND k.deletedAt >= (SELECT at FROM cutoff)
  AND (c.deletedAt IS NULL OR (k.archivedAt IS NOT NULL AND c.id='orphan:'||c.boardId))
UNION ALL
SELECT 'columns',c.id,c.title,c.deletedAt,'{}'
FROM [Column] c
WHERE c.boardId=?1 AND c.id NOT LIKE 'orphan:%' AND c.deletedAt >= (SELECT at FROM cutoff)
UNION ALL
SELECT 'comments',m.id,m.text,m.deletedAt,
       json_object('cardId',k.id,'cardTitle',k.title,'authorName',coalesce(u.displayName,u.email))
FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
JOIN User u ON u.id=m.authorId
WHERE c.boardId=?1 AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
  AND k.deletedAt IS NULL AND m.deletedAt >= (SELECT at FROM cutoff)
UNION ALL
SELECT 'attachments',a.id,a.fileName,a.deletedAt,
       json_object('cardId',k.id,'cardTitle',k.title,'sizeBytes',a.sizeBytes)
FROM Attachment a JOIN Card k ON k.id=a.cardId JOIN [Column] c ON c.id=k.columnId
WHERE c.boardId=?1 AND a.boardId=?1 AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
  AND k.deletedAt IS NULL
  AND a.isInline=0 AND a.descriptionEmbed=0 AND a.descriptionDetached=0
  AND a.deletedAt >= (SELECT at FROM cutoff)
ORDER BY 4 DESC,1,2 LIMIT ?3

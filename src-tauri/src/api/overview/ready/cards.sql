-- One indexed walk over the selected work columns, irrespective of board count.
WITH done AS (SELECT value AS id FROM json_each(?2))
SELECT CASE WHEN k.claimedBy IS NOT NULL AND k.leaseUntil > CAST(unixepoch('subsec')*1000 AS INTEGER)
            THEN k.leaseUntil END AS nextExpiry,
json_object(
  'id',k.id,'title',k.title,'boardId',b.id,'boardTitle',b.title,
  'columnId',c.id,'columnTitle',c.title,'claimedBy',k.claimedBy,'leaseUntil',k.leaseUntil,
  'priority',iif(k.priority IN ('blocker','highest','high','low','lowest'),k.priority,'medium'),
  'version',k.version,'descriptionChars',k.descriptionLength)
FROM json_each(?1) pick CROSS JOIN [Column] c ON c.id=pick.value
CROSS JOIN Board b ON b.id=c.boardId CROSS JOIN Card k ON k.columnId=c.id
WHERE k.deletedAt IS NULL AND k.archivedAt IS NULL AND k.assigneeId IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM CardLink l INDEXED BY CardLink_toCardId_idx
    CROSS JOIN Card source ON source.id=l.fromCardId
    CROSS JOIN [Column] origin ON origin.id=source.columnId
    WHERE l.toCardId=k.id AND l.boardId=b.id AND l.deletedAt IS NULL AND l.type='blocks'
      AND l.fromCardId<>k.id AND source.deletedAt IS NULL AND source.archivedAt IS NULL
      AND origin.boardId=b.id AND origin.deletedAt IS NULL
      AND origin.id NOT IN (SELECT id FROM done)
  )
ORDER BY nextExpiry, CASE k.priority WHEN 'blocker' THEN 0 WHEN 'highest' THEN 1 WHEN 'high' THEN 2
  WHEN 'low' THEN 4 WHEN 'lowest' THEN 5 ELSE 3 END,b.id,k.position,k.id
LIMIT ?3

-- Input order is the original card order. Only storage on this board is
-- eligible, including cards parked when their archived column was removed.
SELECT CASE WHEN ?3='DELETE_CARD' THEN k.title END AS title,
       k.version, k.issueKey AS issue_key,
       CASE WHEN e.deletedAt IS NULL THEN e.id END AS epic,
       CASE WHEN ?3='ARCHIVE_COLUMN_CARDS' THEN
           k.deletedAt IS NULL AND k.archivedAt=?4
           AND k.archivedFromColumnId IS (j.value->>'columnId')
           AND (k.columnId=j.value->>'columnId'
                OR (c.id='orphan:'||?2 AND c.deletedAt IS NOT NULL))
       ELSE
           k.deletedAt IS NOT NULL AND k.columnId=j.value->>'columnId'
           AND k.archivedAt IS (j.value->>'archivedAt')
           AND k.archivedFromColumnId IS (j.value->>'archivedFromColumnId')
       END AS restorable
FROM json_each(?1) j
CROSS JOIN Card k ON k.id=j.value->>'id'
CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?2
LEFT JOIN Epic e ON e.id=k.epicId AND e.boardId=?2
WHERE (k.epicId IS NULL OR e.id IS NOT NULL)
  AND NOT EXISTS (
    SELECT 1 FROM [Column] origin
    WHERE origin.id=j.value->>'archivedFromColumnId' AND origin.boardId<>?2
  )
ORDER BY j.key

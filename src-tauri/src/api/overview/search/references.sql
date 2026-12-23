-- Keep this projection free of descriptions, comments, filenames and snippets.
SELECT k.id AS id,k.title,b.id AS board_id,b.title AS board_title,k.issueKey AS issue_key,
  NULL AS number,k.updatedAt AS updated,0 AS epic
FROM Board b CROSS JOIN [Column] c ON c.boardId=b.id CROSS JOIN Card k ON k.columnId=c.id
WHERE (?1 IS NULL OR b.id=?1) AND b.deletedAt IS NULL AND k.deletedAt IS NULL
  AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
UNION ALL
SELECT e.id,e.title,b.id,b.title,NULL,e.issueNumber,e.updatedAt,1
FROM Board b CROSS JOIN Epic e ON e.boardId=b.id
WHERE (?1 IS NULL OR b.id=?1) AND b.deletedAt IS NULL AND e.deletedAt IS NULL
ORDER BY epic,updated DESC,id

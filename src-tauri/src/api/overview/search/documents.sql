-- Sort and retain identifiers in Rust. Never build a result set of documents.
WITH candidates AS MATERIALIZED (
  SELECT b.id AS board_id, b.title AS board_title, b.archivedAt IS NOT NULL AS board_archived,
    c.id AS column_id, c.title AS column_title, k.id, k.title, k.issueKey AS issue_key,
    k.archivedAt IS NOT NULL AS archived, k.updatedAt AS updated
  FROM Board b CROSS JOIN [Column] c ON c.boardId=b.id CROSS JOIN Card k ON k.columnId=c.id
  WHERE (?1 IS NULL OR b.id=?1) AND b.deletedAt IS NULL AND k.deletedAt IS NULL
    AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
)
SELECT x.*,0 AS kind,x.updated AS at,NULL AS entry,x.issue_key AS body
FROM candidates x WHERE x.issue_key=?2
UNION ALL SELECT x.*,1,x.updated,NULL,x.title FROM candidates x WHERE ?3
UNION ALL SELECT x.*,2,x.updated,NULL,k.description FROM candidates x
  CROSS JOIN Card k ON k.id=x.id WHERE k.description IS NOT NULL
UNION ALL SELECT x.*,3,x.updated,NULL,i.text FROM candidates x
  CROSS JOIN Checklist l ON l.cardId=x.id CROSS JOIN ChecklistItem i ON i.checklistId=l.id
  WHERE l.deletedAt IS NULL AND i.deletedAt IS NULL
UNION ALL SELECT x.*,4,m.createdAt,m.id,m.text FROM candidates x
  CROSS JOIN Comment m ON m.cardId=x.id WHERE m.deletedAt IS NULL
UNION ALL SELECT x.*,5,a.createdAt,a.id,a.fileName FROM candidates x
  CROSS JOIN Attachment a ON a.cardId=x.id
  WHERE a.boardId=x.board_id AND a.deletedAt IS NULL AND NOT a.isInline AND NOT a.descriptionDetached

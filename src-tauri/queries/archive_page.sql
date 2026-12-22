SELECT k.id, k.archivedAt
FROM Card AS k INDEXED BY archivePage
WHERE k.deletedAt IS NULL AND k.archivedAt IS NOT NULL
  AND (k.archivedAt, k.id) < (?2, ?3)
  AND EXISTS (SELECT 1 FROM "Column" AS col WHERE col.boardId = ?1 AND col.id = k.columnId)
ORDER BY k.archivedAt DESC, k.id DESC
LIMIT ?4

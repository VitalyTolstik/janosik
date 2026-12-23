-- Keep entity lookups for preconditions and receipts identical. Entries are
-- [entity type, id] pairs. Preserve order and return NULL for a missing row.
-- A key from another board must be indistinguishable from a missing key.
WITH wanted AS (
    SELECT key AS ordinal, value ->> 0 AS kind, value ->> 1 AS id
    FROM json_each(?2)
)
SELECT CASE w.kind
        WHEN 'board' THEN (SELECT version FROM Board WHERE id=?1 AND id=w.id)
        WHEN 'column' THEN (SELECT version FROM [Column] WHERE boardId=?1 AND id=w.id)
        WHEN 'epic' THEN (SELECT version FROM Epic WHERE boardId=?1 AND id=w.id)
        WHEN 'label' THEN (SELECT version FROM Label WHERE boardId=?1 AND id=w.id)
        WHEN 'card' THEN (
            SELECT k.version FROM Card k JOIN [Column] c ON c.id=k.columnId
            WHERE k.id=w.id AND c.boardId=?1
        )
        WHEN 'checklist' THEN (
            SELECT l.version FROM Checklist l JOIN Card k ON k.id=l.cardId
            JOIN [Column] c ON c.id=k.columnId WHERE l.id=w.id AND c.boardId=?1
        )
        WHEN 'checklistItem' THEN (
            SELECT i.version FROM ChecklistItem i JOIN Checklist l ON l.id=i.checklistId
            JOIN Card k ON k.id=l.cardId JOIN [Column] c ON c.id=k.columnId
            WHERE i.id=w.id AND c.boardId=?1
        )
    END AS version
FROM wanted AS w ORDER BY w.ordinal

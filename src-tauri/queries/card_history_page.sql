SELECT c.id, t.createdAt, t.seq
FROM CommandCardTouch AS t
JOIN Command AS c ON c.seq = t.seq AND c.boardId = t.boardId
WHERE t.boardId = ?1 AND t.touch = ?2 AND (t.createdAt, t.seq) < (?3, ?4)
ORDER BY t.createdAt DESC, t.seq DESC
LIMIT ?5

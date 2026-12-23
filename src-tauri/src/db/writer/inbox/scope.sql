n.userId=?1 AND (?2 IS NULL OR n.boardId=?2)
AND (n.boardId IS NULL OR EXISTS (
    SELECT 1 FROM Board b WHERE b.id=n.boardId AND b.deletedAt IS NULL
))

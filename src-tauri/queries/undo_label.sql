-- Preserve the actual order, including assignments on cards outside the
-- current page. Indices count visible labels, not gaps in stored positions.
SELECT json_object(
   'kind','DELETE_LABEL','target',l.id,
   'index',(SELECT count(*) FROM Label r
            WHERE r.boardId=l.boardId AND r.deletedAt IS NULL AND (r.position,r.id)<(l.position,l.id)),
   'assignments',json((
       SELECT json_group_array(json_object(
          'cardId',k.id,'updatedAt',k.updatedAt,'lastActorId',k.lastActorId,
          'index',(SELECT count(*) FROM CardLabel q JOIN Label t ON t.id=q.labelId
                   WHERE q.cardId=k.id AND t.boardId=l.boardId AND t.deletedAt IS NULL
                     AND (q.position,t.id)<(p.position,l.id)),
          'labelIds',json((SELECT json_group_array(t.id ORDER BY q.position,t.id)
                      FROM CardLabel q JOIN Label t ON t.id=q.labelId
                      WHERE q.cardId=k.id AND t.boardId=l.boardId AND t.deletedAt IS NULL AND t.id<>l.id))
       ) ORDER BY k.id)
       FROM CardLabel p JOIN Card k ON k.id=p.cardId JOIN [Column] c ON c.id=k.columnId
       WHERE p.labelId=l.id AND c.boardId=l.boardId AND k.deletedAt IS NULL
         AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
   ))
)
FROM Label l WHERE l.boardId=?1 AND l.id=?2 AND l.deletedAt IS NULL

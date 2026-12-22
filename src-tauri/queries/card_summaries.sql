-- Hydrate just the selected page keys. Do not copy descriptions or attachment bodies.
SELECT json_object(
  'id',k.id,'columnId',k.columnId,'title',k.title,'position',k.position,
  'version',k.version,'createdAt',k.createdAt,'updatedAt',k.updatedAt,
  'issueKey',k.issueKey,'epicId',k.epicId,'priority',k.priority,'dueDate',k.dueDate,
  'assigneeId',k.assigneeId,'lastActorId',k.lastActorId,'descriptionChars',k.descriptionLength,
  'claimedBy',k.claimedBy,'claimedByTokenId',k.claimedByTokenId,
  'claimedBySessionId',k.claimedBySessionId,'leaseUntil',k.leaseUntil,
  'archivedAt',k.archivedAt,'archivedFromColumnId',k.archivedFromColumnId,
  'attachmentCount',k.attachmentCount,
  'cover',json(CASE WHEN k.coverType IS NOT NULL AND k.coverValue IS NOT NULL
              THEN json_object('type',k.coverType,'value',k.coverValue) END),
  'labelIds',json((SELECT json_group_array(l.id ORDER BY cl.position,l.id)
              FROM CardLabel cl JOIN Label l ON l.id=cl.labelId
              WHERE cl.cardId=k.id AND l.boardId=?1 AND l.deletedAt IS NULL)),
  'checklistItemCount',(SELECT count(*) FROM Checklist ch JOIN ChecklistItem ci ON ci.checklistId=ch.id
                        WHERE ch.cardId=k.id AND ch.deletedAt IS NULL AND ci.deletedAt IS NULL),
  'checklistDoneCount',(SELECT count(*) FROM Checklist ch JOIN ChecklistItem ci ON ci.checklistId=ch.id
                        WHERE ch.cardId=k.id AND ch.deletedAt IS NULL AND ci.deletedAt IS NULL AND ci.done),
  'linkCount',(SELECT count(*) FROM CardLink link
               WHERE link.boardId=?1 AND link.deletedAt IS NULL
                 AND (link.fromCardId=k.id OR link.toCardId=k.id)),
  'blocked',json(iif(EXISTS(
    SELECT 1 FROM CardLink link JOIN Card src ON src.id=link.fromCardId
    JOIN [Column] source ON source.id=src.columnId AND source.boardId=?1
    WHERE link.toCardId=k.id AND link.boardId=?1 AND link.type='blocks'
      AND link.deletedAt IS NULL AND src.deletedAt IS NULL AND src.archivedAt IS NULL
      AND NOT EXISTS(SELECT 1 FROM json_each(b.workflow,'$.doneColumnIds') WHERE value=src.columnId)
  ),'true','false'))
)
FROM json_each(?2) selected
JOIN Card k ON k.id=selected.value
JOIN [Column] c ON c.id=k.columnId AND c.boardId=?1
JOIN Board b ON b.id=c.boardId
WHERE k.deletedAt IS NULL
ORDER BY selected.key

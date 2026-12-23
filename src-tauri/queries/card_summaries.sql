-- Hydrate just the selected page keys. Do not copy descriptions or attachment bodies.
-- Match detail::links and workflowDoneColumnIds even when the configured columns are gone.
WITH configured AS (
  SELECT col.id FROM Board board CROSS JOIN json_each(board.workflow,'$.doneColumnIds') d
  CROSS JOIN [Column] col ON col.id=d.value AND col.boardId=board.id AND col.deletedAt IS NULL
  WHERE board.id=?1
), done_columns AS (
  SELECT id FROM configured
  UNION ALL
  SELECT (SELECT id FROM [Column] WHERE boardId=?1 AND deletedAt IS NULL
          ORDER BY position DESC,id DESC LIMIT 1) WHERE NOT EXISTS(SELECT 1 FROM configured)
)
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
              FROM CardLabel cl CROSS JOIN Label l ON l.id=cl.labelId
              WHERE cl.cardId=k.id AND l.boardId=?1 AND l.deletedAt IS NULL)),
  'checklistItemCount',(SELECT count(*) FROM Checklist ch INDEXED BY Checklist_cardId_position_idx
                        CROSS JOIN ChecklistItem ci INDEXED BY ChecklistItem_checklistId_position_idx ON ci.checklistId=ch.id
                        WHERE ch.cardId=k.id AND ch.deletedAt IS NULL AND ci.deletedAt IS NULL),
  'checklistDoneCount',(SELECT count(*) FROM Checklist ch INDEXED BY Checklist_cardId_position_idx
                        CROSS JOIN ChecklistItem ci INDEXED BY ChecklistItem_checklistId_position_idx ON ci.checklistId=ch.id
                        WHERE ch.cardId=k.id AND ch.deletedAt IS NULL AND ci.deletedAt IS NULL AND ci.done),
  'linkCount',(SELECT count(*) FROM CardLink link INDEXED BY CardLink_fromCardId_position_idx
               CROSS JOIN Card dst ON dst.id=link.toCardId AND dst.deletedAt IS NULL
               CROSS JOIN [Column] target ON target.id=dst.columnId AND target.boardId=?1
               WHERE link.fromCardId=k.id AND link.boardId=?1 AND link.deletedAt IS NULL
                 AND link.type IN ('blocks','relates_to','duplicates'))
            + (SELECT count(*) FROM CardLink link INDEXED BY CardLink_toCardId_idx
               CROSS JOIN Card src ON src.id=link.fromCardId AND src.deletedAt IS NULL
               CROSS JOIN [Column] source ON source.id=src.columnId AND source.boardId=?1
               WHERE link.toCardId=k.id AND link.boardId=?1 AND link.deletedAt IS NULL AND link.fromCardId<>k.id
                 AND link.type IN ('blocks','relates_to','duplicates')),
  'blocked',json(iif(EXISTS(
    SELECT 1 FROM CardLink link INDEXED BY CardLink_toCardId_idx CROSS JOIN Card src ON src.id=link.fromCardId
    CROSS JOIN [Column] source ON source.id=src.columnId AND source.boardId=?1
    WHERE link.toCardId=k.id AND link.boardId=?1 AND link.type='blocks'
      AND link.deletedAt IS NULL AND link.fromCardId<>k.id AND src.deletedAt IS NULL AND src.archivedAt IS NULL
      AND NOT EXISTS(SELECT 1 FROM done_columns WHERE id=src.columnId)
  ),'true','false'))
)
-- Keep this order even on fresh profiles without ANALYZE statistics. The
-- bundled planner can otherwise scan every card once per requested key.
FROM json_each(?2) selected
CROSS JOIN Card k ON k.id=selected.value
CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?1
CROSS JOIN Board b ON b.id=c.boardId
WHERE k.deletedAt IS NULL
ORDER BY selected.key

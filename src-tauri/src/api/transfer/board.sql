-- Return the stable JSON board envelope shape. Operational fields never
-- travel in an export. Full card DTOs are loaded in bounded chunks below.
SELECT json_object(
  'id', b.id, 'title', b.title, 'columnStyle', b.columnStyle, 'workflow',json(b.workflow),
  'agentPolicy',json(b.agentPolicy),'cardKeyPrefix',n.prefix,'archivedAt',b.archivedAt,
  'createdAt',b.createdAt,'updatedAt',b.updatedAt,
  'columns',json((SELECT json_group_array(json_patch(json_object(
      'id', c.id, 'title', c.title, 'createdAt',c.createdAt,
      'cardIds',json((SELECT json_group_array(k.id ORDER BY k.position,k.id)
        FROM Card k WHERE k.columnId=c.id AND k.archivedAt IS NULL AND k.deletedAt IS NULL))),
      json_object('wipLimit',c.wipLimit,
          'accent',CASE WHEN c.accentType IS NOT NULL THEN json_object('type',c.accentType,'value',c.accentValue) END))
      ORDER BY c.position,c.id) FROM [Column] c WHERE c.boardId=b.id AND c.deletedAt IS NULL)),
  'labels',json((SELECT json_group_array(json_object(
      'id',l.id,'name',l.name,'color',l.color) ORDER BY l.position,l.id)
      FROM Label l WHERE l.boardId=b.id AND l.deletedAt IS NULL)),
  'epics',json((SELECT json_group_array(json_patch('{}',json_object(
      'id',e.id,'issueNumber',e.issueNumber,'title',e.title,'description',e.description,
      'color',e.color,'status',e.status,'ownerId',e.ownerId,'startDate',e.startDate,
      'dueDate',e.dueDate,'completedAt',e.completedAt,'position',e.position,
      'createdAt',e.createdAt,'updatedAt',e.updatedAt)) ORDER BY e.position,e.createdAt,e.id)
      FROM Epic e WHERE e.boardId=b.id AND e.deletedAt IS NULL))
)
FROM Board b LEFT JOIN BoardCardKeyNamespace n ON n.boardId=b.id WHERE b.id=? AND b.deletedAt IS NULL

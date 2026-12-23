-- Resolve every touched row against its board, including tombstones. The
-- third parameter requests before-state fields only during capture.
WITH wanted AS (
    SELECT value->>0 AS kind,value->>1 AS id FROM json_each(?2)
)
SELECT 'board:'||b.id,b.version,b.deletedAt,CASE WHEN ?3 THEN json_object(
    'id',b.id,'title',b.title,'columnStyle',b.columnStyle,'workflow',json(b.workflow),
    'archivedAt',b.archivedAt,'updatedAt',b.updatedAt,
    'columnCount',(SELECT count(*) FROM [Column] c WHERE c.boardId=b.id AND c.deletedAt IS NULL)) END
FROM wanted w CROSS JOIN Board b ON b.id=w.id AND b.id=?1 WHERE w.kind='board'
UNION ALL
SELECT 'column:'||c.id,c.version,c.deletedAt,CASE WHEN ?3 THEN json_object(
    'id',c.id,'title',c.title,'wipLimit',c.wipLimit,
    'position',(SELECT count(*) FROM [Column] q WHERE q.boardId=c.boardId AND q.deletedAt IS NULL
        AND (q.position,q.id)<(c.position,c.id)),
    'accent',CASE WHEN c.accentType IS NOT NULL THEN json_object('type',c.accentType,'value',c.accentValue) END,
    'cardIds',json((SELECT json_group_array(id ORDER BY position,id) FROM Card
        WHERE columnId=c.id AND archivedAt IS NULL AND deletedAt IS NULL))) END
FROM wanted w CROSS JOIN [Column] c ON c.id=w.id AND c.boardId=?1 WHERE w.kind='column'
UNION ALL
SELECT 'card:'||k.id,k.version,k.deletedAt,CASE WHEN ?3 THEN json_object(
    'id',k.id,'columnId',k.columnId,'title',k.title,'description',k.description,
    'position',(SELECT count(*) FROM Card r WHERE r.columnId=k.columnId AND r.deletedAt IS NULL
        AND r.archivedAt IS NULL AND (r.position,r.id)<(k.position,k.id)),
    'dueDate',k.dueDate,'priority',coalesce(k.priority,'medium'),'assigneeId',k.assigneeId,
    'cover',CASE WHEN k.coverType IS NOT NULL THEN json_object('type',k.coverType,'value',k.coverValue) END,
    'acceptanceCriteria',json(k.acceptanceCriteria),'definitionOfDone',json(k.definitionOfDone),
    'archivedAt',k.archivedAt,'archivedFromColumnId',k.archivedFromColumnId,
    'claimedBy',k.claimedBy,'claimedByTokenId',k.claimedByTokenId,
    'claimedBySessionId',k.claimedBySessionId,'leaseUntil',k.leaseUntil,
    'links',json((SELECT json_group_array(json_object(
        'id',ln.id,'type',ln.type,'fromCardId',ln.fromCardId,'toCardId',ln.toCardId) ORDER BY ln.id)
        FROM CardLink ln WHERE ln.fromCardId=k.id AND ln.boardId=?1 AND ln.deletedAt IS NULL)),
    'updatedAt',k.updatedAt,'epicId',e.id,
    'labelIds',json((SELECT json_group_array(l.id ORDER BY x.position,l.id)
        FROM CardLabel x JOIN Label l ON l.id=x.labelId AND l.boardId=?1 AND l.deletedAt IS NULL
        WHERE x.cardId=k.id))) END
FROM wanted w CROSS JOIN Card k ON k.id=w.id
CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?1
LEFT JOIN Epic e ON e.id=k.epicId AND e.boardId=?1 WHERE w.kind='card'
UNION ALL
SELECT 'epic:'||e.id,e.version,e.deletedAt,CASE WHEN ?3 THEN json_object(
    'id',e.id,'title',e.title,'description',e.description,'color',e.color,'status',e.status,
    'ownerId',e.ownerId,'startDate',e.startDate,'dueDate',e.dueDate,'position',e.position,
    'createdAt',e.createdAt,'updatedAt',e.updatedAt,'completedAt',e.completedAt) END
FROM wanted w CROSS JOIN Epic e ON e.id=w.id AND e.boardId=?1 WHERE w.kind='epic'
UNION ALL
SELECT 'label:'||l.id,l.version,l.deletedAt,CASE WHEN ?3 THEN json_object(
    'id',l.id,'name',l.name,'color',l.color,'position',l.position) END
FROM wanted w CROSS JOIN Label l ON l.id=w.id AND l.boardId=?1 WHERE w.kind='label'
UNION ALL
SELECT 'checklist:'||l.id,l.version,l.deletedAt,CASE WHEN ?3 THEN json_object(
    'id',l.id,'title',l.title,'position',l.position,
    'items',json((SELECT json_group_array(json_object(
        'id',i.id,'text',i.text,'done',json(iif(i.done,'true','false'))) ORDER BY i.position,i.id)
        FROM ChecklistItem i WHERE i.checklistId=l.id AND i.deletedAt IS NULL))) END
FROM wanted w CROSS JOIN Checklist l ON l.id=w.id CROSS JOIN Card k ON k.id=l.cardId
CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?1 WHERE w.kind='checklist'
UNION ALL
SELECT 'checklistItem:'||i.id,i.version,i.deletedAt,CASE WHEN ?3 THEN json_object(
    'id',i.id,'text',i.text,'done',json(iif(i.done,'true','false')),'position',i.position) END
FROM wanted w CROSS JOIN ChecklistItem i ON i.id=w.id CROSS JOIN Checklist l ON l.id=i.checklistId
CROSS JOIN Card k ON k.id=l.cardId CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?1
WHERE w.kind='checklistItem'

SELECT json_object(
  'id',m.id,'cardId',m.cardId,'authorId',m.authorId,'authorName',u.displayName,
  'authorEmail',u.email,'text',m.text,'kind',m.kind,
  'actorType',CASE WHEN m.actorType='agent' THEN 'agent' ELSE 'human' END,
  'apiTokenId',m.apiTokenId,'agentSessionId',m.agentSessionId,'agentName',m.agentName,
  'createdAt',m.createdAt,'editedAt',m.editedAt
)
FROM Comment m JOIN User u ON u.id=m.authorId

-- Only the public display snapshot belongs in the feed. Keep the two
-- attribution probes bounded even for a bulk move affecting many cards.
SELECT json_object(
    'source','command','id',c.id,'seq',c.seq,'at',c.createdAt,'type',c.type,
    'actorId',c.actorId,'actorName',nullif(u.displayName,''),'actorEmail',u.email,
    'actorType',CASE WHEN c.actorType IN ('agent','admin') THEN c.actorType ELSE 'human' END,
    'apiTokenId',nullif(c.apiTokenId,''),'agentSessionId',nullif(c.agentSessionId,''),
    'runId',nullif(c.runId,''),'agentName',nullif(c.agentName,''),
    'cardId',CASE WHEN NOT EXISTS (
        SELECT 1 FROM CommandCardTouch x INDEXED BY CommandCardTouch_seq
        WHERE x.seq=c.seq AND x.boardId=c.boardId AND x.createdAt=c.createdAt LIMIT 1 OFFSET 1
    ) THEN (
        SELECT substr(x.touch,6) FROM CommandCardTouch x INDEXED BY CommandCardTouch_seq
        WHERE x.seq=c.seq AND x.boardId=c.boardId AND x.createdAt=c.createdAt LIMIT 1
    ) END,
    'detail',CASE WHEN json_type(d.data,'$.detail')='text' THEN d.data->>'detail' END
), CASE WHEN json_type(d.data,'$.changes')='array' THEN d.data->'changes' END

-- Emit just the committed action, public result maps and frozen attribution.
-- Optional fields form a separate patch so nulls in the action survive.
CASE
  WHEN octet_length(c.payload)>?8 OR octet_length(c.touches)>?8 THEN NULL
  WHEN json_type(c.payload)<>'object' THEN NULL
  -- Restore and redo revive retained rows. The journal stores the request,
  -- sometimes just an id, not the state restored by the writer. A NULL
  -- size rejects the entire delta before either transport sends a prefix.
  WHEN c.type GLOB 'RESTORE_*' OR json_type(c.payload,'$.redo')='true' THEN NULL
  WHEN c.type='DUPLICATE_COLUMN' AND (
    json_type(c.payload,'$.columnId') IS NOT 'text'
    OR json_type(c.payload,'$.newColumnId') IS NOT 'text'
    OR json_type(c.payload,'$.newCardIds') IS NOT 'array'
  ) THEN NULL
  ELSE json_patch(
    json_object(
      'seq',c.seq,'commandId',c.id,'actorId',c.actorId,
      'actorType',CASE WHEN c.actorType IN ('agent','admin') THEN c.actorType ELSE 'human' END,
      'action',json_set(c.payload,'$.boardId',c.boardId),'touches',json(c.touches)
    ),
    json_object(
      'type',iif(?7,'command',NULL),
      'apiTokenId',nullif(c.apiTokenId,''),'agentSessionId',nullif(c.agentSessionId,''),
      'runId',nullif(c.runId,''),'agentName',nullif(c.agentName,''),
      'detail',CASE WHEN NOT ?7 AND json_type(d.data,'$.detail')='text' THEN d.data->>'detail' END,
      'issueKeys',CASE WHEN json_type(c.result,'$.issueKeys')='object' THEN json(nullif((
        SELECT json_group_object(key,value) FROM json_each(c.result,'$.issueKeys') WHERE type='text'
      ),'{}')) END,
      'epicIssueNumbers',CASE WHEN json_type(c.result,'$.epicIssueNumbers')='object' THEN json(nullif((
        SELECT json_group_object(key,CAST(value AS INTEGER))
        FROM json_each(c.result,'$.epicIssueNumbers')
        WHERE type IN ('integer','real') AND value=CAST(value AS INTEGER)
          AND value BETWEEN 1 AND 9007199254740991
      ),'{}')) END
    )
  )
END

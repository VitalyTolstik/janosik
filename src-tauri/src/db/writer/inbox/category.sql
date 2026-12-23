CASE
  WHEN n.type='comment.mention' THEN 'mention'
  WHEN n.type IN ('agent.blocked','agent.needs_human','approval.requested',
       'approval.decided','approval.cancelled','approval.consumed','approval.expired')
    THEN 'approval'
  ELSE 'system'
END

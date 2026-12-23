-- The primary timestamp can be shared by a burst of writes.
CREATE INDEX Comment_cardId_createdAt_id_idx ON Comment(cardId, createdAt, id)
 WHERE deletedAt IS NULL;
CREATE INDEX attentionPage ON AttentionNotification(userId, createdAt DESC, id DESC);
DROP INDEX AttentionNotification_userId_createdAt_idx;

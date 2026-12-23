-- Keep a deterministic seek for both feeds even when many events share a
-- millisecond. The new prefixes replace the two date-only indexes.
CREATE INDEX Activity_boardId_createdAt_id_idx ON Activity(boardId, createdAt, id);
CREATE INDEX Activity_cardId_createdAt_id_idx ON Activity(cardId, createdAt, id);
DROP INDEX Activity_boardId_createdAt_idx;
DROP INDEX Activity_cardId_createdAt_idx;

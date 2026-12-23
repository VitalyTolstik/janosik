-- Walk the one board in reverse sequence. Probe the preimage by its primary
-- key only for a matching kind. A timestamp alone cannot identify a command.
SELECT p.data,c.result->'versions'
FROM Command c INDEXED BY Command_boardId_seq_idx
CROSS JOIN CommandPreimage p ON p.commandId=c.id AND p.createdAt=c.createdAt AND p.boardId=c.boardId
WHERE c.boardId=?1 AND c.type=?2 AND p.data->>'target'=?3 AND p.data->>'kind'=?2
ORDER BY c.seq DESC LIMIT 1

-- Approved work can only execute against the board revision the owner saw.
ALTER TABLE ApprovalRequest ADD COLUMN expectedBoardRevision INTEGER
  CHECK(expectedBoardRevision >= 0);
CREATE INDEX ApprovalRequest_identity_idx
  ON ApprovalRequest (boardId, requestedByTokenId, agentSessionId, planHash, expectedBoardRevision);

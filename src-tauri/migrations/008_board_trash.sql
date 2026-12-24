-- Capture the exact cascade membership for new board deletions.
CREATE TABLE BoardDeletion (
  boardId TEXT PRIMARY KEY NOT NULL REFERENCES Board(id) ON DELETE CASCADE,
  deletedAt INTEGER NOT NULL,
  members TEXT NOT NULL CHECK(json_valid(members))
) STRICT;

-- Older releases recorded only a wall-clock timestamp. A command with
-- that commit time or effective action time makes attribution ambiguous;
-- keep those rows instead of guessing which ones to revive.
CREATE VIEW BoardTrash AS
SELECT b.id,b.title,b.deletedAt,b.aggregateRevision,
       d.deletedAt IS b.deletedAt OR (d.boardId IS NULL AND NOT EXISTS(
           SELECT 1 FROM Command c
           WHERE c.boardId=b.id AND (c.createdAt=b.deletedAt OR c.payload->>'at'=b.deletedAt)
       )) AS restorable
FROM Board b LEFT JOIN BoardDeletion d ON d.boardId=b.id
WHERE b.deletedAt IS NOT NULL;

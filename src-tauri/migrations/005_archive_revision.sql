-- Reuse an already loaded archive across board stream reconnects. A command
-- cursor alone misses media and comments. Keep the stamp in the same SQLite
-- snapshot as the order and the first page, including on transaction rollback.
ALTER TABLE Board ADD COLUMN archiveRevision INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER archive_card_changed AFTER UPDATE ON Card
WHEN OLD.archivedAt IS NOT NULL OR NEW.archivedAt IS NOT NULL BEGIN
  UPDATE Board SET archiveRevision=archiveRevision+1
  WHERE id IN (SELECT boardId FROM [Column] WHERE id IN (OLD.columnId,NEW.columnId));
END;

-- Inserting/deleting an archived card changes the id set, as does a restore.
CREATE TRIGGER archive_card_added AFTER INSERT ON Card
WHEN NEW.archivedAt IS NOT NULL BEGIN
  UPDATE Board SET archiveRevision=archiveRevision+1
  WHERE id=(SELECT boardId FROM [Column] WHERE id=NEW.columnId);
END;
CREATE TRIGGER archive_card_removed AFTER DELETE ON Card
WHEN OLD.archivedAt IS NOT NULL BEGIN
  UPDATE Board SET archiveRevision=archiveRevision+1
  WHERE id=(SELECT boardId FROM [Column] WHERE id=OLD.columnId);
END;

-- A link target, blocker, deleted label, etc. can affect an archived summary
-- without writing its Card row. Fail closed for new and structural commands.
-- Direct edits and new cards on the active board leave cached pages intact.
CREATE TRIGGER archive_indirect_change AFTER INSERT ON Command
WHEN NEW.type NOT IN (
  'ADD_CARD','UPDATE_CARD','TOUCH_CARD','RENAME_BOARD','RENAME_COLUMN',
  'SET_COLUMN_WIP_LIMIT','SET_COLUMN_ACCENT','SET_BOARD_COLUMN_STYLE',
  'SET_CARD_DUE_DATE','SET_CARD_PRIORITY','SET_CARD_TASK_SPEC','SET_CARD_ASSIGN',
  'SET_CARD_COVER','ADD_LABEL','RENAME_LABEL','SET_LABEL_COLOR','ADD_EPIC'
) BEGIN
  UPDATE Board SET archiveRevision=archiveRevision+1 WHERE id=NEW.boardId;
END;

// The Ubuntu 22.04 system SQLite predates the JSON operators in BoardTrash.
// Use the SQLite bundled with the runner's pinned Node version on every OS.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

const defaults = {
  en: ["Owner", "My board", ["To do", "In progress", "Done"]],
  ru: ["Владелец", "Моя доска", ["План", "В работе", "Готово"]],
};

export function profileIdentity(file, language) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    const boards = db.prepare("SELECT id, title FROM Board").all();
    assert.equal(boards.length, 1);
    const [board] = boards;
    if (!language) return board.id;

    assert.ok(Object.hasOwn(defaults, language));
    const [ownerName, boardTitle, columnTitles] = defaults[language];
    const owners = db
      .prepare(
        "SELECT u.id, u.displayName, u.locale FROM DesktopProfile p " +
          "JOIN User u ON p.ownerId = u.id WHERE p.id = 1",
      )
      .all();
    assert.equal(owners.length, 1);
    const [owner] = owners;
    const columns = db
      .prepare(
        'SELECT id, title FROM "Column" WHERE boardId = ? ORDER BY position',
      )
      .all(board.id);
    assert.equal(owner.displayName, ownerName);
    assert.equal(owner.locale, language);
    assert.equal(board.title, boardTitle);
    assert.deepEqual(
      columns.map((column) => column.title),
      columnTitles,
    );
    return [owner.id, board.id, ...columns.map((column) => column.id)].join(
      " ",
    );
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  console.log(profileIdentity(process.argv[2], process.argv[3]));
}

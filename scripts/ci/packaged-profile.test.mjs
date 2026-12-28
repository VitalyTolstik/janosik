import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { profileIdentity } from "../desktop/check-packaged-profile.mjs";

test("the package smoke check reads the current Lite schema and catches a changed locale", (t) => {
  const root = mkdtempSync(join(tmpdir(), "janosik-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "janosik.db");
  const migrations = new URL("../../src-tauri/migrations/", import.meta.url);
  const db = new DatabaseSync(file);
  try {
    for (const name of readdirSync(migrations).sort()) {
      if (name.endsWith(".sql"))
        db.exec(readFileSync(new URL(name, migrations), "utf8"));
    }
    db.exec(`
      INSERT INTO User(id, email, displayName, locale)
        VALUES ('owner', 'owner@example.invalid', 'Владелец', 'ru');
      INSERT INTO DesktopProfile(id, ownerId, commandSeq) VALUES (1, 'owner', 0);
      INSERT INTO Board(id, title, updatedAt) VALUES ('board', 'Моя доска', 1);
      INSERT INTO "Column"(id, boardId, title, position, updatedAt) VALUES
        ('c', 'board', 'Готово', 2, 1),
        ('a', 'board', 'План', 0, 1),
        ('b', 'board', 'В работе', 1, 1);
    `);
  } finally {
    db.close();
  }
  assert.equal(profileIdentity(file), "board");
  assert.equal(profileIdentity(file, "ru"), "owner board a b c");
  assert.throws(() => profileIdentity(file, "en"), assert.AssertionError);
  const cli = fileURLToPath(
    new URL("../desktop/check-packaged-profile.mjs", import.meta.url),
  );
  assert.equal(
    execFileSync(process.execPath, [cli, file], { encoding: "utf8" }).trim(),
    "board",
  );
});

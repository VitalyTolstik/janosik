import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { collectOps, describeSchema, validateOps } from "./ops.mjs";

const root = resolve(import.meta.dirname, "../..");
const migrations = "backend/prisma/migrations";
const schema = "backend/prisma/schema.prisma";
const sql = (name) => `${migrations}/${name}/migration.sql`;
const first = sql("20261001000000_a");
const second = sql("20261001000000_b");

const runtimeInputs = [
  "LICENSE",
  "TRADEMARK.md",
  "docker-entrypoint.sh",
  "backend/scripts/admin-cli.cjs",
  "backend/scripts/db-indexes.cjs",
  schema,
  `${migrations}/migration_lock.toml`,
  "log-journal/auth.mjs",
  "log-journal/boot.mjs",
  "log-journal/proxy.mjs",
  "log-journal/server.mjs",
  "log-journal/store.mjs",
  "shared/src/journal-facts.json",
  "shared/src/journal-http.json",
  "deploy/errors/gateway-diagnostic.txt",
  "deploy/errors/gateway-ru.html",
  "deploy/errors/gateway.css",
  "deploy/errors/gateway.html",
];

test("ops includes the complete Prisma history and only runtime inputs", async () => {
  const ops = await collectOps(root);
  const history = (await readdir(join(root, migrations))).filter(
    (name) => name !== "migration_lock.toml",
  );
  assert.deepEqual(
    new Set(ops.keys()),
    new Set([...runtimeInputs, ...history.map(sql)]),
  );
  assert.equal(describeSchema(ops).latestMigration, history.sort().at(-1));
});

function fixture() {
  const entries = new Map(
    runtimeInputs.map((path) => [path, Buffer.from("fixture")]),
  );
  entries.set(second, Buffer.from("SELECT 2;"));
  entries.set(first, Buffer.from("SELECT 1;"));
  return entries;
}

test("schema identity includes ordered SQL paths and bytes even for tied timestamps", () => {
  const entries = fixture();
  const sha = (data) => createHash("sha256").update(data).digest("hex");
  const expected = describeSchema(entries);
  assert.deepEqual(expected, {
    latestMigration: "20261001000000_b",
    schemaSha256: sha(entries.get(schema)),
    sqlTreeSha256: sha(
      JSON.stringify([
        [first, sha("SELECT 1;")],
        [second, sha("SELECT 2;")],
      ]),
    ),
  });
  assert.deepEqual(describeSchema(new Map([...entries].reverse())), expected);

  const changed = new Map(entries).set(schema, Buffer.from("changed schema"));
  assert.notEqual(describeSchema(changed).schemaSha256, expected.schemaSha256);
  assert.equal(describeSchema(changed).sqlTreeSha256, expected.sqlTreeSha256);
  const changedSql = new Map(entries).set(first, Buffer.from("SELECT 3;"));
  assert.notEqual(
    describeSchema(changedSql).sqlTreeSha256,
    expected.sqlTreeSha256,
  );
  const renamed = new Map(entries).set(
    sql("20261001000000_aa"),
    entries.get(first),
  );
  renamed.delete(first);
  assert.notEqual(
    describeSchema(renamed).sqlTreeSha256,
    expected.sqlTreeSha256,
  );
  entries.delete(first);
  assert.notEqual(
    describeSchema(entries).sqlTreeSha256,
    expected.sqlTreeSha256,
  );
});

test("rejects extra files, alternate histories, empty payloads and incomplete archives", () => {
  const entries = fixture();
  for (const path of [
    ".env",
    "log-journal/store.test.mjs",
    "backend/prisma/other.prisma",
    "backend/scripts/migrate-test-db.cjs",
    "deploy/errors/dump.json",
    "cloud/migrations/20261001000000_b/migration.sql",
    sql(".."),
    sql("20261001000000_x/../20261001000000_a"),
    sql("20261001000000_x\\extra"),
    sql("20261001000000_x\n"),
    first + ".bak",
  ]) {
    assert.throws(
      () => validateOps(new Map(entries).set(path, Buffer.from("extra"))),
      /Unexpected/,
    );
  }
  for (const path of runtimeInputs) {
    const incomplete = new Map(entries);
    incomplete.delete(path);
    assert.throws(() => validateOps(incomplete), /Missing/);
  }
  assert.throws(
    () => validateOps(new Map(entries).set(second, Buffer.alloc(0))),
    /Invalid/,
  );
  entries.delete(first);
  entries.delete(second);
  assert.throws(() => validateOps(entries), /migration/);
});

test("collection refuses links in both file and directory inputs", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "kit-ops-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  for (const [name, data] of fixture()) {
    const path = join(folder, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
  await writeFile(join(folder, ".env"), "excluded");
  assert.equal((await collectOps(folder)).has(".env"), false);

  const file = join(folder, first);
  await rm(file);
  await assert.rejects(collectOps(folder), { code: "ENOENT" });
  await symlink(join(folder, second), file);
  await assert.rejects(collectOps(folder), /regular file/);
  await rm(dirname(file), { recursive: true });
  await symlink(dirname(join(folder, second)), dirname(file), "dir");
  await assert.rejects(collectOps(folder), /migration/);
});

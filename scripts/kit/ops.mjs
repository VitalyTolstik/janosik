import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

const schema = "backend/prisma/schema.prisma";
const migrations = "backend/prisma/migrations";
const lock = "migration_lock.toml";
const required = new Set([
  "LICENSE",
  "TRADEMARK.md",
  "docker-entrypoint.sh",
  "backend/scripts/admin-cli.cjs",
  "backend/scripts/db-indexes.cjs",
  schema,
  `${migrations}/${lock}`,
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
]);

function isMigration(path) {
  const name = path.split("/").at(-2);
  return (
    /^\d{14}_[a-z0-9]+(?:_[a-z0-9]+)*$/u.test(name) &&
    path === `${migrations}/${name}/migration.sql`
  );
}

/** Only regular, nonempty files with exact repository-relative names belong in ops.tar. */
export function validateOps(entries) {
  for (const [path, data] of entries) {
    if (!required.has(path) && !isMigration(path)) {
      throw new Error(`Unexpected ops path: ${path}`);
    }
    if (!Buffer.isBuffer(data) || !data.length) {
      throw new Error(`Invalid ops payload: ${path}`);
    }
  }
  for (const path of required) {
    if (!entries.has(path)) throw new Error(`Missing ops file: ${path}`);
  }
  if (entries.size === required.size)
    throw new Error("Missing Prisma migrations");
}

async function readInput(root, name) {
  const path = join(root, name);
  if (!(await lstat(path)).isFile() || (await realpath(path)) !== path) {
    throw new Error(`Expected a regular file without links: ${name}`);
  }
  return readFile(path);
}

/** Walk only Prisma's ordered history. All other inputs are individually named. */
export async function collectOps(root) {
  const source = await realpath(root);
  const history = join(source, migrations);
  if ((await realpath(history)) !== history) {
    throw new Error("Unexpected link in Prisma migration path");
  }
  const paths = [...required];
  for (const entry of await readdir(history, { withFileTypes: true })) {
    if (entry.name === lock) continue;
    const path = `${migrations}/${entry.name}/migration.sql`;
    if (!entry.isDirectory() || !isMigration(path)) {
      throw new Error(`Unexpected Prisma migration: ${entry.name}`);
    }
    paths.push(path);
  }

  const entries = new Map();
  for (const path of paths.sort()) {
    entries.set(path, await readInput(source, path));
  }
  validateOps(entries);
  return entries;
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Hash UTF-8 JSON pairs of full path and digest, sorted by path, including tied timestamps. */
export function describeSchema(entries) {
  validateOps(entries);
  const paths = [...entries.keys()].filter(isMigration).sort();
  const tree = paths.map((path) => [path, sha256(entries.get(path))]);
  return {
    latestMigration: paths.at(-1).split("/").at(-2),
    sqlTreeSha256: sha256(JSON.stringify(tree)),
    schemaSha256: sha256(entries.get(schema)),
  };
}

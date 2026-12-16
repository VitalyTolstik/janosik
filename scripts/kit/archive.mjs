import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import { extract, pack } from "tar-stream";

// Archives for v1 contain only ordinary files. Directories are implicit.
const endOfArchive = Buffer.alloc(1024);
const maxOutputLength = 64 * 1024 * 1024;
const mode = (name) => (name === "docker-entrypoint.sh" ? 0o755 : 0o644);

function checkName(name) {
  if (name === "package/dist/.vite/license.md") return;
  const segments = name.split("/");
  if (
    name.length > 256 ||
    segments.some((part) => !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/u.test(part))
  ) {
    throw new Error("Invalid archive path");
  }
}

export async function packOps(entries) {
  const archive = pack();
  const result = buffer(archive);
  for (const name of [...entries.keys()].sort()) {
    checkName(name);
    archive.entry(
      { name, mode: mode(name), mtime: new Date(0) },
      entries.get(name),
    );
  }
  archive.finalize();
  return result;
}

/** Parse in memory and validate every effective name before materializing any files. */
export async function readArchive(input, compressed = false) {
  const bytes = compressed ? gunzipSync(input, { maxOutputLength }) : input;
  if (
    bytes.length > maxOutputLength ||
    bytes.length % 512 !== 0 ||
    !bytes.subarray(-1024).equals(endOfArchive)
  ) {
    throw new Error("Invalid or truncated tar archive");
  }
  const reader = extract();
  const files = new Map();
  reader.end(bytes);
  for await (const entry of reader) {
    const { name, type, linkname, size, mode: permissions } = entry.header;
    checkName(name);
    if (
      type !== "file" ||
      linkname ||
      files.has(name) ||
      files.size >= 4096 ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > maxOutputLength ||
      permissions !== mode(name)
    ) {
      throw new Error("Unexpected archive entry: " + name);
    }
    const contents = await buffer(entry);
    if (contents.length !== size) throw new Error("Incomplete entry: " + name);
    files.set(name, contents);
  }
  if (!files.size) throw new Error("Empty archive");
  return files;
}

/** Only verified ops files are written, into a new private directory. */
export async function extractOps(entries, target) {
  const root = resolve(target);
  for (const name of entries.keys()) checkName(name);
  await mkdir(root, { mode: 0o700 });
  for (const [name, data] of entries) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data, { flag: "wx", mode: mode(name) });
  }
}

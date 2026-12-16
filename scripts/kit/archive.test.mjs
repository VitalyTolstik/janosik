import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { extractOps, packOps, readArchive } from "./archive.mjs";
import { checkContent } from "./content.mjs";

async function archive(...headers) {
  const stream = pack();
  const result = buffer(stream);
  for (const header of headers) stream.entry(header, Buffer.alloc(0));
  stream.finalize();
  return result;
}

test("ops files are sorted, reproducible and materialized only at a new destination", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kit-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = new Map([
    ["docker-entrypoint.sh", Buffer.from("#!/bin/sh\n")],
    ["backend/prisma/schema.prisma", Buffer.from("schema")],
  ]);
  const bytes = await packOps(data);
  assert.deepEqual(bytes, await packOps(new Map([...data].reverse())));
  const files = await readArchive(bytes);
  assert.deepEqual(files, data);
  assert.deepEqual(await readArchive(gzipSync(bytes), true), data);
  const target = join(root, "ops");
  await extractOps(files, target);
  assert.equal(
    await readFile(join(target, "backend/prisma/schema.prisma"), "utf8"),
    "schema",
  );
  assert.ok((await stat(join(target, "docker-entrypoint.sh"))).mode & 0o100);
  await assert.rejects(extractOps(files, target), { code: "EEXIST" });
  await assert.rejects(
    extractOps(
      new Map([["../escape", Buffer.alloc(0)]]),
      join(root, "invalid"),
    ),
    /Invalid archive path/,
  );
  assert.deepEqual(await readdir(root), ["ops"]);
});

test("paths are portable, unique and confined even after PAX name expansion", async () => {
  for (const name of [
    "/file",
    "../file",
    "dir/../file",
    "dir/./file",
    "dir//file",
    "dir\\file",
    "C:/file",
    ".env",
    "dir/" + "long/".repeat(26) + "../file",
  ]) {
    const input = await archive({ name });
    await assert.rejects(readArchive(input), /Invalid archive path/);
  }
  await assert.rejects(
    readArchive(await archive({ name: "same" }, { name: "same" })),
    /Unexpected archive entry/,
  );
});

test("links, special permissions and incomplete archives are refused", async () => {
  for (const type of ["symlink", "link", "directory"]) {
    const input = await archive({ name: "file", type, linkname: "target" });
    await assert.rejects(readArchive(input), /Unexpected archive entry/);
  }
  const input = await archive({ name: "file", mode: 0o777 });
  await assert.rejects(readArchive(input), /Unexpected archive entry/);
  await assert.rejects(readArchive(input.subarray(0, -10)), /truncated/);
  await assert.rejects(readArchive(Buffer.alloc(1024)), /Empty/);
});

test("diagnostics identify files without exposing flagged contents", () => {
  for (const marker of [
    "jnk_" + "a".repeat(26),
    "ghp_" + "b".repeat(32),
    "-----BEGIN " + "PRIVATE KEY-----",
    "postgresql://test:example@db.invalid/fixture",
    "/home/build/project/file.ts",
    "C:\\Users\\build\\file.ts",
  ]) {
    assert.throws(
      () => checkContent(new Map([["index.js", Buffer.from(marker)]])),
      (e) => e.message.endsWith("in index.js") && !e.message.includes(marker),
    );
  }
});

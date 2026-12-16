import assert from "node:assert/strict";
import { cp, lstat, realpath } from "node:fs/promises";

/** Reject links, including symlinked parents, before staging a consumer input. */
export async function copyInput(file, target, maxBytes = Infinity) {
  const info = await lstat(file);
  assert.ok(
    info.isFile() && info.nlink === 1 && (await realpath(file)) === file,
    "Expected a regular file: " + file,
  );
  assert.ok(info.size <= maxBytes, "Oversized consumer input: " + file);
  await cp(file, target, { force: false, errorOnExist: true });
}

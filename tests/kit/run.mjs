import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { verifyKit } from "../../scripts/kit/verify.mjs";
import { copyInput } from "../consumer/copy-input.mjs";
import { runConsumer } from "../consumer/run.mjs";
import { buildConsumer } from "../ui-consumer/build.mjs";

const root = resolve(import.meta.dirname, "../..");
const source = resolve(process.argv[2] ?? join(root, ".artifacts/kit"));
const directory = await mkdtemp(join(tmpdir(), "janosik-kit-"));
try {
  assert.ok(
    !directory.startsWith(root + sep),
    "Use a temporary directory outside the repository",
  );
  // Verify a private snapshot so both consumers install the same bytes,
  // even when a new build replaces the original kit during the test.
  const archives = join(directory, "archives");
  const files = [
    "manifest.json",
    "ops.tar",
    "runtime.tgz",
    "sdk.tgz",
    "ui.tgz",
  ];
  assert.deepEqual((await readdir(source)).sort(), files);
  for (const file of files) {
    await copyInput(join(source, file), join(archives, file), 32 * 1024 * 1024);
  }
  const ops = join(directory, "ops");
  const { version } = await verifyKit(archives, { extractTo: ops });
  await buildConsumer(join(directory, "ui"), join(archives, "ui.tgz"), version);
  await runConsumer({ archives, ops, version });
} finally {
  await rm(directory, { recursive: true, force: true });
}

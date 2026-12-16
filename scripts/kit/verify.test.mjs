import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packOps } from "./archive.mjs";
import { inspectKit, verifyKit } from "./verify.mjs";

test("the packer rejects Janosik API and OAuth tokens without disclosing them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kit-markers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "backend/scripts/admin-cli.cjs";
  for (const token of [
    "jnk_" + "-_".repeat(21) + "A",
    "jnko_1700000000000_" + "Z9_-".repeat(16),
    "jnko_0_" + "-_".repeat(32),
  ]) {
    const archive = await packOps(new Map([[name, Buffer.from(token)]]));
    await writeFile(join(root, "ops.tar"), archive);
    await assert.rejects(inspectKit(root, "a".repeat(40)), {
      message: "Janosik token in " + name,
    });
  }
});

test("rejects extra files, unknown revisions and stale hashes before extracting ops", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kit-verification-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = ["ops.tar", "sdk.tgz", "runtime.tgz", "ui.tgz"];
  for (const name of files) await writeFile(join(root, name), "changed");
  const extra = join(root, "extra");
  const target = join(root, "unexpected-output");
  const verify = () => verifyKit(root, { extractTo: target });
  const save = (revision) =>
    writeFile(
      join(root, "manifest.json"),
      JSON.stringify({
        revision,
        artifacts: { "ops.tar": { sha256: "0".repeat(64) } },
      }),
    );
  await save("main");
  await writeFile(extra, "unexpected");
  await assert.rejects(verify, /file list/);
  await rm(extra);
  await assert.rejects(verify, /commit ID/);
  await save("a".repeat(40));
  await assert.rejects(verify, /digest mismatch: ops.tar/);
  assert.deepEqual(
    (await readdir(root)).sort(),
    ["manifest.json", ...files].sort(),
  );
});

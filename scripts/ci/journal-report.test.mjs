import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import manifest from "./journal-manifest.json" with { type: "json" };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "journal-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    write(suite, checked) {
      writeFileSync(
        join(dir, suite + ".json"),
        JSON.stringify({ suite, checked, gaps: [] }),
      );
    },
    run(suite) {
      const command = fileURLToPath(
        new URL("./journal-report.mjs", import.meta.url),
      );
      const { status } = spawnSync(process.execPath, [command, suite], {
        env: { JOURNAL_COVERAGE_DIR: dir },
      });
      const { gaps } = JSON.parse(
        readFileSync(join(dir, "summary.json"), "utf8"),
      );
      return { status, gaps };
    },
  };
}

test("complete rejections do not hide one removed successful tool scenario", (t) => {
  const { write, run } = fixture(t);
  const accepted = manifest.tools.map((name) => name + " accepted");
  const rejected = manifest.sdkRejected.map((name) => name + " rejected");
  write("mcp", [
    ...manifest.tools.map((name) => name + " rejection"),
    "janosik_whoami success upstream",
  ]);
  write("sdk", [...accepted, ...rejected]);
  assert.deepEqual(run("mcp"), { status: 0, gaps: [] });
  write("sdk", [...accepted.slice(1), ...rejected]);
  assert.deepEqual(run("mcp"), {
    status: 1,
    gaps: ["Missing application case / " + accepted[0]],
  });
});

test("one real request cannot substitute for application-level pairs", (t) => {
  const { write, run } = fixture(t);
  write("requests-smoke", ["POST auth/register accepted"]);
  write(
    "http",
    Object.keys(manifest.routes).flatMap((key) => [
      key,
      "probe " + key + " rejected",
    ]),
  );
  const { status, gaps } = run("http");
  assert.equal(status, 1);
  assert.ok(gaps.includes("Missing probe / probe GET admin/auth/me accepted"));
  assert.ok(gaps.includes("Missing probe / browser.network receipt"));
  assert.ok(gaps.includes("No successful request / GET health"));
  assert.ok(!gaps.includes("No successful request / POST share/:token"));
  write(
    "http",
    Object.keys(manifest.routes).flatMap((key) => [
      key,
      "probe " + key + " accepted",
    ]),
  );
  const failed = run("http");
  assert.ok(failed.gaps.includes("No rejected request / GET health/ready"));
  assert.ok(
    failed.gaps.includes("No rejected request / POST admin/auth/logout"),
  );
  assert.ok(!failed.gaps.includes("No rejected request / GET health"));
  assert.ok(gaps.includes("Missing application case / POST boards accepted"));
  assert.ok(
    gaps.includes(
      "Missing application case / POST boards/:id/commands rejected",
    ),
  );
  assert.ok(
    !gaps.includes("Missing application case / POST auth/register accepted"),
  );
});

test("every command needs both an actual change and a rejected attempt", (t) => {
  const { write, run } = fixture(t);
  const pairs = manifest.actions.flatMap((type) => [
    "command " + type + " changed",
    "command " + type + " rejected",
  ]);
  // Fill all unrelated route and probe requirements so removing a single
  // command observation must change the process exit status on its own.
  write(
    "requests-smoke",
    Object.keys(manifest.routes).flatMap((key) => [
      key + " accepted",
      key + " rejected",
    ]),
  );
  write("http", []);
  const prefix = "Missing probe / ";
  const unrelated = run("http")
    .gaps.filter(
      (gap) => gap.startsWith(prefix) && !gap.startsWith(prefix + "command "),
    )
    .map((gap) => gap.slice(prefix.length));
  write("http", [...unrelated, ...pairs]);
  assert.deepEqual(run("http"), { status: 0, gaps: [] });
  for (const removed of [
    "command ADD_CARD changed",
    "command UPDATE_CARD rejected",
  ]) {
    write("http", [...unrelated, ...pairs.filter((key) => key !== removed)]);
    assert.deepEqual(run("http"), { status: 1, gaps: [prefix + removed] });
  }
});

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(
  new URL("./check-release-version.mjs", import.meta.url),
);

function check({
  version = "0.1.1",
  lockVersion = version,
  rootVersion = version,
  tag = "",
  workspaceVersion = version,
  lockUiVersion = version,
  sdkVersion = workspaceVersion,
  liteVersion = version,
  mcpVersion = version,
  registryVersion = mcpVersion,
  descriptorVersion = mcpVersion,
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "janosik-release-version-"));
  try {
    const workspaces = [
      "brand",
      "backend",
      "ui",
      "shared",
      "sdk",
      "video",
      "e2e",
      "mcp",
    ];
    mkdirSync(join(cwd, "src-tauri"));
    writeFileSync(
      join(cwd, "src-tauri/tauri.conf.json"),
      JSON.stringify({ version: liteVersion }),
    );
    const packages = { "": { version: rootVersion } };
    for (const dir of workspaces) {
      const name = "@janosik/" + dir;
      const ver =
        dir === "mcp"
          ? mcpVersion
          : dir === "sdk"
            ? sdkVersion
            : workspaceVersion;
      mkdirSync(join(cwd, dir));
      writeFileSync(
        join(cwd, dir, "package.json"),
        JSON.stringify({ name, version: ver }),
      );
      packages[dir] = { version: dir === "ui" ? lockUiVersion : ver };
    }
    writeFileSync(
      join(cwd, "mcp/server.json"),
      JSON.stringify({
        version: registryVersion,
        packages: [
          {
            registryType: "npm",
            identifier: "@janosik/mcp",
            version: descriptorVersion,
          },
        ],
      }),
    );
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ version, workspaces }),
    );
    writeFileSync(
      join(cwd, "package-lock.json"),
      JSON.stringify({
        version: lockVersion,
        packages,
      }),
    );
    return spawnSync(process.execPath, [script], {
      cwd,
      env: { ...process.env, RELEASE_TAG: tag },
      encoding: "utf8",
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("accepts matching stable and prerelease tags and untagged builds", () => {
  assert.equal(check().status, 0);
  assert.equal(check({ tag: "v0.1.1" }).status, 0);
  assert.equal(check({ version: "0.2.0-rc.1", tag: "v0.2.0-rc.1" }).status, 0);
});

test("rejects a release tag that disagrees with the product version", () => {
  const result = check({ tag: "v0.1.2" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match package.json/);
});

test("rejects a lockfile that disagrees with the product version", () => {
  for (const overrides of [
    { lockVersion: "0.1.0" },
    { rootVersion: "0.1.0" },
  ]) {
    const result = check(overrides);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /package-lock.json versions must match/);
  }
});

test("rejects invalid product versions", () => {
  for (const version of [
    "not-a-version",
    "00.1.1",
    "1.1",
    "1.2.3-",
    "1.2.3-rc.",
    "1.2.3+build",
    "1.2.3-rc.01",
  ]) {
    assert.notEqual(check({ version }).status, 0, version);
  }
  assert.notEqual(check({ mcpVersion: "1.0.0-01" }).status, 0);
  assert.equal(check({ version: "0.0.0-01alpha.0.beta-2" }).status, 0);
});

test("rejects a matching MCP registry and package on the wrong release", () => {
  const result = check({ mcpVersion: "0.1.0" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mcp workspace/i);
});

test("rejects a Lite version that differs from the product", () => {
  const result = check({ liteVersion: "0.1.0" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Lite version/);
});

test("checks each package and the MCP registry descriptor", () => {
  for (const mismatched of [
    { workspaceVersion: "1.2.3" },
    { lockUiVersion: "9.9.9" },
    { sdkVersion: "9.9.9" },
    { registryVersion: "1.2.4" },
    { descriptorVersion: "1.2.2" },
    { version: "1.2.3-rc..4" },
    { version: "0.1.1-01" },
  ]) {
    assert.notEqual(check(mismatched).status, 0, JSON.stringify(mismatched));
  }
  assert.equal(check({ version: "0.9.0-beta.5" }).status, 0);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { copyInput } from "../consumer/copy-input.mjs";

const root = resolve(import.meta.dirname, "../..");
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const peers = [
  "react",
  "react-dom",
  "react-router-dom",
  "react-i18next",
  "i18next",
];

function run(cwd, script, ...args) {
  execFileSync(process.execPath, [script, ...args], {
    cwd,
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
    stdio: "inherit",
  });
}

export async function buildConsumer(dir, archive, version) {
  const lock = await read(join(root, "package-lock.json"));
  const versions = (names) =>
    Object.fromEntries(
      names.map((name) => [
        name,
        lock.packages["node_modules/" + name].version,
      ]),
    );
  const manifest = {
    name: "ui-consumer",
    type: "module",
    private: true,
    dependencies: { "@janosik/ui": "file:ui.tgz", ...versions(peers) },
    devDependencies: versions([
      "@types/node",
      "@types/react",
      "@types/react-dom",
      "typescript",
      "vite",
    ]),
  };
  for (const file of [
    "src/main.tsx",
    "src/ProbePanel.tsx",
    "src/ProbeSettings.tsx",
    "src/ProbeUser.tsx",
    "src/ProbeUserList.tsx",
    "tsconfig.json",
    "vite.config.ts",
  ]) {
    await copyInput(
      join(import.meta.dirname, "fixture", file),
      join(dir, file),
    );
  }
  await copyInput(archive, join(dir, "ui.tgz"));
  await copyInput(
    join(root, "package-lock.json"),
    join(dir, "package-lock.json"),
  );
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
  const flags = [
    "--prefer-offline",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
  ];
  run(
    dir,
    process.env.npm_execpath,
    "install",
    "--package-lock-only",
    ...flags,
  );
  const { packages } = await read(join(dir, "package-lock.json"));
  const installed = packages["node_modules/@janosik/ui"];
  assert.equal(installed.resolved, "file:ui.tgz");
  assert.equal(installed.version, version);
  assert.ok(installed.integrity);
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    assert.ok(path.startsWith("node_modules/") && !entry.link, path);
    assert.doesNotMatch(path, /@janosik\/(shared|brand)/);
  }
  for (const dependency of [...peers, "react-router"]) {
    const matches = Object.keys(packages).filter((path) =>
      path.endsWith("node_modules/" + dependency),
    );
    assert.deepEqual(matches, ["node_modules/" + dependency]);
  }
  run(dir, process.env.npm_execpath, "ci", ...flags);
  const modules = join(dir, "node_modules");
  await copyFile(
    join(modules, "@janosik/ui/index.html"),
    join(dir, "index.html"),
  );
  run(dir, join(modules, "typescript/bin/tsc"));
  run(dir, join(modules, "vite/bin/vite.js"), "build", "--logLevel", "warn");
  assert.equal((await read(join(dir, "dist/version.json"))).version, version);
}

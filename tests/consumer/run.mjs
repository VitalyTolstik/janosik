import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { glob, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { copyInput } from "./copy-input.mjs";

const root = resolve(import.meta.dirname, "../..");
const read = async (file) => JSON.parse(await readFile(file, "utf8"));

async function prepare(directory, kit) {
  const product = await read(join(root, "package.json"));
  const lock = await read(join(root, "package-lock.json"));
  const version = (name) => lock.packages["node_modules/" + name].version;
  const manifest = {
    name: "runtime-consumer",
    private: true,
    dependencies: {
      "@janosik/runtime": "file:runtime.tgz",
      "@janosik/sdk": "file:sdk.tgz",
      "@prisma/client": version("@prisma/client"),
    },
    devDependencies: {
      argon2: version("argon2"),
      typescript: version("typescript"),
      "@types/node": version("@types/node"),
    },
    overrides: product.overrides,
  };
  await writeFile(join(directory, "package.json"), JSON.stringify(manifest));
  const lockfile = join(directory, "package-lock.json");
  await copyInput(join(root, "package-lock.json"), lockfile);
  for (const archive of ["sdk.tgz", "runtime.tgz"]) {
    await copyInput(
      join(kit ? kit.archives : join(root, ".artifacts/runtime"), archive),
      join(directory, archive),
    );
  }
  // npm prunes the workspace graph and pins both freshly built archives.
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      "install",
      "--package-lock-only",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefer-offline",
    ],
    {
      cwd: directory,
      stdio: "inherit",
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    },
  );
  const consumer = await read(lockfile);
  const known = new Set(
    Object.values(lock.packages)
      .map((pkg) => pkg.integrity)
      .filter(Boolean),
  );
  for (const [path, entry] of Object.entries(consumer.packages)) {
    if (!path) continue;
    assert.ok(path.startsWith("node_modules/") && !entry.link, path);
    if (
      path === "node_modules/@janosik/runtime" ||
      path === "node_modules/@janosik/sdk"
    ) {
      assert.equal(
        entry.resolved,
        manifest.dependencies[path.slice("node_modules/".length)],
      );
      assert.equal(entry.version, kit ? kit.version : product.version);
      assert.ok(entry.integrity);
    } else {
      assert.ok(
        !path.includes("node_modules/@janosik/"),
        "Unexpected Janosik dependency: " + path,
      );
      assert.ok(
        known.has(entry.integrity),
        "Dependency outside product lock: " + path,
      );
    }
  }
  for (const name of [
    "@nestjs/core",
    "@nestjs/common",
    "@prisma/client",
    "prisma",
  ]) {
    const installs = Object.keys(consumer.packages).filter((path) =>
      path.endsWith("node_modules/" + name),
    );
    assert.deepEqual(installs, ["node_modules/" + name]);
  }
  // Keep developer files and any local Prisma configuration out of the image.
  for (const file of [
    "Dockerfile",
    "compose.yaml",
    "fixture/board.ts",
    "fixture/contract.test.ts",
    "fixture/policy.ts",
    "fixture/tsconfig.json",
  ]) {
    await copyInput(join(import.meta.dirname, file), join(directory, file));
  }
  const prisma = join(kit ? kit.ops : root, "backend/prisma");
  const inputs = [
    "schema.prisma",
    "migrations/migration_lock.toml",
    "migrations/*/migration.sql",
  ];
  for await (const file of glob(inputs, { cwd: prisma })) {
    await copyInput(join(prisma, file), join(directory, "prisma", file));
  }
  if (kit) {
    const fixtures = join(import.meta.dirname, "../kit");
    await copyInput(
      join(fixtures, "compose.yaml"),
      join(directory, "kit.yaml"),
    );
    await copyInput(
      join(fixtures, "operations.mjs"),
      join(directory, "fixture/operations.mjs"),
    );
    for (const input of [
      "backend/scripts/admin-cli.cjs",
      "log-journal/*.mjs",
      "shared/src/journal-*.json",
    ]) {
      for await (const file of glob(input, { cwd: kit.ops })) {
        await copyInput(join(kit.ops, file), join(directory, "fixture", file));
      }
    }
  }
}

export async function runConsumer(kit) {
  const directory = await mkdtemp(join(tmpdir(), "janosik-consumer-"));
  const project = "consumer-" + randomUUID();
  const files = ["-f", "compose.yaml"];
  if (kit) files.push("-f", "kit.yaml");
  const compose = (...args) =>
    execFileSync("docker", ["compose", ...files, "-p", project, ...args], {
      cwd: directory,
      stdio: "inherit",
    });

  try {
    assert.ok(
      !directory.startsWith(root + sep),
      "Use a temporary directory outside the repository",
    );
    await prepare(directory, kit);
    try {
      compose("up", "--build", "--exit-code-from", "consumer");
    } finally {
      compose("down", "--volumes", "--rmi", "local");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) await runConsumer();

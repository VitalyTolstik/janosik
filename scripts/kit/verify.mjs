import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { require } from "tsx/cjs/api";
import product from "../../package.json" with { type: "json" };
import { extractOps, readArchive } from "./archive.mjs";
import { checkContent } from "./content.mjs";
import { describeSchema } from "./ops.mjs";
import { validatePackage } from "./packages.mjs";

const { capabilities } = require("../../sdk/src/capabilities.ts", import.meta
  .url);
const names = ["ops.tar", "runtime.tgz", "sdk.tgz", "ui.tgz"];
const platforms = { x64: "linux/amd64", arm64: "linux/arm64" };

function platform() {
  if (process.platform !== "linux" || !platforms[process.arch]) {
    throw new Error(
      "Use Node 24 on Linux amd64 or arm64 to build and consume a kit.",
    );
  }
  return platforms[process.arch];
}

async function readFileChecked(directory, name, limit) {
  const file = join(directory, name);
  const info = await lstat(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size === 0 ||
    info.size > limit
  )
    throw new Error("Expected a bounded ordinary file: " + name);
  return readFile(file);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Derive metadata from inspected files without importing any packaged code. */
export async function inspectKit(directory, revision, expected) {
  if (typeof revision !== "string" || !/^[0-9a-f]{40}$/u.test(revision)) {
    throw new Error("Expected the full Git commit ID");
  }
  const artifacts = {};
  let ops, server;
  for (const name of names) {
    const bytes = await readFileChecked(directory, name, 32 * 1024 * 1024);
    const digest = sha256(bytes);
    if (
      expected !== undefined &&
      expected?.artifacts?.[name]?.sha256 !== digest
    )
      throw new Error("Artifact digest mismatch: " + name);
    const files = await readArchive(bytes, name.endsWith(".tgz"));
    checkContent(files);
    if (name === "ops.tar") {
      ops = files;
    } else {
      validatePackage(name.split(".")[0], files, product.version);
      if (name === "runtime.tgz")
        server = JSON.parse(files.get("package/package.json"));
    }
    artifacts[name] = {
      sha256: digest,
      bytes: bytes.length,
      files: files.size,
    };
  }
  const prisma = server.dependencies.prisma;
  if (prisma !== server.dependencies["@prisma/client"])
    throw new Error("Prisma CLI and client versions differ");
  const manifest = {
    format: 1,
    packerVersion: "1.0.0",
    version: product.version,
    revision,
    platform: platform(),
    contracts: {
      sdk: capabilities.protocol,
      runtime: capabilities.protocol,
      ui: 1,
      ops: 1,
    },
    capabilities,
    dependencies: { prisma, nest: server.dependencies["@nestjs/core"] },
    database: describeSchema(ops),
    artifacts,
  };
  return { manifest, ops };
}

/** Verify an unsigned local candidate. Authenticate a distribution separately before use. */
export async function verifyKit(path, { extractTo, revision } = {}) {
  const directory = resolve(path);
  if (
    (await realpath(directory)) !== directory ||
    !isDeepStrictEqual((await readdir(directory)).sort(), [
      "manifest.json",
      ...names,
    ])
  ) {
    throw new Error("Unexpected kit directory or file list");
  }
  const declared = JSON.parse(
    await readFileChecked(directory, "manifest.json", 16384),
  );
  const { manifest, ops } = await inspectKit(
    directory,
    revision ?? declared.revision,
    declared,
  );
  if (!isDeepStrictEqual(declared, manifest)) {
    throw new Error("Kit metadata, contract or digest mismatch");
  }
  if (extractTo) await extractOps(ops, extractTo);
  return manifest;
}

if (import.meta.main) {
  const [, , path = ".artifacts/kit", revision] = process.argv;
  const manifest = await verifyKit(path, { revision });
  console.log(
    "Verified Janosik",
    manifest.version,
    manifest.revision,
    manifest.platform,
  );
}

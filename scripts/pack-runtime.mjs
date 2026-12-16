import { execFileSync } from "node:child_process";
import {
  copyFile,
  glob,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { replaceTscAliasPaths } from "tsc-alias";
import { verifyPackage } from "./verify-runtime.mjs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const destination = join(root, ".artifacts/runtime");
const readManifest = async (path) =>
  JSON.parse(await readFile(join(root, path), "utf8"));

function runNode(script, args, cwd) {
  execFileSync(process.execPath, [script, ...args], { cwd, stdio: "inherit" });
}

function compile(workspace, config, output) {
  const cwd = join(root, workspace);
  runNode(
    require.resolve("typescript/bin/tsc"),
    [
      "--project",
      config,
      "--outDir",
      output,
      "--declaration",
      "--sourceMap",
      "false",
    ],
    cwd,
  );
}

async function pack(stage, name, entry, metadata) {
  const folder = join(stage, name);
  const manifest = {
    ...metadata,
    name: `@janosik/${name}`,
    private: true,
    type: "commonjs",
    main: `./dist/${entry}.js`,
    types: `./dist/${entry}.d.ts`,
    exports: {
      ".": { types: `./dist/${entry}.d.ts`, default: `./dist/${entry}.js` },
    },
    files: ["dist"],
  };
  verifyPackage(folder, manifest);
  await writeFile(
    join(folder, "package.json"),
    JSON.stringify(manifest, null, 2),
  );
  await copyFile(join(root, "LICENSE"), join(folder, "LICENSE"));
  const result = execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      "pack",
      "--json",
      "--ignore-scripts",
      "--workspaces=false",
    ],
    { cwd: folder, encoding: "utf8" },
  );
  const [archive] = JSON.parse(result);
  await rename(join(folder, archive.filename), join(stage, name + ".tgz"));
}

async function build(stage) {
  const sdk = await readManifest("sdk/package.json");
  const server = await readManifest("backend/package.json");
  compile("sdk", "tsconfig.json", join(stage, "sdk/dist"));
  await pack(stage, "sdk", "index", {
    version: sdk.version,
    license: sdk.license,
  });

  const dist = join(stage, "runtime/dist");
  compile("backend", "tsconfig.build.json", dist);
  await replaceTscAliasPaths({
    configFile: resolve(root, "backend/tsconfig.build.json"),
    outDir: dist,
  });

  // Keep the public declaration independent of private implementation types.
  for await (const path of glob("**/*.d.ts", { cwd: dist })) {
    if (path !== "runtime.d.ts") await rm(join(dist, path));
  }
  await rm(join(dist, "main.js"));
  await rm(join(dist, "scripts"), { recursive: true, force: true });
  // Used only by the issue key backfill script, outside the server entry point.
  await rm(join(dist, "cards/backfill-cli-args.js"));

  // Shared is compiled into the runtime. Never resolve a workspace from npm.
  const { packages } = await readManifest("package-lock.json");
  const dependencies = {};
  for (const name of [...Object.keys(server.dependencies), "express"]) {
    if (name === "@janosik/shared") continue;
    const pkg =
      packages["backend/node_modules/" + name] ??
      packages["node_modules/" + name];
    if (!pkg?.version) throw new Error(`Missing runtime dependency: ${name}`);
    dependencies[name] = pkg.version;
  }
  await pack(stage, "runtime", "runtime", {
    version: server.version,
    license: server.license,
    engines: server.engines,
    dependencies,
    peerDependencies: { "@janosik/sdk": sdk.version },
  });
}

if (!process.env.npm_execpath) throw new Error("Run npm run pack:runtime.");
await mkdir(destination, { recursive: true });
const stage = await mkdtemp(join(destination, "build-"));
try {
  await build(stage);
  for (const file of ["sdk.tgz", "runtime.tgz"]) {
    await rename(join(stage, file), join(destination, file));
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}

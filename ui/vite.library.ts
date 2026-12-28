import { execFileSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, normalizePath, type Plugin } from "vite";

import pkg from "./package.json" with { type: "json" };
import { peers } from "./vite/library-plugin.ts";
import {
  fillLibraryLicenseNotices,
  libraryLicensePath,
} from "./vite/library-license.ts";

const root = import.meta.dirname;
const destination = resolve(root, "../.artifacts/runtime");
const require = createRequire(import.meta.url);
// The CommonJS shim requires React. Let the final browser build resolve that
// dependency together with the host's React instead of emitting a runtime require.
const shim = "use-sync-external-store";
const external = [...peers, shim];

/** Check the actual chunk graph before publishing a usable archive. */
const verifyBundle: Plugin = {
  name: "janosik:verify-ui",
  generateBundle(_options, bundle) {
    const modules = Object.values(bundle).flatMap((chunk) =>
      chunk.type === "chunk"
        ? Object.keys(chunk.modules).map(normalizePath)
        : [],
    );
    // Shared contributes runtime code. Brand contributes CSS tokens, which
    // are verified through computed styles in the clean browser consumer.
    const shared = normalizePath(resolve(root, "../shared/src")) + "/";
    if (!modules.some((id) => id.startsWith(shared))) {
      this.error("Missing bundled workspace: shared");
    }
    for (const name of [...peers, "react-router"]) {
      if (modules.some((id) => id.includes(`/node_modules/${name}/`))) {
        this.error(`The host must supply a single instance of ${name}`);
      }
    }
  },
};

async function pack(stage: string, npm: string) {
  const dir = join(stage, "ui");
  const types = join(stage, "types");
  const dist = join(dir, "dist");
  const plugin = join(dir, "vite");

  execFileSync(
    process.execPath,
    [
      require.resolve("typescript/bin/tsc"),
      "-p",
      "tsconfig.library.json",
      "--outDir",
      types,
    ],
    { cwd: root, stdio: "inherit" },
  );

  // Bundle shared and brand from the same revision. Keep context owners as
  // peers so that a host component sees the router and locale of this app.
  await build({
    root,
    configFile: false,
    // A package must not bake the builder's VITE_API_URL or .env into
    // the consumer. Use the core client's same-origin /api/v1 default.
    envDir: false,
    envPrefix: [],
    publicDir: false,
    base: "./",
    plugins: [react(), tailwindcss(), verifyBundle],
    resolve: {
      alias: {
        "@": join(root, "src"),
        "@janosik/brand": resolve(root, "../brand/src"),
        "@janosik/shared": resolve(root, "../shared/src"),
      },
    },
    build: {
      outDir: dist,
      emptyOutDir: false,
      assetsDir: "",
      license: { fileName: libraryLicensePath },
      lib: {
        entry: {
          index: join(root, "src/library.ts"),
          admin: join(root, "src/admin/library.ts"),
        },
        formats: ["es"],
        fileName: (_format, name) => name + ".js",
        cssFileName: "style",
      },
      rolldownOptions: {
        external: (id) =>
          external.some((name) => id === name || id.startsWith(name + "/")),
      },
    },
  });
  const license = join(dist, libraryLicensePath);
  const generatedLicense = await readFile(license, "utf8");
  const completedLicense = await fillLibraryLicenseNotices(generatedLicense);
  if (completedLicense !== generatedLicense) {
    await writeFile(license, completedLicense);
  }

  await build({
    root,
    configFile: false,
    envDir: false,
    envPrefix: [],
    publicDir: false,
    build: {
      target: "node24",
      outDir: plugin,
      emptyOutDir: false,
      lib: {
        entry: join(root, "vite/library-plugin.ts"),
        formats: ["es"],
        fileName: () => "index.js",
      },
      rolldownOptions: { external: [/^node:/] },
    },
  });

  // Only public declarations cross the package boundary.
  await mkdir(join(dist, "extensions"));
  await mkdir(join(dist, "admin"));
  await mkdir(join(dist, "components/ui"), { recursive: true });
  for (const [source, target] of [
    ["src/mount-app.d.ts", "dist/index.d.ts"],
    ["src/extensions/contract.d.ts", "dist/extensions/contract.d.ts"],
    ["src/admin/library.d.ts", "dist/admin/library.d.ts"],
    [
      "src/components/ui/number-stepper.d.ts",
      "dist/components/ui/number-stepper.d.ts",
    ],
    ["vite/library-plugin.d.ts", "vite/index.d.ts"],
  ]) {
    await copyFile(join(types, "ui", source), join(dir, target));
  }
  await copyFile(join(root, "src/pwa/sw.js"), join(plugin, "sw.js"));
  await copyFile(join(root, "index.html"), join(dir, "index.html"));
  await cp(join(root, "public"), join(dir, "public"), { recursive: true });
  await copyFile(resolve(root, "../LICENSE"), join(dir, "LICENSE"));
  await copyFile(
    join(
      require.resolve("@fontsource/space-grotesk/package.json"),
      "../LICENSE",
    ),
    join(dir, "LICENSE-font"),
  );

  const manifest = {
    name: pkg.name,
    version: pkg.version,
    license: pkg.license,
    private: true,
    type: "module",
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./admin": {
        types: "./dist/admin/library.d.ts",
        import: "./dist/admin.js",
      },
      "./style.css": "./dist/style.css",
      "./index.html": "./index.html",
      "./vite": { types: "./vite/index.d.ts", import: "./vite/index.js" },
    },
    dependencies: { [shim]: require(shim + "/package.json").version },
    peerDependencies: {
      ...Object.fromEntries(
        peers.map((name) => [name, pkg.dependencies[name]]),
      ),
      vite: pkg.devDependencies.vite,
    },
  };
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
  const result = execFileSync(
    process.execPath,
    [npm, "pack", "--json", "--ignore-scripts", "--workspaces=false"],
    { cwd: dir, encoding: "utf8" },
  );
  const [{ filename }] = JSON.parse(result);
  await rename(join(dir, filename), join(destination, "ui.tgz"));
}

if (!process.env.npm_execpath)
  throw new Error("Run npm run pack:library -w ui.");
await mkdir(destination, { recursive: true });
const stage = await mkdtemp(join(destination, "ui-"));
try {
  await pack(stage, process.env.npm_execpath);
} finally {
  await rm(stage, { recursive: true, force: true });
}

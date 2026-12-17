import { isBuiltin } from "node:module";
import { posix as path } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";

const uiAssets = [
  "LICENSE-font",
  "dist/.vite/license.md",
  "dist/style.css",
  "dist/space-grotesk-500.woff2",
  "dist/space-grotesk-700.woff2",
  "index.html",
  "public/favicon.ico",
  "public/icon.svg",
  "public/icons/icon-192.png",
  "public/icons/icon-512.png",
  "public/icons/maskable-512.png",
  "public/manifest.webmanifest",
];

const uiExports = {
  ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
  "./admin": { types: "./dist/admin/library.d.ts", import: "./dist/admin.js" },
  "./style.css": "./dist/style.css",
  "./index.html": "./index.html",
  "./vite": { types: "./vite/index.d.ts", import: "./vite/index.js" },
};

const sdkModules = [
  "index",
  "capabilities",
  "direct-operations",
  "write-intent",
];
const uiPeers = [
  "i18next",
  "react",
  "react-dom",
  "react-i18next",
  "react-router-dom",
  "vite",
];

// The v1 verifier is portable. It has no access to the producer's checkout.
// Keep the runtime allowlist explicit, including CLI and framework peers.
const runtimePackages = [
  "@bull-board/api",
  "@bull-board/express",
  "@bull-board/nestjs",
  "@bull-board/ui",
  "@nestjs/bullmq",
  "@nestjs/common",
  "@nestjs/core",
  "@nestjs/jwt",
  "@nestjs/passport",
  "@nestjs/platform-express",
  "@nestjs/throttler",
  "@prisma/client",
  "@types/multer",
  "argon2",
  "bullmq",
  "class-transformer",
  "class-validator",
  "cookie-parser",
  "dotenv",
  "envalid",
  "express",
  "ffmpeg-static",
  "helmet",
  "ioredis",
  "multer",
  "nodemailer",
  "passport",
  "passport-jwt",
  "prisma",
  "reflect-metadata",
  "rxjs",
];

function versions(actual, names, peer = false) {
  const pattern = peer ? /^\^\d+\.\d+\.\d+$/ : /^\d+\.\d+\.\d+$/;
  const expected = {};
  for (const name of names) {
    const value = actual?.[name];
    if (typeof value !== "string" || !pattern.test(value))
      throw new Error(
        "Missing or invalid package manifest dependency: " + name,
      );
    expected[name] = value;
  }
  return expected;
}

function checkManifest(kind, actual, version) {
  const expected = {
    name: "@janosik/" + kind,
    version,
    private: true,
    license: "AGPL-3.0-or-later",
  };
  if (kind === "ui") {
    expected.type = "module";
    expected.exports = uiExports;
    expected.dependencies = versions(actual.dependencies, [
      "use-sync-external-store",
    ]);
    expected.peerDependencies = versions(
      actual.peerDependencies,
      uiPeers,
      true,
    );
  } else {
    const entry = kind === "runtime" ? "./dist/runtime" : "./dist/index";
    expected.type = "commonjs";
    expected.main = entry + ".js";
    expected.types = entry + ".d.ts";
    expected.files = ["dist"];
    expected.exports = {
      ".": { types: expected.types, default: expected.main },
    };
    if (kind === "runtime") {
      expected.engines = { node: ">=22.17" };
      expected.dependencies = versions(actual.dependencies, runtimePackages);
      expected.peerDependencies = { "@janosik/sdk": version };
    }
  }
  if (!isDeepStrictEqual(expected, actual))
    throw new Error("Unexpected " + kind + " package manifest");
}

function packageFiles(kind) {
  const fixed = ["package.json", "LICENSE"];
  if (kind === "sdk") {
    for (const name of sdkModules) {
      fixed.push("dist/" + name + ".js", "dist/" + name + ".d.ts");
    }
  } else if (kind === "ui") {
    fixed.push(
      ...uiAssets,
      "dist/index.js",
      "dist/index.d.ts",
      "dist/admin.js",
      "dist/admin/library.d.ts",
      "dist/components/ui/number-stepper.d.ts",
      "dist/extensions/contract.d.ts",
      "vite/index.js",
      "vite/index.d.ts",
      "vite/sw.js",
    );
  } else {
    fixed.push(
      "dist/runtime.js",
      "dist/runtime.d.ts",
      "dist/shared/journal-facts.json",
      "dist/shared/journal-http.json",
    );
  }
  return new Set(fixed.map((name) => "package/" + name));
}

const excluded = new Set([
  "main",
  "scripts",
  "node_modules",
  "src",
  "test",
  "tests",
  "__tests__",
  "spec",
  "fixtures",
  "__mocks__",
]);

function generatedModule(kind, file) {
  if (kind === "ui") return /^package\/dist\/[\w-]+-[\w-]{8}\.js$/.test(file);
  if (
    kind !== "runtime" ||
    !file.startsWith("package/dist/") ||
    !file.endsWith(".js")
  )
    return false;
  return file
    .split(/[./]/)
    .every((part) => /^[\w-]+$/.test(part) && !excluded.has(part));
}

// Parse imports without loading any code from the archive or resolving files
// against the verifier's own node_modules.
function imports(file, bytes) {
  const source = ts.createSourceFile(
    file,
    bytes.toString("utf8"),
    ts.ScriptTarget.Latest,
  );
  if (
    (source.isDeclarationFile && !ts.isExternalModule(source)) ||
    source.parseDiagnostics.length ||
    source.referencedFiles.length ||
    source.typeReferenceDirectives.length ||
    source.libReferenceDirectives.length
  )
    throw new Error("Invalid package module or external reference in " + file);
  const names = new Set();
  function record(node) {
    if (!node || !ts.isStringLiteralLike(node))
      throw new Error("Non-literal module reference in " + file);
    names.add(node.text);
  }
  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier
    )
      record(node.moduleSpecifier);
    if (ts.isExternalModuleReference(node)) record(node.expression);
    if (ts.isImportTypeNode(node)) record(node.argument.literal);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    )
      record(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return names;
}

// A public declaration may mention only host-facing types.
const publicTypes = new Set([
  "@janosik/sdk",
  "@nestjs/common",
  "react",
  "vite",
]);

function resolveImport(file, name, entries, dependencies) {
  const declaration = file.endsWith(".d.ts");
  if (!name.startsWith(".")) {
    if (declaration && !publicTypes.has(name))
      throw new Error("Private type dependency in " + file);
    if (!declaration && isBuiltin(name)) return;
    if (dependencies.has(name)) return;
    // The SDK exposes its root only. Third-party packages also export subpaths.
    const pkg = name
      .split("/")
      .slice(0, name.startsWith("@") ? 2 : 1)
      .join("/");
    if (
      pkg !== "@janosik/sdk" &&
      dependencies.has(pkg) &&
      !name.split("/").includes("..")
    )
      return;
    throw new Error("Undeclared package import in " + file);
  }
  const resolved = path.join(path.dirname(file), name);
  if (resolved.startsWith("package/dist/")) {
    if (declaration) {
      const types =
        (resolved.endsWith(".js") ? resolved.slice(0, -3) : resolved) + ".d.ts";
      if (entries.has(types)) return types;
    } else {
      for (const candidate of [
        resolved,
        resolved + ".js",
        resolved + "/index.js",
      ]) {
        if (
          entries.has(candidate) &&
          (candidate.endsWith(".js") || candidate.endsWith(".json"))
        )
          return candidate;
      }
    }
  }
  throw new Error("Unresolved package import in " + file);
}

/** Check the complete, regular-file inventory before installing any archive. */
export function validatePackage(kind, entries, version) {
  if (!["sdk", "runtime", "ui"].includes(kind))
    throw new Error("Unknown package");
  const required = packageFiles(kind);
  for (const [file, data] of entries) {
    if (!required.has(file) && !generatedModule(kind, file))
      throw new Error("Unexpected package file: " + file);
    if (!Buffer.isBuffer(data) || !data.length)
      throw new Error("Invalid package payload: " + file);
  }
  for (const file of required) {
    if (!entries.has(file)) throw new Error("Missing " + file);
  }

  const manifest = JSON.parse(
    entries.get("package/package.json").toString("utf8"),
  );
  checkManifest(kind, manifest, version);
  const dependencies = new Set(
    Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }),
  );
  const reachable = new Set();
  for (const target of Object.values(manifest.exports)) {
    if (typeof target === "object") {
      for (const value of Object.values(target))
        reachable.add("package/" + value.slice(2));
    }
  }
  // The host's service worker is copied by Vite. Type-only SDK modules
  // produce empty CommonJS companions that the SDK entry does not import.
  if (kind === "ui") reachable.add("package/vite/sw.js");
  if (kind === "sdk") {
    reachable.add("package/dist/write-intent.js");
    reachable.add("package/dist/direct-operations.js");
  }
  for (const file of reachable) {
    if (file.endsWith(".json")) continue;
    for (const name of imports(file, entries.get(file))) {
      const target = resolveImport(file, name, entries, dependencies);
      if (target) reachable.add(target);
    }
  }
  for (const file of entries.keys()) {
    if (!reachable.has(file) && (file.endsWith(".js") || file.endsWith(".ts")))
      throw new Error("Unexpected unreachable module: " + file);
  }
}

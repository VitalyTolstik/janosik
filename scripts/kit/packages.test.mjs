import assert from "node:assert/strict";
import { test } from "node:test";

import backend from "../../backend/package.json" with { type: "json" };
import { validatePackage } from "./packages.mjs";

const version = "1.0.1";
const entry = { types: "./dist/index.d.ts", default: "./dist/index.js" };

function sdk(overrides = {}) {
  const pkg = {
    name: "@janosik/sdk",
    version,
    private: true,
    type: "commonjs",
    license: "AGPL-3.0-or-later",
    main: entry.default,
    types: entry.types,
    files: ["dist"],
    exports: { ".": entry },
    ...overrides,
  };
  const entries = new Map([
    ["package/package.json", Buffer.from(JSON.stringify(pkg))],
    ["package/LICENSE", Buffer.from("AGPL-3.0-or-later")],
    [
      "package/dist/index.js",
      Buffer.from('exports.capabilities = require("./capabilities");'),
    ],
    [
      "package/dist/index.d.ts",
      Buffer.from(
        'export * from "./capabilities"; export * from "./write-intent";',
      ),
    ],
    [
      "package/dist/capabilities.d.ts",
      Buffer.from("export declare const capabilities: object;"),
    ],
    ["package/dist/capabilities.js", Buffer.from("exports.capabilities = {};")],
    [
      "package/dist/write-intent.d.ts",
      Buffer.from('export type { DirectIntent } from "./direct-operations";'),
    ],
    [
      "package/dist/direct-operations.d.ts",
      Buffer.from("export type DirectIntent = string;"),
    ],
  ]);
  for (const stub of ["write-intent", "direct-operations"]) {
    entries.set("package/dist/" + stub + ".js", Buffer.from('"use strict";'));
  }
  return entries;
}

test("the public contract can be checked in memory without executing package code", () => {
  const files = sdk();
  files.set(
    "package/dist/capabilities.js",
    Buffer.from('throw new Error("never execute a package");'),
  );
  validatePackage("sdk", files, version);
});

test("rejects extra manifest keys, version drift and unpublished entry points", () => {
  for (const change of [
    { scripts: { postinstall: "unexpected" } },
    { version: "1.0.0" },
    { private: false },
    { name: "@janosik/runtime" },
    { exports: { ".": entry, "./internal": entry } },
    { types: "../dist/index.d.ts" },
    { dependencies: { "@janosik/shared": "workspace:*" } },
  ])
    assert.throws(
      () => validatePackage("sdk", sdk(change), version),
      /manifest/,
    );
});

test("rejects missing files, unlisted declarations, sources, tests, maps and unrelated modules", () => {
  for (const path of [
    "dist/debug.d.ts",
    "dist/debug.js",
    "dist/tests/index.js",
    "src/index.ts",
    "dist/index.js.map",
    ".npmrc",
    "LICENSE.bak",
    "README.md",
  ]) {
    const files = sdk();
    files.set("package/" + path, Buffer.from("unexpected"));
    assert.throws(() => validatePackage("sdk", files, version), /Unexpected/);
  }
  const files = sdk();
  files.delete("package/LICENSE");
  assert.throws(() => validatePackage("sdk", files, version), /LICENSE/);
});

test("rejects unresolved and external declaration references", () => {
  for (const source of [
    'export * from "./missing";',
    'export type T = import("@janosik/shared").Card;',
    'import T = require("../../private"); export {T};',
    '/// <reference path="../../src/hidden.d.ts" />',
    'export * from "/home/build/private";',
    'export * from "C:\\\\work\\\\sdk";',
    "export type Invalid = ;",
  ]) {
    const files = sdk();
    files.set("package/dist/direct-operations.d.ts", Buffer.from(source));
    assert.throws(
      () => validatePackage("sdk", files, version),
      /direct-operations/,
    );
  }
});

test("rejects unresolved, dynamic and undeclared JavaScript imports", () => {
  for (const source of [
    'require("./missing");',
    'require("unknown");',
    "require(name);",
    'import("../outside.js");',
    'import("@janosik/shared");',
  ]) {
    const files = sdk();
    files.set("package/dist/capabilities.js", Buffer.from(source));
    assert.throws(() => validatePackage("sdk", files, version), /capabilities/);
  }
});

function runtime() {
  const dependencies = { ...backend.dependencies, express: "5.2.1" };
  delete dependencies["@janosik/shared"];
  for (const name of Object.keys(dependencies)) dependencies[name] = "1.0.0";
  const main = "./dist/runtime.js";
  const types = "./dist/runtime.d.ts";
  const pkg = {
    name: "@janosik/runtime",
    version,
    license: "AGPL-3.0-or-later",
    private: true,
    type: "commonjs",
    engines: backend.engines,
    dependencies,
    peerDependencies: { "@janosik/sdk": version },
    files: ["dist"],
    main,
    types,
    exports: { ".": { types, default: main } },
  };
  return new Map([
    ["package/package.json", Buffer.from(JSON.stringify(pkg))],
    ["package/LICENSE", Buffer.from("AGPL-3.0-or-later")],
    ["package/dist/runtime.js", Buffer.from('require("./bootstrap");')],
    ["package/dist/bootstrap.js", Buffer.from('require("@nestjs/common");')],
    [
      "package/dist/runtime.d.ts",
      Buffer.from('export type { WritePolicy } from "@janosik/sdk";'),
    ],
    ["package/dist/shared/journal-http.json", Buffer.from("{}")],
    ["package/dist/shared/journal-facts.json", Buffer.from("{}")],
  ]);
}

test("the runtime must exclude CLI helpers, test artifacts and implementation types", () => {
  validatePackage("runtime", runtime(), version);
  for (const file of [
    "cards/backfill-cli-args.js",
    "bootstrap.test.js",
    "scripts/cli.js",
  ]) {
    const files = runtime();
    files.set("package/dist/" + file, Buffer.from("module.exports = {};"));
    assert.throws(
      () => validatePackage("runtime", files, version),
      /Unexpected/,
    );
  }
  const files = runtime();
  files.set(
    "package/dist/runtime.d.ts",
    Buffer.from('export type { Prisma } from "@prisma/client";'),
  );
  assert.throws(
    () => validatePackage("runtime", files, version),
    /Private type/,
  );
});

test("runtime dependencies cannot point to a local checkout", () => {
  const files = runtime();
  const pkg = JSON.parse(files.get("package/package.json"));
  pkg.dependencies.prisma = "file:../prisma";
  files.set("package/package.json", Buffer.from(JSON.stringify(pkg)));
  assert.throws(() => validatePackage("runtime", files, version), /dependency/);
});

test("the browser package cannot include arbitrary public files or private declaration trees", () => {
  for (const path of [
    "public/debug.js",
    "public/icons/upload.png",
    "dist/assets/user.json",
    "dist/index.js.map",
    "dist/internal.d.ts",
    "dist/components/ui/input.d.ts",
    "dist/component.spec.js",
    "vite/library-plugin.ts",
  ]) {
    const files = new Map([["package/" + path, Buffer.from("unexpected")]]);
    assert.throws(
      () => validatePackage("ui", files, version),
      /Unexpected package file/,
    );
  }
});

test("the browser package accepts the public NumberStepper declaration and resolves its re-export", () => {
  const manifest = {
    name: "@janosik/ui",
    version,
    license: "AGPL-3.0-or-later",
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
    dependencies: { "use-sync-external-store": "1.0.0" },
    peerDependencies: {
      i18next: "^1.0.0",
      react: "^1.0.0",
      "react-dom": "^1.0.0",
      "react-i18next": "^1.0.0",
      "react-router-dom": "^1.0.0",
      vite: "^1.0.0",
    },
  };
  const files = new Map(
    [
      "LICENSE",
      "LICENSE-font",
      "index.html",
      "dist/.vite/license.md",
      "dist/style.css",
      "dist/space-grotesk-500.woff2",
      "dist/space-grotesk-700.woff2",
      "public/favicon.ico",
      "public/icon.svg",
      "public/manifest.webmanifest",
      "public/icons/icon-192.png",
      "public/icons/icon-512.png",
      "public/icons/maskable-512.png",
      "dist/index.js",
      "dist/index.d.ts",
      "dist/admin.js",
      "dist/extensions/contract.d.ts",
      "vite/index.js",
      "vite/index.d.ts",
      "vite/sw.js",
    ].map((file) => ["package/" + file, Buffer.from("export {};")]),
  );
  files.set("package/package.json", Buffer.from(JSON.stringify(manifest)));
  files.set(
    "package/dist/index.d.ts",
    Buffer.from('export * from "./extensions/contract";'),
  );
  files.set(
    "package/dist/admin/library.d.ts",
    Buffer.from(
      'export { NumberStepper } from "../components/ui/number-stepper.js";',
    ),
  );
  const declaration = "package/dist/components/ui/number-stepper.d.ts";
  files.set(
    declaration,
    Buffer.from(
      'import type { ReactElement } from "react"; export declare function NumberStepper(): ReactElement;',
    ),
  );
  validatePackage("ui", files, version);
  files.delete(declaration);
  assert.throws(() => validatePackage("ui", files, version), /number-stepper/);
});

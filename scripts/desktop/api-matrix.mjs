// Read the reviewed Desktop scope from the document. Derive the remaining
// columns from the Web and Rust sources and the real renderer transport.
import assert from "node:assert/strict";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { buildSync } from "esbuild";
import ts from "typescript";
import { parse } from "yaml";

const doc = "docs/desktop-api.md";
const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const methods = /^(get|post|patch|put|delete)$/i;
const key = (method, path) =>
  method.toUpperCase() + " " + path.replace(/:\w+|\{[^}]+\}/g, "{}");

function nest() {
  const routes = new Set();
  function paths(node, name) {
    const call = ts
      .getDecorators(node)
      ?.map((d) => d.expression)
      .find((c) => ts.isCallExpression(c) && c.expression.getText() === name);
    if (!call) return [];
    const arg = call.arguments[0];
    if (!arg) return [""];
    return (ts.isArrayLiteralExpression(arg) ? arg.elements : [arg]).map(
      (value) => {
        assert(ts.isStringLiteralLike(value), value.getText());
        return value.text;
      },
    );
  }
  for (const file of globSync("backend/src/**/*.controller.ts")) {
    const root = ts.createSourceFile(
      file,
      read(file),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const node of root.statements.filter(ts.isClassDeclaration)) {
      for (const base of paths(node, "Controller")) {
        for (const member of node.members.filter(ts.isMethodDeclaration)) {
          for (const method of ["Get", "Post", "Put", "Patch", "Delete"]) {
            for (const path of paths(member, method)) {
              const id = key(
                method,
                "/" + [base, path].filter(Boolean).join("/"),
              );
              assert(!routes.has(id), "Duplicate Nest route " + id);
              routes.add(id);
            }
          }
        }
      }
    }
  }
  return routes;
}

function openapi() {
  const spec = parse(read("contracts/openapi.yaml"));
  const operations = new Map();
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!methods.test(method)) continue;
      const auth =
        (operation.security ?? spec.security)
          .flatMap((rule) => Object.keys(rule))
          .map(
            (name) =>
              ({ browserSession: "UI", personalApiToken: "PAT" })[name] ?? name,
          )
          .join(" + ") || "public";
      const statuses = Object.keys(operation.responses).join(", ");
      operations.set(
        key(method, path),
        [operation.operationId, auth, statuses].join(" · "),
      );
    }
  }
  return operations;
}

// Follow the mounted routers only. A route in a test or an unused module
// must never count as a supported operation. Extract chained method routers.
function axum() {
  const root = "src-tauri/src/api/";
  const routes = new Map();
  function visit(file, fn) {
    const src = read(root + file);
    const start = src.indexOf("fn " + fn + "(");
    assert(start >= 0, "No router entry in " + file);
    const code = src
      .slice(start, src.indexOf("\n}", start))
      .replace(/\/\/[^\n]*/g, "");
    const dir = file.substring(0, file.lastIndexOf("/") + 1);
    for (const [, name] of code.matchAll(/(\w+)::routes\(\)/g)) {
      const path = dir + name;
      visit(
        globSync(root + path + ".rs").length ? path + ".rs" : path + "/mod.rs",
        "routes",
      );
    }
    const matches = [...code.matchAll(/\.route\(\s*"\/api\/v1([^"]+)"\s*,/g)];
    assert.equal(
      matches.length,
      [...code.matchAll(/\.route\(/g)].length,
      "Check new Axum syntax in " + file,
    );
    for (const [i, match] of matches.entries()) {
      const endpoints = code.slice(
        match.index + match[0].length,
        matches[i + 1]?.index,
      );
      const verbs = [
        ...endpoints.matchAll(
          /\b(get|post|put|patch|delete)\(|MethodFilter::(\w+)/g,
        ),
      ].map((m) => m[1] ?? m[2]);
      if (file === "sessions.rs" && /\broute\(\w+\)/.test(endpoints)) {
        assert(/fn route\([\s\S]*?\bpost\(/.test(src));
        verbs.push("post");
      }
      assert(verbs.length > 0, match[0]);
      for (const method of verbs) {
        const id = key(method, match[1]);
        assert(!routes.has(id), "Duplicate Axum route " + id);
        routes.set(id, file);
      }
    }
  }
  visit("mod.rs", "rest_routes");
  // These literal routes disambiguate a valid card named "by-key".
  for (const verb of ["GET context", "POST move", "POST claim"]) {
    const [method, action] = verb.split(" ");
    assert(routes.delete(method + " /boards/{}/cards/by-key/" + action));
    assert(routes.has(method + " /boards/{}/cards/{}/" + action));
  }
  return routes;
}

async function renderer(rows) {
  const built = buildSync({
    entryPoints: ["ui/src/desktop/transport.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    alias: { "@": "./ui/src" },
    define: { "import.meta.env.MODE": '"desktop"' },
  });
  const original = globalThis.fetch;
  const allowed = new Set();
  // No listener or network. A route is allowed only if it actually reaches
  // fetch, with the selected loopback origin and the desktop protections.
  let called = false;
  globalThis.fetch = async (url, options) => {
    called = true;
    assert.equal(new URL(url).origin, "http://127.0.0.1:3847");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(
      options.headers.get("Authorization"),
      "Bearer " + "a".repeat(32),
    );
    return new Response(null, { status: 204 });
  };
  let release;
  try {
    const { clientFetch, bindSession } = await import(
      "data:text/javascript;base64," +
        Buffer.from(built.outputFiles[0].contents).toString("base64")
    );
    release = bindSession({ port: 3847, accessToken: "a".repeat(32) });
    for (const { method, path, id } of rows) {
      const concrete = path
        .replaceAll("{issueKey}", "JAN-001")
        .replaceAll("{itemType}", "cards")
        .replace(/\{[^}]+\}/g, "example");
      const query = path.endsWith("/search")
        ? "?q=example"
        : path.startsWith("/boards/") && path.endsWith("/events")
          ? "?since=0&client=example&presence=0"
          : "";
      called = false;
      try {
        await clientFetch("/api/v1" + concrete + query, { method });
        assert(called, id);
        allowed.add(id);
      } catch (error) {
        if (called || error.message !== "Unavailable local route") throw error;
      }
    }
  } finally {
    release?.();
    globalThis.fetch = original;
  }
  return allowed;
}

const source = read(doc);
assert.deepEqual(
  [...source.matchAll(/^\| (\d\d) P[012] [^|\n]+ \|/gm)].map(([, id]) =>
    Number(id),
  ),
  Array.from({ length: 19 }, (_, i) => i + 1),
  "Reconcile the 19 review controls",
);
const rows = [
  ...source.matchAll(
    /^\| (GET|POST|DELETE|PUT|PATCH) \| `([^`]+)` \| (REST|SSE|LOCAL|DESKTOP|OFF) \|.*$/gm,
  ),
].map(([line, method, path, profile]) => ({
  line,
  method,
  path,
  profile,
  id: key(method, path),
}));
const ids = new Set(rows.map((r) => r.id));
const webIds = new Set(
  rows.filter((r) => r.profile !== "DESKTOP").map((r) => r.id),
);
const web = nest();
const contract = openapi();
const local = axum();
const ui = await renderer(rows);
const webMounted = [...local.keys()].filter((id) => webIds.has(id)).length;
assert.equal(contract.size, 116, "Reconcile the documented OpenAPI coverage");
assert(
  source.includes("mounts **" + local.size + "**") &&
    source.includes("permits **" + ui.size + "**") &&
    source.includes(
      "**" + (92 - webMounted) + "** target operations are missing",
    ),
  "Review the summary and missing operation groups before refreshing",
);
for (const [profile, count] of Object.entries({
  REST: 86,
  SSE: 2,
  LOCAL: 4,
  DESKTOP: 2,
  OFF: 149,
})) {
  assert.equal(
    rows.filter((row) => row.profile === profile).length,
    count,
    "Reconcile " + profile + " scope",
  );
}
assert.equal(ids.size, rows.length, "Duplicate documented operations");
assert.deepEqual(
  web,
  webIds,
  "Reconcile Nest changes with the reviewed method/path pairs",
);
for (const id of contract.keys())
  assert(webIds.has(id), "Unclassified OpenAPI route " + id);
for (const id of local.keys()) assert(ids.has(id), "Unclassified route " + id);
let updated = source;
for (const { line, method, path, profile, id } of rows) {
  if (profile === "OFF")
    assert(!local.has(id) && !ui.has(id), "Disabled route reachable: " + id);
  if (profile === "DESKTOP")
    assert(
      local.has(id) && ui.has(id),
      "Desktop-only route unavailable: " + id,
    );
  if (ui.has(id))
    assert(
      local.has(id),
      "Renderer dispatches an unsupported operation: " + id,
    );
  const fields = [
    method,
    "`" + path + "`",
    profile,
    profile === "DESKTOP" ? "Desktop only" : (contract.get(id) ?? "Nest"),
  ];
  if (profile !== "OFF")
    fields.push(local.get(id) ?? "missing", ui.has(id) ? "yes" : "no");
  updated = updated.replace(line, "| " + fields.join(" | ") + " |");
}
if (process.argv.includes("--write")) writeFileSync(doc, updated);
else if (updated !== source) {
  const actual = updated.split("\n");
  const stale = source.split("\n").filter((line, i) => line !== actual[i]);
  throw new Error(
    "Review route drift and refresh with --write:\n" + stale.join("\n"),
  );
}
console.log(
  "Desktop API:",
  web.size,
  "Nest operations,",
  contract.size,
  "OpenAPI,",
  local.size,
  "mounted,",
  ui.size,
  "renderer-allowed, 149 OFF blocked",
);

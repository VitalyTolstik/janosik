import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const version = pkg.version;

// The product allows SemVer prereleases. Build metadata cannot be
// part of an image tag. Validate each identifier once, including numeric zeroes.
function validRelease(value) {
  if (typeof value !== "string") return false;
  const dash = value.indexOf("-");
  const core = dash < 0 ? value : value.slice(0, dash);
  const fields = core.split(".");
  if (
    fields.length !== 3 ||
    !fields.every((part) => /^(?:0|[1-9][0-9]*)$/.test(part))
  )
    return false;
  if (dash < 0) return true;
  return value
    .slice(dash + 1)
    .split(".")
    .every((part) => /^[0-9A-Za-z-]+$/.test(part) && !/^0[0-9]+$/.test(part));
}

if (!validRelease(version)) {
  throw new Error("Root package.json must have a valid release version.");
}
if (lock.version !== version || lock.packages?.[""]?.version !== version) {
  throw new Error("Root package-lock.json versions must match package.json.");
}
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
if (read("src-tauri/tauri.conf.json").version !== version) {
  throw new Error("Lite version must match the root package.json version.");
}
const mcp = read("mcp/package.json");
const registry = read("mcp/server.json");
const descriptor = registry.packages?.find(
  (item) => item.registryType === "npm" && item.identifier === mcp.name,
);
if (registry.version !== mcp.version || descriptor?.version !== mcp.version) {
  throw new Error("MCP package and registry versions must agree.");
}
const workspaces = new Set(pkg.workspaces);
for (const expected of [
  "ui",
  "backend",
  "shared",
  "sdk",
  "brand",
  "video",
  "e2e",
  "mcp",
]) {
  if (!workspaces.has(expected))
    throw new Error("Missing required workspace " + expected);
}
for (const name of workspaces) {
  if (
    read(name + "/package.json").version !== version ||
    lock.packages[name]?.version !== version
  ) {
    throw new Error(
      name + " workspace and lockfile must both match " + version,
    );
  }
}
const tag = process.env.RELEASE_TAG;
if (tag && tag !== `v${version}`) {
  throw new Error(
    `Release tag ${tag} does not match package.json version ${version}.`,
  );
}
console.log(`Release version verified: ${version}${tag ? ` (${tag})` : ""}`);

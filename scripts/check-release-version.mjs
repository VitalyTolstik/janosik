import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const version = pkg.version;
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

if (typeof version !== "string" || !versionPattern.test(version)) {
  throw new Error("Root package.json must have a valid release version.");
}
if (lock.version !== version || lock.packages?.[""]?.version !== version) {
  throw new Error("Root package-lock.json versions must match package.json.");
}
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const mcp = read("mcp/package.json");
const registry = read("mcp/server.json");
const descriptor = registry.packages?.find(
  (item) => item.registryType === "npm" && item.identifier === mcp.name,
);
if (
  typeof mcp.version !== "string" ||
  !versionPattern.test(mcp.version) ||
  registry.version !== mcp.version ||
  descriptor?.version !== mcp.version
) {
  throw new Error("MCP package and registry versions must agree.");
}
const workspaces = new Set(pkg.workspaces);
for (const expected of [
  "ui",
  "backend",
  "shared",
  "brand",
  "video",
  "e2e",
  "mcp",
]) {
  if (!workspaces.has(expected))
    throw new Error("Missing required workspace " + expected);
}
for (const name of workspaces) {
  const expected = name === "mcp" ? mcp.version : version;
  if (
    read(name + "/package.json").version !== expected ||
    lock.packages[name]?.version !== expected
  ) {
    throw new Error(
      name + " workspace and lockfile must both match " + expected,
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

import { deepStrictEqual } from "node:assert";
import { readFileSync } from "node:fs";

export function documentedTools() {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const start = readme.indexOf("## Tools");
  const end = readme.indexOf("## Common flows");
  const names = readme.slice(start, end).match(/janosik_[a-z0-9_]+/g);
  if (start === -1 || end <= start || !names?.length) {
    throw new Error("README tool catalog section is missing");
  }
  return [...new Set(names)];
}

export function assertToolCatalog(tools) {
  deepStrictEqual(
    tools.map(({ name }) => name).sort(),
    documentedTools().sort(),
  );
}

import { readFileSync } from "node:fs";

// Only authored Markdown may take the short lane. Changes to MDX, build
// inputs, config and every unrecognized path use the full pipeline.
const documentation = /^(?:docs|site\/src\/content\/docs)\/.+\.md$/u;

export function isDocsOnly(files) {
  return files.length > 0 && files.every((file) => documentation.test(file));
}

if (import.meta.main) {
  const files = readFileSync(0, "utf8").split("\0");
  if (files.at(-1) === "") files.pop();
  console.log(isDocsOnly(files));
}

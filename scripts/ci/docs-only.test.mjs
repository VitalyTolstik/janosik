import assert from "node:assert/strict";
import test from "node:test";

import { isDocsOnly } from "./docs-only.mjs";

test("selects only authored Markdown under the documentation directories", () => {
  assert.equal(
    isDocsOnly(["docs/SELF-HOSTING.md", "site/src/content/docs/docs/faq.md"]),
    true,
  );
  for (const file of [
    "README.md",
    "docs/build-helper.js",
    "site/src/content/docs/docs/index.mdx",
    "site/src/layouts/BaseLayout.astro",
    "shared/src/api.ts",
    "ui/package.json",
    "package-lock.json",
    ".github/workflows/ci.yml",
  ]) {
    assert.equal(isDocsOnly(["docs/SELF-HOSTING.md", file]), false, file);
  }
  assert.equal(isDocsOnly([]), false);
});

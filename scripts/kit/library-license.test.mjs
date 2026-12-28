import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { fillLibraryLicenseNotices } from "../../ui/vite/library-license.ts";

const intro =
  "# Licenses\n\nThe app bundles dependencies which contain the following licenses:\n";
const entry = (heading, text) =>
  `\n## ${heading}\n${text ? `\n${text}\n` : ""}`;

test("fills each empty Vite entry with the corresponding complete MIT notice", async () => {
  const cases = [
    ["mdast-util-highlight-mark - 1.2.2 (MIT)", "remark-highlight-mark.txt"],
    [
      "micromark-extension-highlight-mark - 1.2.0 (MIT)",
      "remark-highlight-mark.txt",
    ],
    ["react-remove-scroll-bar - 2.3.8 (MIT)", "react-remove-scroll-bar.txt"],
  ];
  const initial = intro + cases.map(([heading]) => entry(heading)).join("");
  const completed = await fillLibraryLicenseNotices(initial);
  const expected = await Promise.all(
    cases.map(async ([heading, name]) => {
      const notice = await readFile(
        new URL(`../../ui/notices/${name}`, import.meta.url),
        "utf8",
      );
      assert.match(notice, /Copyright \(c\)/);
      assert.match(notice, /Permission is hereby granted/);
      assert.match(notice, /THE SOFTWARE IS PROVIDED "AS IS"/);
      return entry(heading, notice.trim());
    }),
  );
  assert.equal(completed, intro + expected.join(""));
  assert.equal(await fillLibraryLicenseNotices(completed), completed);
});

test("preserves existing bodies and ignores other versions and identifiers", async () => {
  const report =
    intro +
    entry(
      "mdast-util-highlight-mark - 1.2.2 (MIT)",
      "## MIT License\n\nUpstream notice",
    ) +
    entry("micromark-extension-highlight-mark - 1.2.0 (ISC)") +
    entry("react-remove-scroll-bar - 2.3.9 (MIT)") +
    entry("other - 1.0.0 (MIT)");
  assert.equal(await fillLibraryLicenseNotices(report), report);
});

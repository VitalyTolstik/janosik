import { readFile } from "node:fs/promises";

export const libraryLicensePath = ".vite/license.md";

const highlightNotice = new URL(
  "../notices/remark-highlight-mark.txt",
  import.meta.url,
);
const notices = new Map([
  ["## mdast-util-highlight-mark - 1.2.2 (MIT)", highlightNotice],
  ["## micromark-extension-highlight-mark - 1.2.0 (MIT)", highlightNotice],
  [
    "## react-remove-scroll-bar - 2.3.8 (MIT)",
    new URL("../notices/react-remove-scroll-bar.txt", import.meta.url),
  ],
]);

/** Keep Vite's entries and supply text only when a pinned notice is missing. */
export async function fillLibraryLicenseNotices(
  report: string,
): Promise<string> {
  const sections = report.split(/(?=^## [^\s]+ - [^\s]+(?: \([^\n]+\))?$)/m);
  const completed = await Promise.all(
    sections.map(async (section) => {
      const headingEnd = section.indexOf("\n");
      if (headingEnd < 0) return section;
      const heading = section.slice(0, headingEnd);
      const body = section.slice(headingEnd + 1);
      const file = notices.get(heading);
      if (!file || body.trim() !== "") return section;
      const notice = (await readFile(file, "utf8")).trim();
      return `${heading}\n\n${notice}\n${body}`;
    }),
  );
  return completed.join("");
}

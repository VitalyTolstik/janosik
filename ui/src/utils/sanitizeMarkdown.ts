import { fromMarkdown } from "mdast-util-from-markdown";

/**
 * MDXEditor's image visitor still handles raw HTML even when the editor
 * suppresses generic HTML processing. Use the same Markdown parser to decide
 * which spans need cleaning. Fenced code, links and comparisons are untouched.
 */
export function sanitizeMarkdownForImport(markdown: string): string {
  const clean = markdown.replaceAll("\u0000", "");
  if (!clean.includes("<")) return clean;

  // Dropping tags can join adjacent Markdown delimiters. If that exposes
  // new HTML, encode all openers rather than making more structural edits.
  const stripped = cleanSpans(clean, false);
  return stripped.includes("<") && stripped !== clean
    ? cleanSpans(stripped, true)
    : stripped;
}

interface Span {
  type: string;
  position?: {
    start: { offset?: number };
    end: { offset?: number };
  };
  children?: Span[];
}

function cleanSpans(source: string, verify: boolean): string {
  const stack: Span[] = [fromMarkdown(source)];
  const output: string[] = [];
  let cursor = 0;
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type !== "html" && (verify || node.type !== "inlineCode")) {
      if (node.children) {
        for (let i = node.children.length - 1; i >= 0; i--) {
          stack.push(node.children[i]!);
        }
      }
      continue;
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (verify || start == null || end == null)
      return source.replaceAll("<", "&lt;");
    const fragment = source.slice(start, end);
    output.push(source.slice(cursor, start));
    output.push(removeTags(fragment, node.type === "inlineCode"));
    cursor = end;
  }
  output.push(source.slice(cursor));
  return output.join("");
}

/** Keep text wrapped by a block tag. A quoted ">" does not end a tag. */
function removeTags(fragment: string, inline: boolean): string {
  const text: string[] = [];
  let cursor = 0;
  while (cursor < fragment.length) {
    const start = fragment.indexOf("<", cursor);
    if (start < 0) break;
    text.push(fragment.slice(cursor, start));
    if (fragment.startsWith("<!--", start)) {
      const end = fragment.indexOf("-->", start + 4);
      if (end < 0 && inline) text.push(fragment.slice(start));
      cursor = end < 0 ? fragment.length : end + 3;
      continue;
    }
    if (!/[a-zA-Z/!?]/.test(fragment[start + 1] ?? "")) {
      text.push("<");
      cursor = start + 1;
      continue;
    }
    let closed = false;
    let quote = "";
    cursor = start + 1;
    while (cursor < fragment.length) {
      const ch = fragment[cursor++];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === ">") {
        closed = true;
        break;
      }
    }
    // A comparison in an inline code span may have no closing angle bracket.
    if (!closed && inline) text.push(fragment.slice(start));
  }
  text.push(fragment.slice(cursor));
  return text.join("");
}

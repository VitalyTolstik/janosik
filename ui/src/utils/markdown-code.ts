import { fromMarkdown } from "mdast-util-from-markdown";

interface CodeRange {
  start: number;
  end: number;
}

interface MarkdownNode {
  type: string;
  position?: {
    start: { offset?: number };
    end: { offset?: number };
  };
  children?: MarkdownNode[];
}

/** Code ranges in source order, using the parser shared with MDXEditor. */
export function markdownCodeRanges(markdown: string): CodeRange[] {
  // Plain prose and URLs bypass Markdown parsing entirely.
  if (!/[`~\t]| {4}/.test(markdown)) return [];

  const ranges: CodeRange[] = [];
  const nodes: MarkdownNode[] = [fromMarkdown(markdown)];
  while (nodes.length > 0) {
    const node = nodes.pop()!;
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) ranges.push({ start, end });
    } else if (node.children) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        nodes.push(node.children[index]!);
      }
    }
  }
  return ranges;
}

/** Lookup for source offsets visited in ascending order, e.g. String.replace. */
export function markdownCodeLookup(
  markdown: string,
): (offset: number) => boolean {
  const ranges = markdownCodeRanges(markdown);
  let index = 0;
  return (offset) => {
    while (ranges[index] && ranges[index]!.end <= offset) index += 1;
    return ranges[index] !== undefined && ranges[index]!.start <= offset;
  };
}

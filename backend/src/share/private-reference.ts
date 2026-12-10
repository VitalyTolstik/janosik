import { PRIVATE_REFERENCE_FRAGMENT } from "@janosik/shared";

const privateDestination =
  /<?https?:\/\/[^\s<>()\\]+\/board\/[^\s<>()?#\\]+\?(?:cardKey|card|epicKey|epic)\\?=[^\s<>()#\\]+#janosik-private-reference>?/;

// The editor can save a generated reference as a link or as pasted text.
// The latter escapes the opening bracket and destination separator and can
// preserve literal brackets in the pasted label.
const markdownReference = new RegExp(
  String.raw`\[(?:\\[^\r\n]|[^[\]\\\r\n])*\]\(${privateDestination.source}\)`,
  "g",
);
const pastedReference = new RegExp(
  String.raw`\\\[(?:\\[^\r\n]|[^\\\r\n])*?\]\\\(${privateDestination.source}\\?\)`,
  "g",
);

export function stripPrivateReferences(markdown: string): string {
  if (!markdown.includes(PRIVATE_REFERENCE_FRAGMENT)) return markdown;
  const text = markdown
    .replace(markdownReference, "…")
    .replace(pastedReference, "…");
  // A modified or malformed link can leave the destination recognizable
  // without a reliable label boundary. Keep the whole field private then.
  return text.includes(PRIVATE_REFERENCE_FRAGMENT) ? "…" : text;
}

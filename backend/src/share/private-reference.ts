import {
  PASTED_PRIVATE_MARKDOWN_REFERENCE,
  PRIVATE_MARKDOWN_REFERENCE,
  PRIVATE_REFERENCE_FRAGMENT,
} from "@janosik/shared";

export function stripPrivateReferences(markdown: string): string {
  if (!markdown.includes(PRIVATE_REFERENCE_FRAGMENT)) return markdown;
  const text = markdown
    .replace(PRIVATE_MARKDOWN_REFERENCE, "…")
    .replace(PASTED_PRIVATE_MARKDOWN_REFERENCE, "…");
  // A modified or malformed link can leave the destination recognizable
  // without a reliable label boundary. Keep the whole field private then.
  return text.includes(PRIVATE_REFERENCE_FRAGMENT) ? "…" : text;
}

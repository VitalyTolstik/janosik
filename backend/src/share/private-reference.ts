// The editor emits one inline Markdown link with an escaped label and a
// percent-encoded destination when inserting an authenticated reference.
const privateReference =
  /(?<!!)\[(?:\\[^\r\n]|[^[\]\\\r\n])*\]\((?:<)?https?:\/\/[^\s<>()]+\/board\/[^\s<>()?#]+\?(?:cardKey|card|epicKey|epic)=[^\s<>()#]+#janosik-private-reference(?:>)?\)/g;

export function stripPrivateReferences(markdown: string): string {
  return markdown.replace(privateReference, "…");
}

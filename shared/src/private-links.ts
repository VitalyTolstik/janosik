export const CARD_KEY_PARAM = "cardKey";
export const PRIVATE_REFERENCE_FRAGMENT = "#janosik-private-reference";

export function privateCardParams(
  cardId: string,
  issueKey?: string,
): URLSearchParams {
  return issueKey
    ? new URLSearchParams({ [CARD_KEY_PARAM]: issueKey })
    : new URLSearchParams({ card: cardId });
}

export function privateCardPath(
  boardId: string,
  cardId: string,
  issueKey?: string,
): string {
  return (
    "/board/" +
    encodeURIComponent(boardId) +
    "?" +
    privateCardParams(cardId, issueKey)
  );
}

const privateDestination =
  /<?https?:\/\/[^\s<>()\\]+\/board\/[^\s<>()?#\\]+\?(?:cardKey|card|epicKey|epic)\\?=[^\s<>()#\\]+#janosik-private-reference>?/;

// The editor can save a generated reference as a link or as pasted text.
// The latter escapes the opening bracket and destination separator and can
// preserve legacy double-escaped brackets in the pasted label. A plain
// closing bracket or the next pasted opener ends a candidate label.
export const PRIVATE_MARKDOWN_REFERENCE = new RegExp(
  String.raw`\[(?:\\[^\r\n]|[^[\]\\\r\n])*\]\(${privateDestination.source}\)`,
  "g",
);
export const PASTED_PRIVATE_MARKDOWN_REFERENCE = new RegExp(
  String.raw`(?<!\\)\\\[(?:\\\\\\\[|\\\\\]|\\[^[\r\n]|[^\]\\\r\n])*?\]\\\(${privateDestination.source}\\?\)`,
  "g",
);

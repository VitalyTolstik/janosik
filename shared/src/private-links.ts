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

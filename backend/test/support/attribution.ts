import type { Board, Card } from "@janosik/shared";

/**
 * A board without server-assigned card metadata (TASK-36 / card keys).
 *
 * `Card.lastActorId` is a denormalized column written by the per-action
 * writers from the authenticated actor. `Card.issueKey` is likewise assigned
 * by the server inside the writer (the pure reducer cannot predict the
 * counter), so the contract tests (`aggregate == boardReducer`) compare board
 * content with both fields stripped and assert attribution/keys explicitly in
 * their dedicated suites. Nothing else is removed — writer drift on every
 * other field still fails the byte-equality.
 */
export function stripAttribution(board: Board): Board {
  const cards = Object.fromEntries(
    Object.entries(board.cards).map(([id, card]) => {
      const rest: Card = { ...card };
      delete rest.lastActorId;
      delete rest.issueKey;
      return [id, rest];
    }),
  );
  return { ...board, cards };
}

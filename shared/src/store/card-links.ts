import type { Board, CardLinkType } from "../types/kanban";
import { CARD_LINK_TYPES } from "../types/kanban";
import { workflowDoneColumnIds } from "../workflow";

/**
 * The card-link invariants (TASK-46), in one place.
 *
 * A `CardLink` row is directional and lives on its source card. Three rules
 * govern it, and all three used to be re-implemented per consumer — the
 * reducer, the UI picker and the server's command guards each carried their
 * own copy of the same depth-first search. They are exported from here
 * instead, so a change to the rule cannot land on two of the three.
 *
 * The rules:
 * - a link row names a type the app knows (`isCardLinkType`);
 * - an unordered pair holds at most one link, whatever the direction or
 *   type (`linkPairKey`, `hasLinkedPair`);
 * - `blocks` edges must stay acyclic (`blocksReaches`).
 *
 * Every helper works on a `Board["cards"]` record so the client can call it
 * with local state and the server with a loaded aggregate.
 */

type Cards = Board["cards"];

/** Is `value` one of the link types this version of the app understands? */
export function isCardLinkType(value: unknown): value is CardLinkType {
  return (
    typeof value === "string" &&
    (CARD_LINK_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Canonical key of an unordered card pair — a pair can hold at most one
 * link, regardless of type or which end stores the row.
 */
export function linkPairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Is the unordered pair {a, b} already linked, in either direction and of
 * any type? Dangling rows count: the pair is occupied until the row itself
 * is removed, which is also what the row cap assumes.
 */
export function hasLinkedPair(cards: Cards, a: string, b: string): boolean {
  const key = linkPairKey(a, b);
  for (const card of Object.values(cards)) {
    for (const link of card.links ?? []) {
      if (linkPairKey(card.id, link.targetCardId) === key) return true;
    }
  }
  return false;
}

/**
 * The board fields that decide whether a `blocks` row is still active.
 *
 * A row stops blocking when its source is archived, deleted, unplaced or in
 * a done column; a done source still keeps the row, so moving it back out
 * of Done makes the dependency active again. `doneColumnIds` lets a caller
 * that already computed the effective set pass it through instead of
 * re-reading the workflow.
 */
export interface CardLinkScope {
  /** Present when the caller can also answer "is the source archived?". */
  cards?: Board["cards"];
  columns: readonly { id: string; cardIds: readonly string[] }[];
  workflow?: Board["workflow"];
  doneColumnIds?: readonly string[];
  /**
   * Optional `cardId → columnId` index. Callers that test many sources (a
   * reducer recompute over 12k cards) build it once instead of scanning
   * every column's `cardIds` per card.
   */
  columnByCard?: ReadonlyMap<string, string>;
}

/** One `cardId → columnId` map for a board layout. */
export function cardColumnMap(
  columns: CardLinkScope["columns"],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const column of columns) {
    for (const cardId of column.cardIds) map.set(cardId, column.id);
  }
  return map;
}

/** The column that currently lists `cardId`, if any. */
export function cardColumnId(
  columns: CardLinkScope["columns"],
  cardId: string,
): string | undefined {
  return columns.find((column) => column.cardIds.includes(cardId))?.id;
}

/** Effective done columns for a link scope. */
export function linkScopeDoneColumnIds(scope: CardLinkScope): Set<string> {
  return new Set(scope.doneColumnIds ?? workflowDoneColumnIds(scope));
}

/**
 * Does a `blocks` row held by `sourceCardId` currently block? The source must
 * still exist, be live (not archived) and sit in a column that is not Done.
 * A done source keeps its rows but contributes no active block.
 */
export function isActiveBlocksSource(
  scope: CardLinkScope,
  sourceCardId: string,
  doneColumnIds: ReadonlySet<string> = linkScopeDoneColumnIds(scope),
): boolean {
  const cards = scope.cards;
  const source =
    cards !== undefined && Object.hasOwn(cards, sourceCardId)
      ? cards[sourceCardId]
      : undefined;
  // With a card map, an absent id is a deleted/unknown card, not a blocker.
  if (cards !== undefined && source === undefined) return false;
  if (source?.archivedAt !== undefined) return false;
  const columnId =
    scope.columnByCard?.get(sourceCardId) ??
    cardColumnId(scope.columns, sourceCardId);
  return columnId !== undefined && !doneColumnIds.has(columnId);
}

/**
 * Ids blocked by at least one active incoming `blocks` row.
 *
 * This is the one predicate behind the card badge, the `blocked` filter, the
 * MCP summary and the ready/work list: a source that is archived or in a
 * done column no longer blocks, while the stored row survives for the undo
 * and for the card's "is blocked by" list.
 */
export function blockedCardIds(
  scope: CardLinkScope & { cards: Board["cards"] },
): Set<string> {
  const doneColumnIds = linkScopeDoneColumnIds(scope);
  const indexed: CardLinkScope = {
    ...scope,
    columnByCard: scope.columnByCard ?? cardColumnMap(scope.columns),
  };
  const blocked = new Set<string>();
  for (const source of Object.values(scope.cards)) {
    if (!isActiveBlocksSource(indexed, source.id, doneColumnIds)) continue;
    for (const link of source.links ?? []) {
      if (link.type !== "blocks" || link.targetCardId === source.id) continue;
      if (Object.hasOwn(scope.cards, link.targetCardId)) {
        blocked.add(link.targetCardId);
      }
    }
  }
  // A paged/detail read can carry the complete reverse set without loading
  // every source card. For a loaded source, ask the board columns — its
  // summary may not carry rows, and `fromDone` can be stale after a move.
  for (const target of Object.values(scope.cards)) {
    for (const incoming of target.incomingLinks ?? []) {
      if (incoming.type !== "blocks" || incoming.fromArchived) continue;
      const source = Object.hasOwn(scope.cards, incoming.fromCardId)
        ? scope.cards[incoming.fromCardId]
        : undefined;
      if (source !== undefined) {
        if (isActiveBlocksSource(indexed, source.id, doneColumnIds)) {
          blocked.add(target.id);
        }
      } else if (incoming.fromDone !== true) {
        blocked.add(target.id);
      }
    }
  }
  return blocked;
}

/**
 * Is `goal` reachable from `start` over the existing `blocks` edges (each
 * card's outgoing links of that type)? Depth-first search — adding an edge
 * `start -blocks-> goal` closes a cycle exactly when this answers yes.
 * Deleted targets are skipped: a dangling row is legal and leads nowhere.
 */
export function blocksReaches(
  cards: Cards,
  start: string,
  goal: string,
): boolean {
  if (start === goal) return true;
  const stack = [start];
  const seen = new Set<string>([start]);
  while (stack.length > 0) {
    const current = stack.pop() as string;
    // Own keys only: a target named "constructor" is no card.
    const links = Object.hasOwn(cards, current) ? cards[current].links : [];
    for (const link of links ?? []) {
      if (link.type !== "blocks") continue;
      if (link.targetCardId === goal) return true;
      if (
        !Object.hasOwn(cards, link.targetCardId) ||
        seen.has(link.targetCardId)
      ) {
        continue;
      }
      seen.add(link.targetCardId);
      stack.push(link.targetCardId);
    }
  }
  return false;
}

/**
 * Would adding a link of `linkType` from `fromCardId` to `targetCardId`
 * close a circular `blocks` dependency? The question every consumer really
 * asks — a non-`blocks` type can never close one.
 */
export function wouldCloseBlocksCycle(
  cards: Cards,
  fromCardId: string,
  targetCardId: string,
  linkType: CardLinkType,
): boolean {
  if (linkType !== "blocks") return false;
  return blocksReaches(cards, targetCardId, fromCardId);
}

/**
 * Ids of every card the given one already links with, in either direction.
 * Built in a single pass over the board so callers can test many candidates
 * without rescanning per candidate (the autocomplete's hot path).
 */
export function linkedNeighbourIds(cards: Cards, cardId: string): Set<string> {
  const neighbours = new Set<string>();
  for (const card of Object.values(cards)) {
    for (const link of card.links ?? []) {
      if (card.id === cardId) neighbours.add(link.targetCardId);
      else if (link.targetCardId === cardId) neighbours.add(card.id);
    }
  }
  return neighbours;
}

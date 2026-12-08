/**
 * Read projections (TASK-157, E16). A card description may now be 64k
 * characters, so an agent that only needs ids, status and badges — a swarm
 * scanning a board for work — must be able to skip the heavy per-card payload.
 * `summarizeBoard` returns the same board skeleton with a lean card projection
 * (no description, checklists, links or activity); the description is replaced
 * by a size hint, so the caller still learns a card *has* a document.
 */

import {
  blockedCardIds,
  DEFAULT_CARD_PRIORITY,
  boardEpicProgress,
  type Board,
  type Card,
  type CardPriority,
  type EpicSummary,
  type Label,
} from "@janosik/shared";

/** A card without its document: identity, status and size hints only. */
export interface CardSummary {
  epicId?: string;
  id: string;
  /** Short human key (`JC-001`), when the instance has migrated/backfilled. */
  issueKey?: string;
  title: string;
  columnId: string;
  priority: CardPriority;
  assigneeId: string | null;
  dueDate: number | null;
  claimedBy: string | null;
  leaseUntil: number | null;
  labelIds: string[];
  archived: boolean;
  /** True when the card carries a description (its text is omitted). */
  hasDescription: boolean;
  /** Characters in the description — a size hint without the payload. */
  descriptionChars: number;
  checklist: { done: number; total: number };
  /** True when a live, non-archived card holds a `blocks` link to this one. */
  blocked: boolean;
}

/** A board read without the per-card documents. */
export interface BoardSummary {
  epics?: EpicSummary[];
  id: string;
  title: string;
  columns: Array<{
    id: string;
    title: string;
    cardIds: string[];
    wipLimit?: number;
  }>;
  cards: Record<string, CardSummary>;
  labels: Label[];
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
}

/**
 * A board narrowed for reading: optionally one column, and archived cards
 * only on request. A swarm board quickly outgrows one response, so the
 * reader asks for the slice it needs. Shared by the aggregate and paged
 * board reads so `columnId`/`epicId`/`include_archived` mean the same thing.
 */
export function sliceBoard(
  board: Board,
  columnId: string | undefined,
  includeArchived: boolean,
  epicId?: string,
): Board | null {
  const inEpic = (cardId: string) =>
    epicId === undefined || board.cards[cardId]?.epicId === epicId;
  let columns =
    columnId === undefined
      ? board.columns
      : board.columns.filter((column) => column.id === columnId);
  if (columnId !== undefined && columns.length === 0) return null;
  if (epicId !== undefined) {
    columns = columns.map((column) => ({
      ...column,
      cardIds: column.cardIds.filter(inEpic),
    }));
  }
  const keep = new Set(columns.flatMap((column) => column.cardIds));
  const cards = Object.fromEntries(
    Object.entries(board.cards).filter(([id, card]) =>
      card.archivedAt !== undefined
        ? includeArchived && inEpic(id)
        : keep.has(id),
    ),
  );
  return {
    ...board,
    columns,
    cards,
    ...(epicId === undefined
      ? {}
      : { epics: board.epics?.filter((epic) => epic.id === epicId) }),
  };
}

/**
 * Ids of every card that an active `blocks` link points at (TASK-46). The
 * shared rule ignores archived sources and sources in Done columns, so the
 * MCP summary and its ready/work fallback agree with the server read model.
 */
export function blockedIds(board: Board): Set<string> {
  return blockedCardIds(board);
}

function checklistProgress(card: Card): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const list of card.checklists ?? []) {
    for (const item of list.items) {
      total += 1;
      if (item.done) done += 1;
    }
  }
  return { done, total };
}

/** Project one card; `columnId` is the column the caller read it from. */
export function summarizeCard(
  card: Card,
  columnId: string,
  blocked: Set<string>,
): CardSummary {
  return {
    id: card.id,
    ...(card.issueKey !== undefined ? { issueKey: card.issueKey } : {}),
    title: card.title,
    columnId,
    ...(card.epicId !== undefined ? { epicId: card.epicId } : {}),
    priority: card.priority ?? DEFAULT_CARD_PRIORITY,
    assigneeId: card.assigneeId ?? null,
    dueDate: card.dueDate ?? null,
    claimedBy: card.claimedBy ?? null,
    leaseUntil: card.leaseUntil ?? null,
    labelIds: card.labelIds,
    archived: card.archivedAt !== undefined,
    hasDescription: (card.description?.length ?? 0) > 0,
    descriptionChars: card.description?.length ?? 0,
    checklist: checklistProgress(card),
    blocked: blocked.has(card.id),
  };
}

/** Project a whole board read. */
export function summarizeBoard(
  board: Board,
  progress = boardEpicProgress(board),
  blocked = blockedIds(board),
): BoardSummary {
  const columnOf = new Map<string, string>();
  for (const column of board.columns) {
    for (const cardId of column.cardIds) columnOf.set(cardId, column.id);
  }
  const cards: Record<string, CardSummary> = {};
  for (const [id, card] of Object.entries(board.cards)) {
    cards[id] = summarizeCard(card, columnOf.get(id) ?? "", blocked);
  }
  return {
    id: board.id,
    title: board.title,
    columns: board.columns.map((column) => ({
      id: column.id,
      title: column.title,
      cardIds: column.cardIds,
      ...(column.wipLimit !== undefined ? { wipLimit: column.wipLimit } : {}),
    })),
    cards,
    labels: board.labels,
    ...(board.epics?.length
      ? {
          epics: board.epics.map(({ description: _description, ...epic }) => ({
            ...epic,
            progress: progress.get(epic.id)!,
          })),
        }
      : {}),
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
    ...(board.archivedAt !== undefined ? { archivedAt: board.archivedAt } : {}),
  };
}

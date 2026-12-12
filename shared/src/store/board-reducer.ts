import type {
  Board,
  Card,
  CardActivityEvent,
  CardActivityType,
  CardCover,
  CardLink,
  CardLinkType,
  Checklist,
  ChecklistItem,
  Column,
  ColumnAccentStyle,
  Epic,
  EpicStatus,
  Label,
} from "../types/kanban";
import {
  isColumnAccentStyle,
  LIMITS,
  MAX_CARD_ACTIVITY,
  UNTITLED_CARD_TITLE,
} from "../types/kanban";
import {
  cardColumnId,
  cardColumnMap,
  hasLinkedPair,
  isActiveBlocksSource,
  isCardLinkType,
  linkScopeDoneColumnIds,
  wouldCloseBlocksCycle,
  type CardLinkScope,
} from "./card-links";
import { COVER_COLORS, COVER_GRADIENTS } from "../types/kanban";
import {
  evaluateTransition,
  readBoardWorkflow,
  workflowDoneColumnIds,
} from "../workflow";
import type { BoardWorkflow } from "../workflow";
import { createSeedBoard } from "./seed-data";
import { clampText, clamp } from "../utils/text";
import {
  compareEpics,
  epicDate,
  epicOf,
  MAX_EPIC_POSITION,
  normalizeEpic,
} from "../epics";
import { atWipLimit } from "../utils/column-limits";

/**
 * The card stored under `id`, or `undefined`. Own properties only: cards
 * live in a plain record, so a bare `board.cards["constructor"]` resolves
 * to `Object.prototype.constructor` and a command naming it would "find"
 * a card that does not exist.
 */
export function cardOf(board: Board, id: string): Card | undefined {
  return Object.hasOwn(board.cards, id) ? board.cards[id] : undefined;
}

/**
 * Can a command create a card under `id`? Not over an existing card (that
 * would silently replace somebody else's), and never `__proto__`, which a
 * `record[id] = card` write turns into a prototype swap instead of a key.
 */
function isFreshCardId(board: Board, id: string): boolean {
  return id !== "__proto__" && !Object.hasOwn(board.cards, id);
}

/** Insert a value at `index`, returning a new array (no in-place mutation). */
function insertAt<T>(array: T[], index: number, value: T): T[] {
  return [...array.slice(0, index), value, ...array.slice(index)];
}

/** Do two column lists hold the same cards in the same order? */
function sameCardOrder(before: Column[], after: Column[]): boolean {
  return after.every((col, i) => {
    const previous = before[i].cardIds;
    return (
      col.cardIds.length === previous.length &&
      col.cardIds.every((id, j) => id === previous[j])
    );
  });
}

/**
 * Types whose rapid repeats (per-keystroke edits) collapse into the last
 * event instead of spamming the feed. `moved`/label events are discrete
 * user actions and always append.
 */
const COALESCED_ACTIVITY_TYPES: readonly CardActivityType[] = [
  "renamed",
  "description-changed",
];

/** Window (ms) inside which same-type repeats replace the previous event. */
const ACTIVITY_COALESCE_WINDOW_MS = 2000;

/**
 * What the reducer records, as opposed to what it computes.
 *
 * `withActivity: false` skips the card activity feed: the backend derives
 * card events from the command log and has no `activity` column, so its
 * call of this very reducer must not invent one (§7.4.1). The client keeps
 * the default `true` — it shows the event optimistically.
 */
export interface ReduceOptions {
  withActivity?: boolean;
}

/** Client defaults: the activity feed is on. */
const CLIENT_OPTIONS: ReduceOptions = {};

/** A single activity event's identity — both parts come from the action. */
interface ActivityStamp {
  at: number;
  id: string;
}

/**
 * Identity of the n-th activity event an action appends (append order).
 * Callers pass `activityIds`; the fallback keeps console dispatches and
 * tests deterministic instead of minting an id inside the reducer.
 */
function activityStamp(
  action: BoardScopedAction,
  index: number,
): ActivityStamp {
  return {
    at: action.at,
    id: action.activityIds?.[index] ?? `act-${action.at}-${index}`,
  };
}

/**
 * Return the card with `type` appended to its activity feed (new event at
 * the end, capped to `MAX_CARD_ACTIVITY`). Repeats of a coalesced type
 * within the window update the last event's timestamp instead of adding
 * a row — title/description edits fire per keystroke.
 */
function appendActivity(
  card: Card,
  type: CardActivityType | null,
  action: BoardScopedAction,
  index: number,
  options: ReduceOptions,
  detail?: string,
): Card {
  if (options.withActivity === false) return card;
  // An inverse command rewinds the feed instead of growing it. Idempotent
  // on purpose: a command that appends twice (a title *and* a description
  // change) rewinds to the same feed both times.
  if (action.cardActivity !== undefined) {
    if (action.cardActivity.length === 0) {
      const { activity: _dropped, ...rest } = card;
      return rest as Card;
    }
    return { ...card, activity: [...action.cardActivity] };
  }
  // `null` means "rewind only": the action logs nothing of its own.
  if (type === null) return card;
  const stamp = activityStamp(action, index);
  const { at } = stamp;
  const previous = card.activity ?? [];
  const last = previous[previous.length - 1];
  if (
    last &&
    last.type === type &&
    COALESCED_ACTIVITY_TYPES.includes(type) &&
    at - last.at <= ACTIVITY_COALESCE_WINDOW_MS
  ) {
    return {
      ...card,
      activity: [...previous.slice(0, -1), { ...last, at }],
    };
  }
  const event: CardActivityEvent = {
    id: stamp.id,
    type,
    at,
    actorId: action.actorId ?? null,
  };
  if (detail !== undefined) event.detail = detail;
  return {
    ...card,
    activity: [...previous, event].slice(-MAX_CARD_ACTIVITY),
  };
}

/**
 * A fresh card's first (and only mandatory) activity event, or `undefined`
 * when the caller keeps no feed (`withActivity: false`) — the field is then
 * left off the card entirely rather than set to an empty array.
 */
function createdActivity(
  stamp: ActivityStamp,
  options: ReduceOptions,
  actorId: string | null = null,
): CardActivityEvent[] | undefined {
  if (options.withActivity === false) return undefined;
  return [{ id: stamp.id, type: "created", at: stamp.at, actorId }];
}

/**
 * Pure board reducer — every action returns a new Board without mutating the
 * input, so it is trivially testable. Each action has its own handler; the
 * reducer is just the dispatch point.
 *
 * Multi-board: board-level actions carry an optional `boardId` that selects
 * which board in the `Board[]` state they apply to (defaults to the first
 * one). ADD_BOARD / REMOVE_BOARD / IMPORT_BOARDS operate on the array
 * itself. The URL (`/board/:boardId`) is the source of truth for which
 * board is active; the reducer stays URL-agnostic.
 */

export type BoardState = Board[];

/**
 * Routing plus the deterministic inputs every board-scoped command carries
 * (TASK-21.7a). The reducer reads no clock, generates no id and touches no
 * storage: everything it writes comes out of the action, so the same
 * command replays identically on the client, on the server and inside a
 * property test — and its inverse can be computed from the command alone.
 */
export interface BoardScopedAction {
  /** Id of the board the action applies to; omitted = first board. */
  boardId?: string;
  /** Command clock (ms): every timestamp the reducer writes comes from here. */
  at: number;
  /**
   * Who performed the command (TASK-36). The transport fills it in — the UI
   * stamps its own user id on dispatch, the realtime bridge stamps the
   * server's `actorId` on foreign commands; the server overwrites it with
   * the authenticated user before touching the tables. The reducer only
   * forwards it into the card activity feed; it never trusts it beyond that.
   */
  actorId?: string | null;
  /**
   * Client-generated idempotency key (§7.0). The reducer ignores it; redo
   * re-sends the original command with a fresh one (TASK-21.7d).
   */
  commandId?: string;
  /** Redo of a card or column create/copy requires the original row on the server. */
  redo?: boolean;
  /** Ids for the activity events this command appends, in append order. */
  activityIds?: string[];
  /**
   * Inverse-only override (TASK-21.7d): an undo command writes back the
   * exact `board.updatedAt` its `do` overwrote instead of stamping `at`,
   * so undo returns the board to the state it had, timestamps included.
   * Never set by the UI or by the server.
   */
  boardUpdatedAt?: number;
  /** Inverse-only override: same idea for the touched card's `updatedAt`. */
  cardUpdatedAt?: number;
  /**
   * Set by `invert()`: this command undoes another one (TASK-21.7d).
   *
   * The flag keeps the *local* reducer responsive during an undo, but it is
   * not proof of anything: TASK-180.2 M13 made the server check card,
   * column, label and checklist restores (and MOVE/UNARCHIVE) against
   * current WIP/collection limits. Client undo of
   * `MOVE_CARD`/`UNARCHIVE_CARD` waits for that server answer instead of
   * applying optimistically (M16), and a refusal keeps the undo step.
   *
   * Two structural caps hold even in the reducer: `columnsPerBoard` and
   * `cardsPerColumn`; a restore never overwrites an id that is still on the
   * board. Text clamps still apply: they bound a field, not a collection.
   * Run revert can bypass applicable server restore limits through its
   * internal option. Epic restore requires an existing tombstone and can
   * exceed the epic create limit.
   */
  inverse?: boolean;
  /**
   * Inverse-only: the activity feed of the card this command touches, as
   * it was before the command being undone. Undo takes its own tracks back
   * instead of logging a second, contradictory event — the feed of a card
   * whose rename was undone shows one rename, not two of them saying
   * opposite things. An empty array means the card had no feed at all.
   */
  cardActivity?: CardActivityEvent[];
}

export type BoardScoped<T extends object> = T & BoardScopedAction;

export interface AddColumnAction {
  type: "ADD_COLUMN";
  /** Id of the column this command creates (generated by the caller). */
  newColumnId: string;
  title: string;
}

export interface RenameColumnAction {
  type: "RENAME_COLUMN";
  columnId: string;
  title: string;
}

export interface DeleteColumnAction {
  type: "DELETE_COLUMN";
  columnId: string;
}

export interface RenameBoardAction {
  type: "RENAME_BOARD";
  title: string;
}

export interface AddCardAction {
  type: "ADD_CARD";
  /** Id of the card this command creates (generated by the caller). */
  newCardId: string;
  columnId: string;
  title: string;
  /** Distinct labels on this board, attached in the requested order. */
  labelIds?: string[];
  epicId?: string | null;
  /**
   * Insert position within the column (inline "add between cards").
   * Clamped to [0, count]; omitted appends to the end.
   */
  atIndex?: number;
}

export interface UpdateCardAction {
  type: "UPDATE_CARD";
  cardId: string;
  /** Partial patch — set only the fields that changed. */
  title?: string;
  description?: string;
  /**
   * Live-edit marker: per-keystroke edits from an open editor keep
   * `updatedAt` quiet. The debounced TOUCH_CARD that ends the editing
   * session stamps the final time.
   */
  quiet?: boolean;
}

/**
 * Commit the "last edited" timestamp (`at`) after a burst of quiet live
 * edits — one `updatedAt` per editing session, not one per keystroke.
 */
export interface TouchCardAction {
  type: "TOUCH_CARD";
  cardId: string;
}

export interface DeleteCardAction {
  type: "DELETE_CARD";
  cardId: string;
}

export interface ArchiveCardAction {
  type: "ARCHIVE_CARD";
  cardId: string;
  /**
   * Archive timestamp; defaults to `at`. Set explicitly when the command
   * is the inverse of an unarchive — the card goes back to the archive it
   * came from, with the date it had.
   */
  archivedAt?: number;
  /** Undo of an unarchive may have to restore a different workflow origin. */
  archivedFromColumnId?: string;
}

export interface UnarchiveCardAction {
  type: "UNARCHIVE_CARD";
  cardId: string;
  /** Target column; defaults to the first column of the board. */
  columnId?: string;
  /**
   * Insert position in the target column; omitted appends. Undo of an
   * archive puts the card back where it was, not at the bottom (§3.2).
   */
  index?: number;
}

export interface ArchiveColumnCardsAction {
  type: "ARCHIVE_COLUMN_CARDS";
  columnId: string;
}

export interface RestoreBoardAction {
  type: "RESTORE_BOARD";
  /** Full board snapshot to restore (undo/redo). */
  board: Board;
  /** Which board to restore (defaults to the first board). */
  boardId?: string;
}

export interface ImportBoardsAction {
  type: "IMPORT_BOARDS";
  boards: BoardState;
}

/**
 * Attach/detach a label — absolute, not a toggle: two clients toggling the
 * same label would race each other into the opposite result, and a relative
 * command cannot be inverted without knowing what it did (TASK-21.7b).
 */
export interface SetCardLabelAction {
  type: "SET_CARD_LABEL";
  cardId: string;
  labelId: string;
  /** Target state: `true` attaches the label, `false` detaches it. */
  on: boolean;
  /** Insert position in `labelIds` when attaching; omitted appends. */
  index?: number;
}

export interface AddLabelAction {
  type: "ADD_LABEL";
  /** Full label (id generated by the caller — needed to toggle it right after). */
  label: Label;
}

export interface RenameLabelAction {
  type: "RENAME_LABEL";
  labelId: string;
  name: string;
}

export interface SetLabelColorAction {
  type: "SET_LABEL_COLOR";
  labelId: string;
  color: Label["color"];
}

/**
 * The cards a label sat on, where it sat in each `labelIds` list and — since
 * TASK-183.3 — the card's `updatedAt` before the change.
 *
 * `updatedAt` is optional so an inverse recorded by an older client (before
 * TASK-183.3) still validates: the restore then falls back to its own command
 * stamp instead of failing the undo.
 */
export interface LabelAssignment {
  cardId: string;
  index: number;
  /** Card `updatedAt` before the delete; absent on a pre-183.3 inverse. */
  updatedAt?: number;
}

/** A per-card `updatedAt` an inverse restores for a multi-card command. */
export interface LabelCardStamp {
  cardId: string;
  updatedAt: number;
}

export interface DeleteLabelAction {
  type: "DELETE_LABEL";
  labelId: string;
  /**
   * Inverse-only per-card stamps (TASK-183.3): the cards the label is removed
   * from and the `updatedAt` each had before the restore being undone. A fresh
   * delete omits it and stamps every affected card with the command clock;
   * validation drops it from a non-inverse command so it cannot back-date
   * cards.
   */
  cardStamps?: readonly LabelCardStamp[];
}

export interface AddChecklistAction {
  type: "ADD_CHECKLIST";
  cardId: string;
  /** Id of the checklist this command creates (generated by the caller). */
  newChecklistId: string;
  title: string;
}

export interface RenameChecklistAction {
  type: "RENAME_CHECKLIST";
  cardId: string;
  checklistId: string;
  title: string;
}

export interface DeleteChecklistAction {
  type: "DELETE_CHECKLIST";
  cardId: string;
  checklistId: string;
}

export interface AddChecklistItemAction {
  type: "ADD_CHECKLIST_ITEM";
  cardId: string;
  checklistId: string;
  /** Id of the item this command creates (generated by the caller). */
  newItemId: string;
  text: string;
}

/** Check/uncheck an item — absolute, for the same reason as labels. */
export interface SetChecklistItemDoneAction {
  type: "SET_CHECKLIST_ITEM_DONE";
  cardId: string;
  checklistId: string;
  itemId: string;
  done: boolean;
}

export interface RenameChecklistItemAction {
  type: "RENAME_CHECKLIST_ITEM";
  cardId: string;
  checklistId: string;
  itemId: string;
  text: string;
}

export interface DeleteChecklistItemAction {
  type: "DELETE_CHECKLIST_ITEM";
  cardId: string;
  checklistId: string;
  itemId: string;
}

export interface SetCardDueDateAction {
  type: "SET_CARD_DUE_DATE";
  cardId: string;
  /** Unix timestamp (ms), or `undefined` to clear the due date. */
  dueDate?: number;
}

/** Jira-style priority ladder (TASK-45) — defined in `types/kanban.ts`. */
import { CARD_PRIORITIES, DEFAULT_CARD_PRIORITY } from "../types/kanban";
import type { CardPriority } from "../types/kanban";

export { CARD_PRIORITIES, DEFAULT_CARD_PRIORITY };

export interface SetCardPriorityAction {
  type: "SET_CARD_PRIORITY";
  cardId: string;
  /** The new priority; `undefined` resets to the default ("medium"). */
  priority: CardPriority;
}

/** Jira-style assignee (TASK-49). */
export interface SetCardAssignAction {
  type: "SET_CARD_ASSIGN";
  cardId: string;
  /** The new assignee's user id, or `null` to unassign. */
  assigneeId: string | null;
}

/**
 * Atomic agent claim with a lease (TASK-157). Value-carrying (like
 * `SET_CARD_DUE_DATE`): the claimant and the exact expiry travel in the
 * action, so `invert()` can restore a previous claim verbatim. `claimedBy:
 * null` releases the card. The server clamps the lease and refuses to take a
 * lease another member still holds; the reducer only checks shape.
 */
export interface ClaimCardAction {
  type: "CLAIM_CARD";
  cardId: string;
  /** The claiming user id, or `null` to release the claim. */
  claimedBy: string | null;
  /** Lease expiry (ms), or `null` when releasing. */
  leaseUntil: number | null;
}

/**
 * The card's machine-readable task contract (TASK-157). Each field is
 * independent: omit one to leave it unchanged, pass an empty list to clear it.
 * Values are trimmed, de-blanked and clamped by the reducer.
 */
export interface SetCardTaskSpecAction {
  type: "SET_CARD_TASK_SPEC";
  cardId: string;
  acceptanceCriteria?: string[];
  definitionOfDone?: string[];
}

/** Jira-style card links (TASK-46) — the types live in `types/kanban.ts`. */
export interface AddCardLinkAction {
  type: "ADD_CARD_LINK";
  /** The card the link row is stored on — the source of the relation. */
  cardId: string;
  /** Id of the link row (generated by the caller). */
  linkId: string;
  /** The card on the other end of the relation. */
  targetCardId: string;
  linkType: CardLinkType;
}

/**
 * Remove one link row. `targetCardId`/`linkType` are redundant with the
 * stored row on purpose: the inverse command (re-add) must be computable
 * from the command alone (TASK-21.7b), without the board it applied to.
 */
export interface RemoveCardLinkAction {
  type: "REMOVE_CARD_LINK";
  cardId: string;
  linkId: string;
  targetCardId: string;
  linkType: CardLinkType;
}

export interface SetCardCoverAction {
  type: "SET_CARD_COVER";
  cardId: string;
  /** New cover, or `undefined` to remove it. */
  cover?: CardCover;
}

export interface DuplicateCardAction {
  type: "DUPLICATE_CARD";
  cardId: string;
  /** Id of the copy (generated by the caller). */
  newCardId: string;
  /** Localized title for the copy ("Copy of …"); defaults to the source title. */
  title?: string;
}

export interface DuplicateColumnAction {
  type: "DUPLICATE_COLUMN";
  columnId: string;
  /** Id of the column copy (generated by the caller). */
  newColumnId: string;
  /**
   * Ids for the card copies, positionally matching the source column's
   * `cardIds` — exactly one fresh, unique id per source card, or the
   * command is ignored.
   */
  newCardIds: string[];
  /** Localized title for the copy ("Copy of …"); defaults to the source title. */
  title?: string;
}

export interface MoveCardAction {
  type: "MOVE_CARD";
  cardId: string;
  /**
   * The column the client believes holds the card. The reducer checks it
   * against the board and ignores the command when it is stale.
   */
  fromColumnId: string;
  /**
   * Position the card is leaving (0-based) — informational only. The
   * reducer removes the card by id and `invert()` reads the real position
   * from the board it applied to; a client-supplied index can be stale.
   */
  fromIndex: number;
  toColumnId: string;
  /** Insert position in the destination column (0-based). */
  toIndex: number;
  /** Omitted keeps membership; null clears it. */
  epicId?: string | null;
}

export interface MoveColumnAction {
  type: "MOVE_COLUMN";
  columnId: string;
  /** Current index of the column (0-based). */
  fromIndex: number;
  /** Target index with arrayMove semantics (0-based). */
  toIndex: number;
}

/** Available card-sort criteria for a column. */
export type ColumnSortBy = "createdAt" | "dueDate" | "title" | "priority";

/** Sort a column's cards by a criterion (dragging restores manual order). */
export interface SortColumnAction {
  type: "SORT_COLUMN";
  columnId: string;
  sortBy: ColumnSortBy;
}

/**
 * Set a column's card order outright — the inverse of `SORT_COLUMN` (which
 * is destructive by nature) and of any other reordering. `cardIds` must be
 * a permutation of the column's current ids, or the command is ignored.
 */
export interface SetColumnCardOrderAction {
  type: "SET_COLUMN_CARD_ORDER";
  columnId: string;
  cardIds: string[];
}

/**
 * Put a deleted card back, with its content and its position (TASK-21.7c).
 * The inverse of `DELETE_CARD`; on the backend the same undo becomes
 * "clear `deletedAt`" once cards are soft-deleted (§7.3).
 */
export interface RestoreCardAction {
  type: "RESTORE_CARD";
  card: Card;
  /** Column to put it back into; omitted for an archived card (no column). */
  columnId?: string;
  /** Position inside that column; omitted appends. */
  index?: number;
}

/** Put a deleted column back with its cards, at its old position. */
export interface RestoreColumnAction {
  type: "RESTORE_COLUMN";
  column: Column;
  /** Position among the board's columns. */
  index: number;
  /** The cards the column held (they were deleted with it). */
  cards: Card[];
}

/** Put a deleted label back, with the cards it was attached to. */
export interface RestoreLabelAction {
  type: "RESTORE_LABEL";
  label: Label;
  /** Position in `board.labels`. */
  index: number;
  /** Where the label sat in each card's `labelIds`. */
  assignments?: readonly LabelAssignment[];
}

/** Put a deleted checklist back on its card, at its old position. */
export interface RestoreChecklistAction {
  type: "RESTORE_CHECKLIST";
  cardId: string;
  checklist: Checklist;
  index: number;
}

/** Put a deleted checklist item back, at its old position. */
export interface RestoreChecklistItemAction {
  type: "RESTORE_CHECKLIST_ITEM";
  cardId: string;
  checklistId: string;
  item: ChecklistItem;
  index: number;
}

/**
 * Write `cards` back exactly as they are given and set the column's order
 * to `cardIds` — the inverse of `ARCHIVE_COLUMN_CARDS`, which empties a
 * column at once.
 *
 * Cards the column gained *since* keep their place at the end; cards listed
 * in `cards` but not in `cardIds` are taken out of the column (that is what
 * makes the command the exact inverse of itself, and therefore undoable in
 * its own right).
 */
export interface RestoreColumnCardsAction {
  type: "RESTORE_COLUMN_CARDS";
  columnId: string;
  /** The column's card order to write. */
  cardIds: string[];
  /** The cards as they were (archive timestamp and feed included). */
  cards: Card[];
}

/** Set (or clear) a column's WIP limit. */
export interface SetColumnWipLimitAction {
  type: "SET_COLUMN_WIP_LIMIT";
  columnId: string;
  /** Max cards allowed, or `undefined` to remove the limit. */
  wipLimit?: number;
}

/** Set (or clear) a column's accent color/gradient. Absolute, like a cover. */
export interface SetColumnAccentAction {
  type: "SET_COLUMN_ACCENT";
  columnId: string;
  /** New accent, or `undefined` to remove it. */
  accent?: CardCover;
}

/**
 * Set the board-wide column accent shape. `undefined` restores the default
 * (`signature`) and drops the field, keeping old boards byte-identical.
 */
export interface SetBoardColumnStyleAction {
  type: "SET_BOARD_COLUMN_STYLE";
  columnStyle?: ColumnAccentStyle;
}

/**
 * Replace (or clear) the board's admin-configured workflow. One command for
 * the whole config keeps the edit atomic: the reducer stores it as a single
 * value, the backend writes one JSONB column, and undo restores the previous
 * object as a whole.
 */
export interface SetBoardWorkflowAction {
  type: "SET_BOARD_WORKFLOW";
  /** New config; omitted = remove the workflow (all moves allowed again). */
  workflow?: BoardWorkflow;
}

export interface AddBoardAction {
  type: "ADD_BOARD";
  /** Complete board object (id generated by the caller for navigation). */
  board: Board;
  /**
   * TASK-166: a board created by the server, which already enforced the
   * operator cap. Server mode must not re-apply the local 10-board quota.
   */
  remote?: boolean;
}

export interface RemoveBoardAction {
  type: "REMOVE_BOARD";
  boardId: string;
}

/**
 * Merge summary/detail cards into an existing board without touching its
 * columns, order, timestamps or history (TASK-200.9).
 *
 * This is a UI-only hydrate, never a command: it is applied directly through
 * the board store's `apply`, not dispatched to the server and not recorded
 * as an undo step. A newer summary can invalidate detail even when undo
 * restored an earlier card timestamp. Older reads never downgrade detail.
 */
export interface HydrateCardsAction {
  type: "HYDRATE_CARDS";
  boardId?: string;
  cards: Card[];
  /**
   * TASK-200.9: `atSeq` of the page/summary that produced these cards. A
   * page from an older revision must not overwrite facts a detail read
   * already saw for the same card stamp. Detail cards carry their own
   * `readModel.factsAtSeq`; this only guards summary hydration.
   */
  atSeq?: number;
}

/**
 * Merge one epic's full detail (notably its description) into the board
 * without touching history. The summary omits descriptions on purpose, so
 * the detail modal loads them lazily; hydrating the store keeps a later
 * `UPDATE_EPIC` undo from writing an unknown `description` back as `null`.
 *
 * Local-only, exactly like {@link HydrateCardsAction}: never sent to the
 * server and never recorded as an undo step. A newer local epic (an
 * optimistic edit) is kept over an older detail response.
 */
export interface HydrateEpicAction {
  type: "HYDRATE_EPIC";
  boardId?: string;
  epic: Epic;
}

/** Archive a board (data kept, hidden from the normal switcher list). */
export interface ArchiveBoardAction {
  type: "ARCHIVE_BOARD";
  boardId: string;
  /** Command clock (ms) — the archive stamp and `updatedAt`. */
  at: number;
}

/** Bring an archived board back to the active list. */
export interface UnarchiveBoardAction {
  type: "UNARCHIVE_BOARD";
  boardId: string;
  /** Command clock (ms) — the new `updatedAt`. */
  at: number;
}

export interface UpdateEpicAction {
  type: "UPDATE_EPIC";
  epicId: string;
  title?: string;
  description?: string | null;
  ownerId?: string | null;
  startDate?: number | null;
  dueDate?: number | null;
  epicUpdatedAt?: number;
}

export interface SetCardEpicAction {
  type: "SET_CARD_EPIC";
  cardId: string;
  epicId: string | null;
}

export type EpicAction =
  | { type: "ADD_EPIC"; epic: Epic }
  | UpdateEpicAction
  | {
      type: "SET_EPIC_STATUS";
      epicId: string;
      status: EpicStatus;
      /** The completion timestamp an inverse restores. */
      completedAt?: number | null;
      epicUpdatedAt?: number;
    }
  | { type: "DELETE_EPIC"; epicId: string; keepEmptyEpics?: boolean }
  | { type: "RESTORE_EPIC"; epic: Epic; index: number };

export type BoardAction =
  | BoardScoped<EpicAction>
  | BoardScoped<SetCardEpicAction>
  | BoardScoped<AddColumnAction>
  | BoardScoped<RenameColumnAction>
  | BoardScoped<DeleteColumnAction>
  | BoardScoped<RenameBoardAction>
  | BoardScoped<AddCardAction>
  | BoardScoped<UpdateCardAction>
  | BoardScoped<TouchCardAction>
  | BoardScoped<DeleteCardAction>
  | BoardScoped<ArchiveCardAction>
  | BoardScoped<UnarchiveCardAction>
  | BoardScoped<ArchiveColumnCardsAction>
  | BoardScoped<SetCardLabelAction>
  | BoardScoped<AddLabelAction>
  | BoardScoped<RenameLabelAction>
  | BoardScoped<SetLabelColorAction>
  | BoardScoped<DeleteLabelAction>
  | BoardScoped<AddChecklistAction>
  | BoardScoped<RenameChecklistAction>
  | BoardScoped<DeleteChecklistAction>
  | BoardScoped<AddChecklistItemAction>
  | BoardScoped<SetChecklistItemDoneAction>
  | BoardScoped<RenameChecklistItemAction>
  | BoardScoped<DeleteChecklistItemAction>
  | BoardScoped<SetCardDueDateAction>
  | BoardScoped<SetCardPriorityAction>
  | BoardScoped<SetCardAssignAction>
  | BoardScoped<ClaimCardAction>
  | BoardScoped<SetCardTaskSpecAction>
  | BoardScoped<AddCardLinkAction>
  | BoardScoped<RemoveCardLinkAction>
  | BoardScoped<SetCardCoverAction>
  | BoardScoped<DuplicateCardAction>
  | BoardScoped<DuplicateColumnAction>
  | BoardScoped<MoveCardAction>
  | BoardScoped<MoveColumnAction>
  | BoardScoped<SortColumnAction>
  | BoardScoped<SetColumnCardOrderAction>
  | BoardScoped<SetColumnWipLimitAction>
  | BoardScoped<SetColumnAccentAction>
  | BoardScoped<SetBoardColumnStyleAction>
  | BoardScoped<SetBoardWorkflowAction>
  | BoardScoped<RestoreCardAction>
  | BoardScoped<RestoreColumnAction>
  | BoardScoped<RestoreLabelAction>
  | BoardScoped<RestoreChecklistAction>
  | BoardScoped<RestoreChecklistItemAction>
  | BoardScoped<RestoreColumnCardsAction>
  | RestoreBoardAction
  | ImportBoardsAction
  | HydrateCardsAction
  | HydrateEpicAction
  | AddBoardAction
  | RemoveBoardAction
  | ArchiveBoardAction
  | UnarchiveBoardAction;

/** Initial state: the seed board (used when localStorage is empty). */
export function initialBoardState(): BoardState {
  return [createSeedBoard()];
}

/**
 * The `board.updatedAt` a command writes — `at`, unless the command is an
 * inverse restoring the exact value its `do` overwrote (TASK-21.7d).
 */
function boardStamp(action: BoardScopedAction): number {
  return action.boardUpdatedAt ?? action.at;
}

/** Same for the `updatedAt` of the card a command touches. */
function cardStamp(action: BoardScopedAction): number {
  return action.cardUpdatedAt ?? action.at;
}

/**
 * Does this command have to obey the collection guards? An inverse does
 * not — see `BoardScopedAction.inverse`.
 */
function guarded(action: BoardScopedAction): boolean {
  return action.inverse !== true;
}

type ColumnShape = Omit<Column, "wipLimit">;

function addColumn(board: Board, action: BoardScoped<AddColumnAction>): Board {
  if (board.columns.length >= LIMITS.columnsPerBoard) return board;
  if (board.columns.some((c) => c.id === action.newColumnId)) return board;
  const newColumn: ColumnShape = {
    id: action.newColumnId,
    title: clampText(action.title.trim(), LIMITS.columnTitle),
    cardIds: [],
    createdAt: action.at,
  };
  return { ...board, columns: [...board.columns, newColumn] };
}

function renameColumn(board: Board, action: RenameColumnAction): Board {
  const title = clampText(action.title.trim(), LIMITS.columnTitle);
  if (!title) return board;
  const column = board.columns.find((c) => c.id === action.columnId);
  // Renaming to the same title (or a missing column) is a no-op, so no undo
  // step is recorded and `updatedAt` is not bumped.
  if (!column || column.title === title) return board;
  return {
    ...board,
    columns: board.columns.map((col) =>
      col.id === action.columnId ? { ...col, title } : col,
    ),
  };
}

function deleteColumn(board: Board, action: DeleteColumnAction): Board {
  const column = board.columns.find((c) => c.id === action.columnId);
  if (!column) return board;
  const sources = column.cardIds.flatMap((id) => {
    const card = cardOf(board, id);
    return card === undefined ? [] : [card];
  });
  const cards = { ...board.cards };
  for (const cardId of column.cardIds) delete cards[cardId];
  // Targets outside the column lose these cards' relations. Done after the
  // whole column left the map, so a target inside it is skipped and a
  // detail-loaded target sees the exact surviving reverse rows.
  for (const source of sources) detachSourceLinks(board, source, cards);
  for (const source of sources) detachIncomingLinks(source, cards);
  return {
    ...board,
    columns: board.columns.filter((c) => c.id !== action.columnId),
    cards,
  };
}

function renameBoard(board: Board, action: RenameBoardAction): Board {
  const title = clampText(action.title.trim(), LIMITS.boardTitle);
  if (!title || title === board.title) return board;
  return { ...board, title };
}

function reduceEpic(board: Board, action: BoardScoped<EpicAction>): Board {
  const epics = board.epics ?? [];
  if (action.type === "ADD_EPIC" || action.type === "RESTORE_EPIC") {
    if (epicOf(board, action.epic.id)) return board;
    if (action.type === "RESTORE_EPIC") {
      if (!action.inverse) return board;
      const restored = normalizeEpic(action.epic, action.index);
      if (!restored) return board;
      // The saved index may be stale after another epic was removed.
      const index = epics.findIndex((epic) => compareEpics(restored, epic) < 0);
      return {
        ...board,
        epics: insertAt(epics, index < 0 ? epics.length : index, restored),
      };
    }
    if (epics.length >= LIMITS.epicsPerBoard) return board;
    const position = Math.min(
      MAX_EPIC_POSITION,
      (epics.at(-1)?.position ?? -1) + 1,
    );
    const epic = normalizeEpic(
      {
        ...action.epic,
        position,
        createdAt: action.at,
        updatedAt: action.at,
        completedAt: action.epic.status === "completed" ? action.at : undefined,
      },
      position,
    );
    return epic
      ? { ...board, epics: [...epics, epic].sort(compareEpics) }
      : board;
  }

  const epic = epicOf(board, action.epicId);
  if (!epic) return board;
  if (action.type === "DELETE_EPIC") {
    const remaining = epics.filter((item) => item !== epic);
    const next = { ...board };
    if (remaining.length || (action.inverse && action.keepEmptyEpics))
      next.epics = remaining;
    else delete next.epics;
    return next;
  }

  const next = { ...epic };
  if (action.type === "SET_EPIC_STATUS") {
    if (epic.status === action.status) return board;
    next.status = action.status;
    const completedAt =
      action.inverse && action.completedAt !== undefined
        ? action.completedAt
        : action.status === "completed"
          ? action.at
          : null;
    if (completedAt === null || action.status === "active")
      delete next.completedAt;
    else next.completedAt = Math.trunc(completedAt);
  } else {
    if (action.title !== undefined) {
      const title = clampText(action.title.trim(), LIMITS.epicTitle);
      if (!title) return board;
      next.title = title;
    }
    if (action.description === null) delete next.description;
    else if (action.description !== undefined) {
      next.description = clampText(action.description, LIMITS.epicDescription);
    }
    if (action.ownerId === null) delete next.ownerId;
    else if (action.ownerId !== undefined) next.ownerId = action.ownerId;
    for (const key of ["startDate", "dueDate"] as const) {
      const value = action[key];
      if (value === null) delete next[key];
      else if (value !== undefined) {
        const date = epicDate(value);
        if (date !== undefined) next[key] = date;
      }
    }
    if (
      (
        ["title", "description", "ownerId", "startDate", "dueDate"] as const
      ).every((key) => epic[key] === next[key])
    )
      return board;
  }
  next.updatedAt =
    (action.inverse ? action.epicUpdatedAt : undefined) ?? action.at;
  return {
    ...board,
    epics: epics.map((item) => (item === epic ? next : item)),
  };
}

function canSetCardEpic(
  board: Board,
  epicId: string | null | undefined,
  previous?: string,
  inverse?: boolean,
): boolean {
  return (
    epicId == null ||
    epicId === previous ||
    inverse === true ||
    epicOf(board, epicId)?.status === "active"
  );
}

function withCardEpic(card: Card, epicId: string | null | undefined): Card {
  const next = { ...card };
  if (epicId == null) delete next.epicId;
  else next.epicId = epicId;
  return next;
}

function setCardEpic(
  board: Board,
  action: BoardScoped<SetCardEpicAction>,
  options: ReduceOptions,
): Board {
  const card = cardOf(board, action.cardId);
  const { epicId } = action;
  if (
    !card ||
    card.epicId === (epicId ?? undefined) ||
    !canSetCardEpic(board, epicId, card.epicId, action.inverse)
  )
    return board;
  const next = appendActivity(
    { ...withCardEpic(card, epicId), updatedAt: cardStamp(action) },
    epicId === null ? "epic-removed" : "epic-set",
    action,
    0,
    options,
    epicOf(board, epicId ?? card.epicId)?.title,
  );
  return { ...board, cards: { ...board.cards, [card.id]: next } };
}

/** Check the shape at ingress and membership against the current board at apply time. */
export function newCardLabelError(
  labelIds: readonly string[] | undefined,
  labels?: readonly Label[],
): { field: string; message: string } | null {
  if (!labelIds?.length) return null;
  if (labelIds.length > LIMITS.labelsPerCard) {
    return {
      field: "action.labelIds",
      message: `A card can have at most ${LIMITS.labelsPerCard} labels`,
    };
  }
  if (new Set(labelIds).size !== labelIds.length) {
    return { field: "action.labelIds", message: "Label ids must be unique" };
  }
  if (labels !== undefined) {
    const index = labelIds.findIndex(
      (id) => !labels.some((label) => label.id === id),
    );
    if (index >= 0) {
      return {
        field: `action.labelIds[${index}]`,
        message: "Label is unavailable on this board. Choose an existing label",
      };
    }
  }
  return null;
}

function addCard(
  board: Board,
  action: BoardScoped<AddCardAction>,
  options: ReduceOptions,
): Board {
  const column = board.columns.find((c) => c.id === action.columnId);
  if (!column) return board;
  if (!isFreshCardId(board, action.newCardId)) return board;
  if (column.cardIds.length >= LIMITS.cardsPerColumn) return board;
  if (atWipLimit(column, true)) return board;
  if (!canSetCardEpic(board, action.epicId)) return board;
  if (newCardLabelError(action.labelIds, board.labels)) return board;
  const at = action.at;
  const newCard: Card = {
    id: action.newCardId,
    title: clampText(action.title.trim(), LIMITS.cardTitle),
    labelIds: [...(action.labelIds ?? [])],
    ...(action.epicId != null ? { epicId: action.epicId } : {}),
    createdAt: at,
    updatedAt: at,
  };
  const activity = createdActivity(
    activityStamp(action, 0),
    options,
    action.actorId ?? null,
  );
  if (activity) newCard.activity = activity;
  return {
    ...board,
    columns: board.columns.map((col) => {
      if (col.id !== action.columnId) return col;
      // Inline insert (hover zone between cards) vs plain append.
      if (action.atIndex === undefined) {
        return { ...col, cardIds: [...col.cardIds, newCard.id] };
      }
      const ids = [...col.cardIds];
      ids.splice(clamp(action.atIndex, 0, ids.length), 0, newCard.id);
      return { ...col, cardIds: ids };
    }),
    cards: { ...board.cards, [newCard.id]: newCard },
  };
}

function updateCard(
  board: Board,
  action: BoardScoped<UpdateCardAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;

  // Live editing: clamp length only — trimming here would eat the trailing
  // space of every keystroke while the user types. A blank title is not a
  // card name though: keep the stored one so clearing the field cannot leave
  // an unlabeled card on the board (QA-14).
  const nextTitle =
    action.title === undefined
      ? undefined
      : clampText(action.title, LIMITS.cardTitle);
  const title =
    nextTitle === undefined || nextTitle.trim() === ""
      ? target.title
      : nextTitle;
  // Empty description means "no description" — drop the field entirely.
  const description =
    action.description === undefined
      ? target.description
      : clampText(action.description.trim(), LIMITS.description) || undefined;

  if (
    title === target.title &&
    (description ?? "") === (target.description ?? "")
  ) {
    return board;
  }
  let nextCard: Card = {
    ...target,
    title,
    updatedAt: action.quiet ? target.updatedAt : cardStamp(action),
  };
  // TASK-97: an empty description must *remove* the key, not leave it as
  // `undefined` (which would still satisfy `"description" in card`).
  if (description === undefined) delete nextCard.description;
  else nextCard.description = description;
  // TASK-200.9: the list face reads the scalar counter, not the body. Keep
  // it current on every description write (own or foreign/SSE).
  if (nextCard.readModel !== undefined && action.description !== undefined) {
    nextCard = {
      ...nextCard,
      readModel: {
        ...nextCard.readModel,
        descriptionChars: (nextCard.description ?? "").length,
      },
    };
  }
  if (title !== target.title) {
    nextCard = appendActivity(nextCard, "renamed", action, 0, options);
  }
  if ((description ?? "") !== (target.description ?? "")) {
    nextCard = appendActivity(
      nextCard,
      "description-changed",
      action,
      1,
      options,
    );
  }
  return {
    ...board,
    cards: {
      ...board.cards,
      [action.cardId]: nextCard,
    },
  };
}

function deleteCard(board: Board, action: DeleteCardAction): Board {
  const source = cardOf(board, action.cardId);
  if (!source) return board;
  const cards = { ...board.cards };
  delete cards[action.cardId];
  detachSourceLinks(board, source, cards);
  // A summary source has no rows to walk, but detail targets know its
  // reverse row. Remove it (and its degree) even before the refetch.
  dropIncomingSourceRows(source.id, cards);
  detachIncomingLinks(source, cards);
  const columns = board.columns.map((col) => ({
    ...col,
    cardIds: col.cardIds.filter((id) => id !== action.cardId),
  }));
  return {
    ...board,
    ...(board.archivedCardIds !== undefined
      ? {
          archivedCardIds: board.archivedCardIds.filter(
            (id) => id !== action.cardId,
          ),
        }
      : {}),
    columns,
    cards,
  };
}

/** Take a card off the board without deleting it — TASK-18.1 archive. */
function archiveCard(
  board: Board,
  action: BoardScoped<ArchiveCardAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target || target.archivedAt !== undefined) return board;
  const source = board.columns.find((column) =>
    column.cardIds.includes(action.cardId),
  );
  const origin =
    action.inverse && action.archivedAt !== undefined
      ? (action.archivedFromColumnId ?? source?.id)
      : source?.id;
  let nextCard: Card = {
    ...target,
    archivedAt: action.archivedAt ?? action.at,
    // Remember where it came from: unarchive may only return it there
    // unless the workflow explicitly allows another target (TASK-165 review).
    ...(origin ? { archivedFromColumnId: origin } : {}),
    updatedAt: cardStamp(action),
  };
  nextCard = appendActivity(nextCard, "archived", action, 0, options);
  const cards = { ...board.cards, [action.cardId]: nextCard };
  updateTargetsForArchivedSource(board, nextCard, cards, true);
  return {
    ...board,
    ...(board.archivedCardIds !== undefined
      ? {
          archivedCardIds: [
            ...new Set([...board.archivedCardIds, action.cardId]),
          ],
        }
      : {}),
    columns: board.columns.map((col) => ({
      ...col,
      cardIds: col.cardIds.filter((id) => id !== action.cardId),
    })),
    cards,
  };
}

/** The link scope of a reducer board plus a maybe-updated card map. */
function linkScope(board: Board, cards: Board["cards"]): CardLinkScope {
  return {
    cards,
    columns: board.columns,
    workflow: board.workflow,
    columnByCard: cardColumnMap(board.columns),
  };
}

/**
 * Is another loaded row still an active `blocks` to `target`? Used when a
 * detail-loaded target's reverse set is complete. Archived and Done sources
 * are skipped through the shared `isActiveBlocksSource` rule; a source that
 * is not loaded falls back to the server flags on the reverse row.
 */
function hasActiveIncomingBlock(
  scope: CardLinkScope,
  target: Card | undefined,
  excludedLinkId: string,
): boolean {
  for (const card of Object.values(scope.cards ?? {})) {
    if (!isActiveBlocksSource(scope, card.id)) continue;
    for (const link of card.links ?? []) {
      if (
        link.id !== excludedLinkId &&
        link.type === "blocks" &&
        link.targetCardId === target?.id
      ) {
        return true;
      }
    }
  }
  for (const entry of target?.incomingLinks ?? []) {
    if (
      entry.id === excludedLinkId ||
      entry.type !== "blocks" ||
      entry.fromArchived ||
      entry.fromDone === true
    ) {
      continue;
    }
    const source = scope.cards?.[entry.fromCardId];
    if (source !== undefined) {
      // Loaded summary or detail: the board layout is fresher than
      // `fromDone`, which a move can leave behind.
      if (isActiveBlocksSource(scope, source.id)) return true;
    } else {
      // The early guard already dropped archived and Done rows.
      return true;
    }
  }
  return false;
}

/**
 * Recompute every read-model `blocked` fact from the rows and reverse rows
 * this client has. A card whose degree is fully accounted for is exact; a
 * summary with relations it never loaded keeps its conservative server fact
 * (the next snapshot settles it).
 */
function recomputeBlockedFacts(board: Board): Board["cards"] {
  const scope = linkScope(board, board.cards);
  const doneColumnIds = linkScopeDoneColumnIds(scope);
  const relations = new Map<
    string,
    { ids: Set<string>; activeBlocks: boolean }
  >();
  const relationOf = (targetId: string) => {
    let relation = relations.get(targetId);
    if (relation === undefined) {
      relation = { ids: new Set(), activeBlocks: false };
      relations.set(targetId, relation);
    }
    return relation;
  };

  for (const source of Object.values(board.cards)) {
    const active = isActiveBlocksSource(scope, source.id, doneColumnIds);
    for (const link of source.links ?? []) {
      if (
        link.targetCardId === source.id ||
        !Object.hasOwn(board.cards, link.targetCardId)
      ) {
        continue;
      }
      // `linkCount` is the server's degree in BOTH directions. The row
      // counts once towards the source's outgoing side and once towards
      // the target's incoming side.
      relationOf(source.id).ids.add(link.id);
      const relation = relationOf(link.targetCardId);
      relation.ids.add(link.id);
      if (link.type === "blocks" && active) relation.activeBlocks = true;
    }
  }
  for (const target of Object.values(board.cards)) {
    for (const incoming of target.incomingLinks ?? []) {
      const relation = relationOf(target.id);
      if (relation.ids.has(incoming.id)) continue;
      relation.ids.add(incoming.id);
      if (incoming.type !== "blocks") continue;
      const source = board.cards[incoming.fromCardId];
      // A loaded source — summary or detail — gets its liveness and Done
      // membership from the board layout, never from a possibly stale
      // `fromDone` flag. Only a source this node never loaded falls back to
      // the server flags.
      const active =
        source !== undefined
          ? isActiveBlocksSource(scope, source.id, doneColumnIds)
          : !incoming.fromArchived && incoming.fromDone !== true;
      if (active) relation.activeBlocks = true;
    }
  }

  let cards: Board["cards"] | null = null;
  for (const target of Object.values(board.cards)) {
    if (target.readModel === undefined) continue;
    const relation = relations.get(target.id);
    const complete = (relation?.ids.size ?? 0) >= target.readModel.linkCount;
    const blocked = complete
      ? (relation?.activeBlocks ?? false)
      : target.readModel.blocked || (relation?.activeBlocks ?? false);
    if (blocked === target.readModel.blocked) continue;
    cards ??= { ...board.cards };
    cards[target.id] = {
      ...target,
      readModel: { ...target.readModel, blocked },
    };
  }
  return cards ?? board.cards;
}

/**
 * Keep summary link facts current when a blocker is archived/unarchived or
 * moved into/out of Done. A summary target cannot prove other blockers do
 * not exist, so its `blocked` stays conservative unless the changed row was
 * its only relation; a detail-loaded target has the complete reverse rows
 * and is recomputed exactly.
 */
function updateTargetsForArchivedSource(
  board: Board,
  source: Card,
  cards: Board["cards"],
  archived: boolean,
  sourceDone = false,
): void {
  const inactive = archived || sourceDone;
  for (const link of source.links ?? []) {
    if (link.targetCardId === source.id) continue;
    const target = cards[link.targetCardId] ?? board.cards[link.targetCardId];
    if (target?.readModel === undefined) continue;
    const incomingLinks = (target.incomingLinks ?? []).map((entry) =>
      entry.id === link.id
        ? { ...entry, fromArchived: archived, fromDone: sourceDone }
        : entry,
    );
    let blocked = target.readModel.blocked;
    if (target.readModel.detailLoaded) {
      // The reverse rows are complete; use the updated copy, not the stale
      // target object (a column-wide unarchive updates each link in turn).
      blocked = incomingLinks.some(
        (entry) =>
          entry.type === "blocks" &&
          !entry.fromArchived &&
          entry.fromDone !== true,
      );
    } else if (link.type === "blocks") {
      // Reactivating a blocker blocks the target again. Deactivating may
      // clear it only when this link was the target's whole degree —
      // otherwise a summary target keeps its conservative fact.
      blocked = inactive
        ? target.readModel.blocked && target.readModel.linkCount > 1
        : true;
    }
    cards[target.id] = {
      ...target,
      readModel: { ...target.readModel, blocked },
      ...(target.readModel.detailLoaded ? { incomingLinks } : {}),
    };
  }
}

/**
 * A deleted card takes its outgoing relations with it: every surviving
 * target loses one degree and, when its detail is loaded, the reverse row.
 * A summary target keeps `blocked` unless its degree reaches zero — the only
 * point the client can prove no other blocker exists.
 */
function detachSourceLinks(
  board: Board,
  source: Card,
  cards: Board["cards"],
): void {
  const scope = linkScope(board, cards);
  for (const link of source.links ?? []) {
    if (link.targetCardId === source.id) continue;
    const target = cards[link.targetCardId];
    if (target?.readModel === undefined) continue;
    const linkCount = Math.max(0, target.readModel.linkCount - 1);
    const blocked = target.readModel.detailLoaded
      ? hasActiveIncomingBlock(scope, target, link.id)
      : linkCount === 0
        ? false
        : target.readModel.blocked;
    cards[target.id] = {
      ...target,
      readModel: { ...target.readModel, linkCount, blocked },
      ...(target.readModel.detailLoaded
        ? {
            incomingLinks: (target.incomingLinks ?? []).filter(
              (entry) => entry.id !== link.id,
            ),
          }
        : {}),
    };
  }
}

/**
 * Drop every detail reverse row held by `sourceId`. Used when a deleted
 * source is a summary and its row list is not loaded: the target's reverse
 * set still names the card and must not keep it active until a refetch.
 */
function dropIncomingSourceRows(sourceId: string, cards: Board["cards"]): void {
  for (const card of Object.values(cards)) {
    if (!card.incomingLinks?.some((entry) => entry.fromCardId === sourceId)) {
      continue;
    }
    const remaining = card.incomingLinks.filter(
      (entry) => entry.fromCardId !== sourceId,
    );
    const removed = card.incomingLinks.length - remaining.length;
    const next: Card = { ...card };
    if (remaining.length > 0) next.incomingLinks = remaining;
    else delete next.incomingLinks;
    if (card.readModel !== undefined) {
      next.readModel = {
        ...card.readModel,
        linkCount: Math.max(0, card.readModel.linkCount - removed),
        // The rows just changed without a detail read; the open dialog must
        // refresh them on its next load.
        ...(card.readModel.detailLoaded ? { reverseLinksStale: true } : {}),
      };
    }
    cards[card.id] = next;
  }
}

/** A restored card brings its outgoing relations back to the targets. */
function attachSourceLinks(
  board: Board,
  source: Card,
  cards: Board["cards"],
  sourceDone = false,
): void {
  const fromArchived = source.archivedAt !== undefined;
  for (const link of source.links ?? []) {
    if (link.targetCardId === source.id) continue;
    // A target restored in the same command already carries this row in its
    // pre-delete counter; never double-count it.
    if (board.cards[link.targetCardId] === undefined) continue;
    const target = cards[link.targetCardId];
    if (target?.readModel === undefined) continue;
    cards[target.id] = {
      ...target,
      readModel: {
        ...target.readModel,
        linkCount: target.readModel.linkCount + 1,
        blocked:
          target.readModel.blocked ||
          (link.type === "blocks" && !fromArchived && !sourceDone),
      },
      ...(target.readModel.detailLoaded
        ? {
            incomingLinks: [
              ...(target.incomingLinks ?? []),
              {
                id: link.id,
                type: link.type,
                fromCardId: source.id,
                fromArchived,
                fromDone: sourceDone,
              },
            ],
          }
        : {}),
    };
  }
}

/**
 * A deleted card can also be the *target* of surviving cards' relations.
 * Their rows stay (the UI keeps a dangling row until the user removes it),
 * but the server's degree drops, so each surviving source loses one count.
 * Reverse rows only exist on a detail-loaded deleted card; own deletes load
 * that preimage first, and a foreign delete of a summary card falls back to
 * a snapshot refetch.
 */
function detachIncomingLinks(source: Card, cards: Board["cards"]): void {
  for (const incoming of source.incomingLinks ?? []) {
    const from = cards[incoming.fromCardId];
    if (from?.readModel === undefined) continue;
    cards[from.id] = {
      ...from,
      readModel: {
        ...from.readModel,
        linkCount: Math.max(0, from.readModel.linkCount - 1),
      },
    };
  }
}

/** A restored target gives its surviving sources their degree back. */
function attachIncomingLinks(
  board: Board,
  source: Card,
  cards: Board["cards"],
): void {
  for (const incoming of source.incomingLinks ?? []) {
    // A source restored with the same command keeps its pre-delete counter.
    if (board.cards[incoming.fromCardId] === undefined) continue;
    const from = cards[incoming.fromCardId];
    if (from?.readModel === undefined) continue;
    cards[from.id] = {
      ...from,
      readModel: {
        ...from.readModel,
        linkCount: from.readModel.linkCount + 1,
      },
    };
  }
}

/**
 * Put an archived card back on the board, into `columnId` (defaults to the
 * first column) at `index` (appends when omitted). Respects the WIP limit —
 * a full column refuses the restore rather than silently breaking the cap.
 */
function unarchiveCard(
  board: Board,
  action: BoardScoped<UnarchiveCardAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target || target.archivedAt === undefined) return board;
  const column =
    action.columnId === undefined
      ? board.columns[0]
      : board.columns.find((col) => col.id === action.columnId);
  if (!column) return board;
  // The column-size cap is absolute; only the WIP limit spares an inverse.
  if (column.cardIds.length >= LIMITS.cardsPerColumn) return board;
  if (guarded(action) && atWipLimit(column, true)) return board;
  const restoredCard: Card = {
    ...target,
    archivedAt: undefined,
    archivedFromColumnId: undefined,
    updatedAt: cardStamp(action),
  };
  // Exact-optional cleanup: cleared optional fields must not survive.
  delete restoredCard.archivedAt;
  delete restoredCard.archivedFromColumnId;
  const nextCard = appendActivity(
    restoredCard,
    "unarchived",
    action,
    0,
    options,
  );
  const cards = { ...board.cards, [action.cardId]: nextCard };
  const columns = board.columns.map((col) =>
    col.id === column.id
      ? {
          ...col,
          cardIds: insertAt(
            col.cardIds,
            clamp(action.index ?? col.cardIds.length, 0, col.cardIds.length),
            action.cardId,
          ),
        }
      : col,
  );
  const restoredBoard: Board = { ...board, columns };
  updateTargetsForArchivedSource(
    restoredBoard,
    nextCard,
    cards,
    false,
    workflowDoneColumnIds(restoredBoard).includes(column.id),
  );
  return {
    ...restoredBoard,
    ...(board.archivedCardIds !== undefined
      ? {
          archivedCardIds: board.archivedCardIds.filter(
            (id) => id !== action.cardId,
          ),
        }
      : {}),
    cards,
  };
}

/** Archive every card of a column in one undoable step (clear "Done"). */
function archiveColumnCards(
  board: Board,
  action: BoardScoped<ArchiveColumnCardsAction>,
  options: ReduceOptions,
): Board {
  const column = board.columns.find((col) => col.id === action.columnId);
  if (!column || column.cardIds.length === 0) return board;
  const at = action.at;
  const cards = { ...board.cards };
  column.cardIds.forEach((cardId, index) => {
    const target = Object.hasOwn(cards, cardId) ? cards[cardId] : undefined;
    if (!target || target.archivedAt !== undefined) return;
    let nextCard: Card = {
      ...target,
      archivedAt: at,
      archivedFromColumnId: column.id,
      updatedAt: at,
    };
    nextCard = appendActivity(nextCard, "archived", action, index, options);
    cards[cardId] = nextCard;
  });
  for (const cardId of column.cardIds) {
    const nextCard = cards[cardId];
    if (nextCard?.archivedAt !== undefined) {
      updateTargetsForArchivedSource(board, nextCard, cards, true);
    }
  }
  return {
    ...board,
    ...(board.archivedCardIds !== undefined
      ? {
          archivedCardIds: [
            ...new Set([...board.archivedCardIds, ...column.cardIds]),
          ],
        }
      : {}),
    columns: board.columns.map((col) =>
      col.id === action.columnId ? { ...col, cardIds: [] } : col,
    ),
    cards,
  };
}

/**
 * TASK-180.2 H3: deterministic ids for the checklist/item rows a duplicate
 * creates. They are derived from the *new card id*, which the caller already
 * minted, so the client reducer and the server writers produce the same ids
 * without carrying an extra id map on the wire. Reusing the source ids is
 * wrong: the global-id upsert would re-parent the original card's checklist
 * to the copy.
 */
const FNV_OFFSET_A = 0xcbf29ce484222325n;
const FNV_OFFSET_B = 0x84222325cbf29ce4n;
const FNV_PRIME = 0x100000001b3n;

/** 64-bit FNV-1a, kept deterministic across client and server. */
function fnv1a64(value: string, offset: bigint): bigint {
  let hash = offset;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * FNV_PRIME);
  }
  return hash;
}

function hex64(value: bigint): string {
  return value.toString(16).padStart(16, "0");
}

/**
 * Collision-resistant, colon-free base for derived duplicate ids.
 *
 * A truncated raw card id was wrong twice: two long ids sharing the first
 * N characters derived the same checklist ids, and a colon in the source id
 * broke `Command.touches` (`kind:id` split on the first colon). Two FNV-1a
 * lanes over the *whole* id give 128 bits while staying deterministic in the
 * browser (no async crypto) and short enough for the 128-char wire id bound.
 */
function duplicateIdBase(cardId: string): string {
  return `dup-${hex64(fnv1a64(cardId, FNV_OFFSET_A))}${hex64(
    fnv1a64(cardId, FNV_OFFSET_B),
  )}`;
}

export function duplicateChecklistId(cardId: string, index: number): string {
  return `${duplicateIdBase(cardId)}~cl~${index}`;
}

export function duplicateChecklistItemId(
  cardId: string,
  checklistIndex: number,
  itemIndex: number,
): string {
  return `${duplicateIdBase(cardId)}~cl~${checklistIndex}~i~${itemIndex}`;
}

/** Clone a card's checklists with fresh ids derived from the copy's card id. */
function duplicateChecklists(
  checklists: Checklist[] | undefined,
  cardId: string,
): Checklist[] | undefined {
  if (!checklists) return undefined;
  return checklists.map((checklist, checklistIndex) => ({
    ...checklist,
    id: duplicateChecklistId(cardId, checklistIndex),
    items: checklist.items.map((item, itemIndex) => ({
      ...item,
      id: duplicateChecklistItemId(cardId, checklistIndex, itemIndex),
    })),
  }));
}

/**
 * Duplicate a card in place: the copy lands right below the original with
 * all content (description, checklists, due date, cover, labels) but fresh
 * ids and timestamps. Links are intentionally not copied: a copy starts
 * unlinked. Deep-clones nested structures so the copies don't share mutable
 * state with the source.
 */
function duplicateCard(
  board: Board,
  action: BoardScoped<DuplicateCardAction>,
  options: ReduceOptions,
): Board {
  const source = cardOf(board, action.cardId);
  if (!source) return board;
  if (!isFreshCardId(board, action.newCardId)) return board;
  const columnIndex = board.columns.findIndex((col) =>
    col.cardIds.includes(source.id),
  );
  if (columnIndex === -1) return board;
  if (board.columns[columnIndex].cardIds.length >= LIMITS.cardsPerColumn) {
    return board;
  }
  if (atWipLimit(board.columns[columnIndex], true)) return board;
  const at = action.at;
  // A copy without a usable title falls back to the source; a legacy source
  // with a blank name still produces a labeled card.
  const copyTitle = (
    action.title?.trim() ||
    source.title.trim() ||
    UNTITLED_CARD_TITLE
  ).slice(0, LIMITS.cardTitle);
  const copy: Card = {
    ...source,
    id: action.newCardId,
    title: copyTitle,
    // Deep-copy nested content so later edits never alias the original.
    description: source.description,
    checklists: duplicateChecklists(source.checklists, action.newCardId),
    dueDate: source.dueDate,
    cover: source.cover
      ? (structuredClone(source.cover) as CardCover)
      : undefined,
    labelIds: [...source.labelIds],
    // A fresh copy starts unlinked: the rows belong to the original (and a
    // "duplicates" link to it is the user's call, not an automatic one).
    links: undefined,
    incomingLinks: undefined,
    // Summary counters describe the source; the copy has the same list fields
    // but starts with no relations. Never inherit a stale link_count badge.
    ...(source.readModel !== undefined
      ? {
          readModel: {
            ...source.readModel,
            linkCount: 0,
            blocked: false,
          },
        }
      : {}),
    // The copy is a new card — it starts its own history, not the source's.
    activity: createdActivity(
      activityStamp(action, 0),
      options,
      action.actorId ?? null,
    ),
    createdAt: at,
    updatedAt: at,
  };
  if (!epicOf(board, copy.epicId)) delete copy.epicId;
  // The server assigns a fresh key on create; until the ack the optimistic
  // copy must not show the source's key (two cards with JC-001).
  delete copy.issueKey;
  if (copy.activity === undefined) delete copy.activity;
  if (copy.links === undefined) delete copy.links;
  if (copy.incomingLinks === undefined) delete copy.incomingLinks;
  const columns = board.columns.map((col, index) =>
    index === columnIndex
      ? {
          ...col,
          cardIds: insertAt(
            col.cardIds,
            col.cardIds.indexOf(source.id) + 1,
            copy.id,
          ),
        }
      : col,
  );
  return {
    ...board,
    columns,
    cards: { ...board.cards, [copy.id]: copy },
  };
}

/**
 * Duplicate a column with every card in it. The copy is placed immediately
 * to the right of the original; all cards and their checklists/items get
 * fresh derived ids (TASK-180.2 H3), so the copy can never re-parent the
 * source's rows through the global-id upserts. Links are not copied.
 */
function duplicateColumn(
  board: Board,
  action: BoardScoped<DuplicateColumnAction>,
  options: ReduceOptions,
): Board {
  if (board.columns.length >= LIMITS.columnsPerBoard) return board;
  if (board.columns.some((col) => col.id === action.newColumnId)) return board;
  const sourceIndex = board.columns.findIndex(
    (col) => col.id === action.columnId,
  );
  if (sourceIndex === -1) return board;
  const source = board.columns[sourceIndex];
  const at = action.at;
  const cardIds = action.newCardIds;
  // Every copy needs a fresh id of its own. An id that already names a
  // card (or repeats inside the list) would overwrite that card here and
  // on the server's upsert — and the undo (DELETE_COLUMN) would then
  // delete the original. A list that does not line up with the source
  // column is a stale or hand-crafted command: refuse it whole.
  if (cardIds.length !== source.cardIds.length) return board;
  if (cardIds.length > LIMITS.cardsPerColumn) return board;
  if (new Set(cardIds).size !== cardIds.length) return board;
  if (!cardIds.every((id) => isFreshCardId(board, id))) return board;
  const cards = { ...board.cards };
  source.cardIds.forEach((sourceId, index) => {
    const sourceCard = cardOf(board, sourceId);
    if (!sourceCard) return;
    const cardCopy: Card = {
      ...sourceCard,
      id: cardIds[index],
      title:
        sourceCard.title.trim() === "" ? UNTITLED_CARD_TITLE : sourceCard.title,
      checklists: duplicateChecklists(sourceCard.checklists, cardIds[index]),
      dueDate: sourceCard.dueDate,
      cover: sourceCard.cover
        ? (structuredClone(sourceCard.cover) as CardCover)
        : undefined,
      labelIds: [...sourceCard.labelIds],
      links: undefined,
      incomingLinks: undefined,
      ...(sourceCard.readModel !== undefined
        ? {
            readModel: {
              ...sourceCard.readModel,
              linkCount: 0,
              blocked: false,
            },
          }
        : {}),
      activity: createdActivity(
        activityStamp(action, index),
        options,
        action.actorId ?? null,
      ),
      createdAt: at,
      updatedAt: at,
    };
    if (!epicOf(board, cardCopy.epicId)) delete cardCopy.epicId;
    // A column copy is a set of new cards: never inherit the source keys.
    delete cardCopy.issueKey;
    if (cardCopy.activity === undefined) delete cardCopy.activity;
    if (cardCopy.links === undefined) delete cardCopy.links;
    if (cardCopy.incomingLinks === undefined) delete cardCopy.incomingLinks;
    cards[cardIds[index]] = cardCopy;
  });
  const copy: Column = {
    id: action.newColumnId,
    title: (
      action.title?.trim() ||
      source.title.trim() ||
      UNTITLED_CARD_TITLE
    ).slice(0, LIMITS.columnTitle),
    cardIds: source.cardIds
      .map((sourceId, index) =>
        Object.hasOwn(board.cards, sourceId) ? cardIds[index] : "",
      )
      .filter((id): id is string => Boolean(id)),
    // Keep the source's WIP limit — the copy starts with the same count,
    // so dropping it would silently unlimit the copy.
    ...(source.wipLimit !== undefined ? { wipLimit: source.wipLimit } : {}),
    // A copy keeps the source's visual accent, like it keeps the WIP limit.
    ...(source.accent ? { accent: structuredClone(source.accent) } : {}),
    createdAt: at,
  };
  const columns = [
    ...board.columns.slice(0, sourceIndex + 1),
    copy,
    ...board.columns.slice(sourceIndex + 1),
  ];
  return { ...board, columns, cards };
}

function setCardLabel(
  board: Board,
  action: BoardScoped<SetCardLabelAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;
  // Ignore labels that no longer exist on the board.
  if (!board.labels.some((l) => l.id === action.labelId)) return board;
  const has = target.labelIds.includes(action.labelId);
  // Already in the requested state — nothing to do.
  if (has === action.on) return board;
  // Adding is capped; removing a label is always allowed.
  if (
    action.on &&
    guarded(action) &&
    target.labelIds.length >= LIMITS.labelsPerCard
  ) {
    return board;
  }
  const labelIds = action.on
    ? insertAt(
        target.labelIds,
        clamp(
          action.index ?? target.labelIds.length,
          0,
          target.labelIds.length,
        ),
        action.labelId,
      )
    : target.labelIds.filter((id) => id !== action.labelId);
  // Snapshot the label name at change time — the feed keeps showing it
  // even after the label is renamed or deleted.
  const labelName = board.labels.find((l) => l.id === action.labelId)?.name;
  const nextCard = appendActivity(
    { ...target, labelIds, updatedAt: cardStamp(action) },
    action.on ? "label-added" : "label-removed",
    action,
    0,
    options,
    labelName,
  );
  return {
    ...board,
    cards: {
      ...board.cards,
      [action.cardId]: nextCard,
    },
  };
}

function addLabel(board: Board, action: AddLabelAction): Board {
  const { label } = action;
  // Guard against duplicate ids (e.g. double-submitted create).
  if (board.labels.some((l) => l.id === label.id)) return board;
  if (board.labels.length >= LIMITS.labelsPerBoard) return board;
  return {
    ...board,
    labels: [
      ...board.labels,
      {
        ...label,
        name: clampText(label.name.trim(), LIMITS.labelName) || label.name,
      },
    ],
  };
}

function renameLabel(board: Board, action: RenameLabelAction): Board {
  const label = board.labels.find((l) => l.id === action.labelId);
  if (!label) return board;
  const name = clampText(action.name.trim(), LIMITS.labelName) || label.name;
  // Same name (or empty input falling back to the current one) is a no-op.
  if (name === label.name) return board;
  return {
    ...board,
    labels: board.labels.map((l) =>
      l.id === action.labelId ? { ...l, name } : l,
    ),
  };
}

function setLabelColor(board: Board, action: SetLabelColorAction): Board {
  const label = board.labels.find((l) => l.id === action.labelId);
  // Re-picking the same color (or an unknown label) is a no-op.
  if (!label || label.color === action.color) return board;
  return {
    ...board,
    labels: board.labels.map((l) =>
      l.id === action.labelId ? { ...l, color: action.color } : l,
    ),
  };
}

function deleteLabel(
  board: Board,
  action: BoardScoped<DeleteLabelAction>,
): Board {
  if (!board.labels.some((l) => l.id === action.labelId)) return board;
  // One delete removes the label from many cards (TASK-183.3): every card
  // that loses it gets the same stamp a single-card mutation would get.
  // An inverse may carry each card's previous stamp instead, so undoing a
  // restore puts the old timestamps back exactly.
  const at = cardStamp(action);
  const stamps = new Map(
    (action.cardStamps ?? []).map(({ cardId, updatedAt }) => [
      cardId,
      updatedAt,
    ]),
  );
  const cards: Record<string, Card> = {};
  for (const [id, card] of Object.entries(board.cards)) {
    cards[id] = card.labelIds.includes(action.labelId)
      ? {
          ...card,
          labelIds: card.labelIds.filter((x) => x !== action.labelId),
          updatedAt: stamps.get(id) ?? at,
        }
      : card;
  }
  return {
    ...board,
    labels: board.labels.filter((l) => l.id !== action.labelId),
    cards,
  };
}

/** Stamp the card's `updatedAt` after a burst of quiet live edits. */
function touchCard(board: Board, action: BoardScoped<TouchCardAction>): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;
  const at = cardStamp(action);
  if (target.updatedAt === at) return board;
  return {
    ...board,
    cards: { ...board.cards, [action.cardId]: { ...target, updatedAt: at } },
  };
}

/**
 * Apply `fn` to a card's checklists and return a new board with the updated
 * card (and a bumped `updatedAt`); `null` when the card doesn't exist.
 * Callers turn a `null`/unchanged result into a reducer no-op.
 */
function patchChecklists(
  board: Board,
  action: BoardScoped<{ cardId: string }>,
  fn: (checklists: Checklist[]) => Checklist[] | null,
  options: ReduceOptions,
  event?: { type: CardActivityType; detail?: string },
): Board | null {
  const cardId = action.cardId;
  const target = cardOf(board, cardId);
  if (!target) return null;
  const checklists = fn(target.checklists ?? []);
  if (checklists === null || checklists === (target.checklists ?? [])) {
    return null;
  }
  // An empty list means "no checklists" — drop the field entirely.
  const next = checklists.length > 0 ? checklists : undefined;
  let nextCard = appendActivity(
    { ...target, checklists: next, updatedAt: cardStamp(action) },
    event?.type ?? null,
    action,
    0,
    options,
    event?.detail,
  );
  // TASK-200.9: the face reads the scalar counters, not the loaded rows.
  // A detail-loaded card has the complete list — recompute exactly. A
  // summary card knows at most the rows created/touched locally, so apply
  // the command's delta to the server counters instead.
  if (nextCard.readModel !== undefined) {
    const afterItems = (nextCard.checklists ?? []).flatMap(
      (list) => list.items,
    );
    let itemCount = nextCard.readModel.checklistItemCount;
    let doneCount = nextCard.readModel.checklistDoneCount;
    if (nextCard.readModel.detailLoaded) {
      itemCount = afterItems.length;
      doneCount = afterItems.filter((item) => item.done).length;
    } else {
      const beforeItems = (target.checklists ?? []).flatMap(
        (list) => list.items,
      );
      itemCount = Math.max(
        0,
        itemCount + afterItems.length - beforeItems.length,
      );
      doneCount = Math.max(
        0,
        doneCount +
          afterItems.filter((item) => item.done).length -
          beforeItems.filter((item) => item.done).length,
      );
    }
    if (
      nextCard.readModel.checklistItemCount !== itemCount ||
      nextCard.readModel.checklistDoneCount !== doneCount
    ) {
      nextCard = {
        ...nextCard,
        readModel: {
          ...nextCard.readModel,
          checklistItemCount: itemCount,
          checklistDoneCount: doneCount,
        },
      };
    }
  }
  return {
    ...board,
    cards: {
      ...board.cards,
      [cardId]: nextCard,
    },
  };
}

/** Map over a checklist's items, or return `null` when it doesn't exist. */
function mapChecklistItems(
  checklists: Checklist[],
  checklistId: string,
  fn: (items: Checklist["items"]) => Checklist["items"] | null,
): Checklist[] | null {
  let changed = false;
  const next = checklists.map((checklist) => {
    if (checklist.id !== checklistId) return checklist;
    const items = fn(checklist.items);
    if (items === null || items === checklist.items) return checklist;
    changed = true;
    return { ...checklist, items };
  });
  return changed ? next : null;
}

function addChecklist(
  board: Board,
  action: BoardScoped<AddChecklistAction>,
  options: ReduceOptions,
): Board | null {
  const title = clampText(action.title.trim(), LIMITS.checklistTitle);
  if (!title) return null;
  return patchChecklists(
    board,
    action,
    (checklists) =>
      checklists.length >= LIMITS.checklistsPerCard ||
      checklists.some((c) => c.id === action.newChecklistId)
        ? null
        : [...checklists, { id: action.newChecklistId, title, items: [] }],
    options,
    { type: "checklist-added", detail: title },
  );
}

function renameChecklist(
  board: Board,
  action: BoardScoped<RenameChecklistAction>,
  options: ReduceOptions,
): Board | null {
  const title = clampText(action.title.trim(), LIMITS.checklistTitle);
  return patchChecklists(
    board,
    action,
    (checklists) => {
      if (!title) return null;
      const next = checklists.map((checklist) =>
        checklist.id === action.checklistId
          ? { ...checklist, title }
          : checklist,
      );
      return next.some((c, i) => c !== checklists[i]) ? next : null;
    },
    options,
    { type: "checklist-renamed", detail: title },
  );
}

function deleteChecklist(
  board: Board,
  action: BoardScoped<DeleteChecklistAction>,
  options: ReduceOptions,
): Board | null {
  const title = cardOf(board, action.cardId)?.checklists?.find(
    (c) => c.id === action.checklistId,
  )?.title;
  return patchChecklists(
    board,
    action,
    (checklists) =>
      checklists.some((c) => c.id === action.checklistId)
        ? checklists.filter((c) => c.id !== action.checklistId)
        : null,
    options,
    { type: "checklist-removed", detail: title },
  );
}

function addChecklistItem(
  board: Board,
  action: BoardScoped<AddChecklistItemAction>,
  options: ReduceOptions,
): Board | null {
  const text = clampText(action.text.trim(), LIMITS.checklistItem);
  if (!text) return null;
  return patchChecklists(
    board,
    action,
    (checklists) =>
      mapChecklistItems(checklists, action.checklistId, (items) =>
        items.length >= LIMITS.itemsPerChecklist ||
        items.some((item) => item.id === action.newItemId)
          ? null
          : [...items, { id: action.newItemId, text, done: false }],
      ),
    options,
    { type: "checklist-item-added", detail: text },
  );
}

function setChecklistItemDone(
  board: Board,
  action: BoardScoped<SetChecklistItemDoneAction>,
  options: ReduceOptions,
): Board | null {
  const item = cardOf(board, action.cardId)
    ?.checklists?.find((c) => c.id === action.checklistId)
    ?.items.find((i) => i.id === action.itemId);
  return patchChecklists(
    board,
    action,
    (checklists) =>
      mapChecklistItems(checklists, action.checklistId, (items) => {
        const next = items.map((entry) =>
          entry.id === action.itemId && entry.done !== action.done
            ? { ...entry, done: action.done }
            : entry,
        );
        return next.some((entry, i) => entry !== items[i]) ? next : null;
      }),
    options,
    {
      type: action.done ? "checklist-item-checked" : "checklist-item-unchecked",
      detail: item?.text,
    },
  );
}

function renameChecklistItem(
  board: Board,
  action: BoardScoped<RenameChecklistItemAction>,
  options: ReduceOptions,
): Board | null {
  const text = clampText(action.text.trim(), LIMITS.checklistItem);
  if (!text) return null;
  return patchChecklists(
    board,
    action,
    (checklists) =>
      mapChecklistItems(checklists, action.checklistId, (items) => {
        const next = items.map((item) =>
          item.id === action.itemId ? { ...item, text } : item,
        );
        return next.some((item, i) => item !== items[i]) ? next : null;
      }),
    options,
    { type: "checklist-item-renamed", detail: text },
  );
}

function deleteChecklistItem(
  board: Board,
  action: BoardScoped<DeleteChecklistItemAction>,
  options: ReduceOptions,
): Board | null {
  const text = cardOf(board, action.cardId)
    ?.checklists?.find((c) => c.id === action.checklistId)
    ?.items.find((i) => i.id === action.itemId)?.text;
  return patchChecklists(
    board,
    action,
    (checklists) =>
      mapChecklistItems(checklists, action.checklistId, (items) =>
        items.some((item) => item.id === action.itemId)
          ? items.filter((item) => item.id !== action.itemId)
          : null,
      ),
    options,
    { type: "checklist-item-removed", detail: text },
  );
}

/** Set (or clear) a card's due date — `undefined` drops the field entirely. */
function setCardDueDate(
  board: Board,
  action: BoardScoped<SetCardDueDateAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;
  const dueDate =
    action.dueDate !== undefined && Number.isFinite(action.dueDate)
      ? action.dueDate
      : undefined;
  if (dueDate === target.dueDate) return board;
  let nextCard: Card = { ...target, updatedAt: cardStamp(action) };
  if (dueDate === undefined) {
    // Drop the field entirely (no `dueDate: undefined` key left behind).
    delete nextCard.dueDate;
    nextCard = appendActivity(nextCard, "due-date-removed", action, 0, options);
  } else {
    nextCard.dueDate = dueDate;
    nextCard = appendActivity(nextCard, "due-date-set", action, 0, options);
  }
  return {
    ...board,
    cards: {
      ...board.cards,
      [action.cardId]: nextCard,
    },
  };
}

/**
 * Set a card's priority (TASK-45). The default "medium" is not stored —
 * the field is dropped entirely so cards only carry a priority when it
 * differs (mirrors the optional-field convention).
 */
function setCardPriority(
  board: Board,
  action: BoardScoped<SetCardPriorityAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;
  // Defensive: unknown values fall back to the default (validate.ts already
  // rejects them; imports and stale replays stay safe either way).
  const priority = (CARD_PRIORITIES as readonly string[]).includes(
    action.priority,
  )
    ? action.priority
    : DEFAULT_CARD_PRIORITY;
  if (priority === (target.priority ?? DEFAULT_CARD_PRIORITY)) return board;
  let nextCard: Card = { ...target, updatedAt: cardStamp(action) };
  if (priority === DEFAULT_CARD_PRIORITY) {
    // Drop the field entirely (no `priority: "medium"` key left behind).
    delete nextCard.priority;
  } else {
    nextCard.priority = priority;
  }
  nextCard = appendActivity(
    nextCard,
    "priority-set",
    action,
    0,
    options,
    priority,
  );
  return {
    ...board,
    cards: {
      ...board.cards,
      [action.cardId]: nextCard,
    },
  };
}

/**
 * Set a card's assignee (TASK-49). `null` (or a blank id) clears the
 * assignment — the field is dropped entirely (optional-field convention).
 * The server validates that the id is an active board member before this
 * runs; the reducer itself only checks shape, so undo replays of
 * historical states (a member who has since left) still apply. The
 * activity's `detail` carries the raw id, or `""` when unassigned — the
 * UI resolves it to a member name.
 */
function setCardAssign(
  board: Board,
  action: BoardScoped<SetCardAssignAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;
  const assigneeId =
    action.assigneeId !== null && action.assigneeId.trim() !== ""
      ? action.assigneeId
      : null;
  if ((target.assigneeId ?? null) === assigneeId) return board;
  let nextCard: Card = { ...target, updatedAt: cardStamp(action) };
  if (assigneeId === null) {
    // Drop the field entirely (no `assigneeId: null` key left behind).
    delete nextCard.assigneeId;
  } else {
    nextCard.assigneeId = assigneeId;
  }
  nextCard = appendActivity(
    nextCard,
    "assignee-set",
    action,
    0,
    options,
    assigneeId ?? "",
  );
  return {
    ...board,
    cards: {
      ...board.cards,
      [action.cardId]: nextCard,
    },
  };
}

/**
 * Claim a card with a lease (TASK-157), or release it (`claimedBy: null`).
 * Value-carrying and shape-only: the expiry is exactly what the action
 * carries, so a history replay restores it verbatim. Whether the lease is
 * still live for *another* member — the atomic "do not steal" rule — is the
 * server's call (`assertClaimIsFree`), not the reducer's.
 */
function claimCard(
  board: Board,
  action: BoardScoped<ClaimCardAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;
  const claimedBy =
    action.claimedBy !== null && action.claimedBy.trim() !== ""
      ? action.claimedBy
      : null;
  const leaseUntil = claimedBy === null ? null : action.leaseUntil;
  const sameClaim =
    (target.claimedBy ?? null) === claimedBy &&
    (target.leaseUntil ?? null) === leaseUntil;
  if (sameClaim) return board;
  let nextCard: Card = { ...target, updatedAt: cardStamp(action) };
  if (claimedBy === null || leaseUntil === null) {
    // Drop the fields entirely (optional-field convention).
    delete nextCard.claimedBy;
    delete nextCard.leaseUntil;
    nextCard = appendActivity(nextCard, "claim-released", action, 0, options);
  } else {
    nextCard.claimedBy = claimedBy;
    nextCard.leaseUntil = leaseUntil;
    nextCard = appendActivity(
      nextCard,
      "claimed",
      action,
      0,
      options,
      String(leaseUntil),
    );
  }
  return {
    ...board,
    cards: {
      ...board.cards,
      [action.cardId]: nextCard,
    },
  };
}

/**
 * Sanitize one task-spec list (TASK-157): trim each item, drop the blank
 * ones, clamp each to `LIMITS.taskSpecItem` and cap the count at
 * `LIMITS.taskSpecItems`. The reducer is the last line of defense — the UI
 * and the strict API validator clamp or reject first.
 */
function cleanTaskSpecList(items: readonly string[]): string[] {
  return items
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .map((item) => clampText(item, LIMITS.taskSpecItem))
    .slice(0, LIMITS.taskSpecItems);
}

/** Does a card already hold exactly this (cleaned) task-spec list? */
function sameTaskSpecList(
  current: string[] | undefined,
  next: readonly string[],
): boolean {
  if (current === undefined) return next.length === 0;
  return (
    current.length === next.length &&
    current.every((item, index) => item === next[index])
  );
}

/**
 * Set a card's machine-readable task contract (TASK-157): the acceptance
 * criteria and/or the definition of done, each an independent optional
 * field. Omitting a field leaves it unchanged; an empty (or all-blank) list
 * clears it — the optional-field convention. Values are trimmed, de-blanked,
 * clamped and capped, so a hand-dispatched command cannot smuggle oversized
 * text past the collection limits.
 */
function setCardTaskSpec(
  board: Board,
  action: BoardScoped<SetCardTaskSpecAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;
  let nextCard: Card = { ...target };
  let changed = false;
  if (action.acceptanceCriteria !== undefined) {
    const list = cleanTaskSpecList(action.acceptanceCriteria);
    if (list.length === 0) {
      if (nextCard.acceptanceCriteria !== undefined) {
        delete nextCard.acceptanceCriteria;
        changed = true;
      }
    } else if (!sameTaskSpecList(nextCard.acceptanceCriteria, list)) {
      nextCard.acceptanceCriteria = list;
      changed = true;
    }
  }
  if (action.definitionOfDone !== undefined) {
    const list = cleanTaskSpecList(action.definitionOfDone);
    if (list.length === 0) {
      if (nextCard.definitionOfDone !== undefined) {
        delete nextCard.definitionOfDone;
        changed = true;
      }
    } else if (!sameTaskSpecList(nextCard.definitionOfDone, list)) {
      nextCard.definitionOfDone = list;
      changed = true;
    }
  }
  if (!changed) return board;
  nextCard = { ...nextCard, updatedAt: cardStamp(action) };
  nextCard = appendActivity(nextCard, "task-spec-changed", action, 0, options);
  return {
    ...board,
    cards: {
      ...board.cards,
      [action.cardId]: nextCard,
    },
  };
}

/**
 * Add a link row on the source card (TASK-46). Guards: known cards, no
 * self-link, one link per unordered pair, the source card's row cap, and —
 * for `blocks` — no cycle. Inverses step past the guards (they put back
 * what was just taken away, doctrine of `BoardScopedAction.inverse`).
 * The activity lands on the source card only; the target's face shows the
 * state change as the red "Blocked" badge / its own link counter.
 */
function addCardLink(
  board: Board,
  action: BoardScoped<AddCardLinkAction>,
  options: ReduceOptions,
): Board {
  const source = cardOf(board, action.cardId);
  if (!source) return board;
  const target = cardOf(board, action.targetCardId);
  if (!target || target.id === source.id) return board;
  if (!isCardLinkType(action.linkType)) return board;
  const links = source.links ?? [];
  if (guarded(action) && links.length >= LIMITS.linksPerCard) return board;
  if (guarded(action)) {
    // One link per unordered pair — either direction, any type; and a
    // fresh "blocks" edge must not close a circular dependency. Both rules
    // live in `card-links.ts`, shared with the UI and the server guards.
    if (hasLinkedPair(board.cards, source.id, target.id)) return board;
    if (
      wouldCloseBlocksCycle(board.cards, source.id, target.id, action.linkType)
    ) {
      return board;
    }
  }
  const link: CardLink = {
    id: action.linkId,
    type: action.linkType,
    targetCardId: target.id,
  };
  const sourceCard: Card = {
    ...source,
    links: [...links, link],
    updatedAt: cardStamp(action),
    ...(source.readModel !== undefined
      ? {
          readModel: {
            ...source.readModel,
            linkCount: source.readModel.linkCount + 1,
          },
        }
      : {}),
  };
  const nextCard = appendActivity(
    sourceCard,
    "link-added",
    action,
    0,
    options,
    target.title,
  );
  const cards = { ...board.cards, [source.id]: nextCard };
  const sourceColumnId = cardColumnId(board.columns, source.id);
  const sourceDone =
    sourceColumnId !== undefined &&
    workflowDoneColumnIds(board).includes(sourceColumnId);
  if (target.readModel !== undefined) {
    cards[target.id] = {
      ...target,
      readModel: {
        ...target.readModel,
        linkCount: target.readModel.linkCount + 1,
        ...(action.linkType === "blocks" &&
        source.archivedAt === undefined &&
        !sourceDone
          ? { blocked: true }
          : {}),
      },
      ...(target.readModel.detailLoaded
        ? {
            incomingLinks: [
              ...(target.incomingLinks ?? []),
              {
                id: link.id,
                type: link.type,
                fromCardId: source.id,
                fromArchived: source.archivedAt !== undefined,
                fromDone: sourceDone,
              },
            ],
          }
        : {}),
    };
  }
  return { ...board, cards };
}

/**
 * Remove one link row by id. Links live on their source card, so removal
 * only touches that card; the target is untouched (its "blocked by" view
 * is computed from the sources). Removing the last link drops the field
 * entirely (no `links: []` left behind). The target's title is snapshotted
 * into the feed so history stays readable after the target is renamed —
 * or deleted, which leaves the sentence without a name (dangling row).
 */
function removeCardLink(
  board: Board,
  action: BoardScoped<RemoveCardLinkAction>,
  options: ReduceOptions,
): Board {
  const source = cardOf(board, action.cardId);
  const index =
    source?.links?.findIndex((link) => link.id === action.linkId) ?? -1;
  if (source === undefined || index === -1) {
    // A summary source (or a page the client has not loaded) has the link
    // counter but not the row. The action still names the other end, so the
    // target's degree/reverse row can be kept current; never invent a row
    // on the source.
    if (source?.readModel === undefined) return board;
    const cards = {
      ...board.cards,
      [source.id]: {
        ...source,
        readModel: {
          ...source.readModel,
          linkCount: Math.max(0, source.readModel.linkCount - 1),
        },
      },
    };
    dropTargetLinkFact(board, cards, action.targetCardId, action.linkId);
    return { ...board, cards };
  }
  const links = source.links ?? [];
  const removed = links[index];
  const targetTitle = cardOf(board, removed.targetCardId)?.title;
  const nextLinks = links.filter((_, i) => i !== index);
  const nextCard: Card = {
    ...source,
    updatedAt: cardStamp(action),
    ...(source.readModel !== undefined
      ? {
          readModel: {
            ...source.readModel,
            linkCount: Math.max(0, source.readModel.linkCount - 1),
          },
        }
      : {}),
  };
  if (nextLinks.length === 0) {
    delete nextCard.links;
  } else {
    nextCard.links = nextLinks;
  }
  const stampedCard = appendActivity(
    nextCard,
    "link-removed",
    action,
    0,
    options,
    targetTitle,
  );
  const cards = { ...board.cards, [source.id]: stampedCard };
  dropTargetLinkFact(board, cards, removed.targetCardId, removed.id);
  return { ...board, cards };
}

/** Apply one removed relation to the target's summary/detail facts. */
function dropTargetLinkFact(
  board: Board,
  cards: Board["cards"],
  targetId: string,
  linkId: string,
): void {
  const target = cards[targetId];
  if (target?.readModel === undefined) return;
  const linkCount = Math.max(0, target.readModel.linkCount - 1);
  // A summary target cannot tell which of its remaining relations block;
  // keep the server fact unless the degree is now zero. A detail target has
  // the complete reverse rows and is recomputed exactly.
  const blocked = target.readModel.detailLoaded
    ? hasActiveIncomingBlock(linkScope(board, cards), target, linkId)
    : linkCount === 0
      ? false
      : target.readModel.blocked;
  cards[target.id] = {
    ...target,
    readModel: { ...target.readModel, linkCount, blocked },
    ...(target.readModel.detailLoaded
      ? {
          incomingLinks: (target.incomingLinks ?? []).filter(
            (entry) => entry.id !== linkId,
          ),
        }
      : {}),
  };
}

/** A cover is valid when its type/value pair is one the app can render. */
function isValidCover(cover: unknown): cover is CardCover {
  if (typeof cover !== "object" || cover === null) return false;
  const c = cover as Partial<CardCover>;
  if (c.type === "color") {
    return (COVER_COLORS as readonly string[]).includes(c.value as string);
  }
  if (c.type === "gradient") {
    return (COVER_GRADIENTS as readonly string[]).includes(c.value as string);
  }
  return false;
}

/** Structural equality for covers (cheap, avoids a needless commit). */
function isSameCover(
  a: CardCover | undefined,
  b: CardCover | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.type === b.type && a.value === b.value;
}

/**
 * Set (or clear) a card's cover — `undefined` drops the field entirely.
 * A malformed `cover` (wrong type/value) is treated as removal so a
 * hand-edited import cannot poison the render.
 */
function setCardCover(
  board: Board,
  action: BoardScoped<SetCardCoverAction>,
  options: ReduceOptions,
): Board {
  const target = cardOf(board, action.cardId);
  if (!target) return board;
  const cover = isValidCover(action.cover) ? action.cover : undefined;
  if (isSameCover(cover, target.cover)) return board;
  const stamped: Card = { ...target, updatedAt: cardStamp(action) };
  if (cover === undefined) {
    // Drop the field entirely (no `cover: undefined` key left behind).
    delete stamped.cover;
  } else {
    stamped.cover = cover;
  }
  const nextCard = appendActivity(
    stamped,
    cover === undefined ? "cover-removed" : "cover-set",
    action,
    0,
    options,
  );
  return {
    ...board,
    cards: {
      ...board.cards,
      [action.cardId]: nextCard,
    },
  };
}

/**
 * Move a card between (or within) columns, inserting at `toIndex`.
 *
 * The board, not the command, says where the card is: `fromColumnId` must
 * name the column that actually holds it, and `fromIndex` is never read.
 * A stale `fromColumnId` — a concurrent writer moved the card first, or a
 * hand-crafted command — is a no-op rather than an insert into `to` that
 * leaves the original in place (one card in two columns on every viewer).
 * An archived card sits in no column, so it cannot be moved either.
 */
function moveCard(
  board: Board,
  action: BoardScoped<MoveCardAction>,
  options: ReduceOptions,
): Board {
  const card = cardOf(board, action.cardId);
  if (!card || card.archivedAt !== undefined) return board;
  const from = board.columns.find((c) => c.cardIds.includes(action.cardId));
  if (!from || from.id !== action.fromColumnId) return board;
  const to = board.columns.find((c) => c.id === action.toColumnId);
  if (!to) return board;
  const sameColumn = from.id === to.id;

  if (!canSetCardEpic(board, action.epicId, card.epicId, action.inverse))
    return board;
  const nextEpicId =
    action.epicId === undefined ? card.epicId : (action.epicId ?? undefined);
  const membershipChanged = card.epicId !== nextEpicId;

  // Workflow structure + card conditions, checked before WIP so a blocked
  // transition is not masked by a full destination. The role is deliberately
  // not passed: the reducer must produce the same board for every viewer, so
  // role enforcement belongs to the UI pre-check and the server. An inverse
  // move is applied optimistically here; the server decides whether the
  // current workflow still allows the undo (a 409 rolls it back).
  if (!sameColumn && guarded(action)) {
    const decision = evaluateTransition(board, action.cardId, to.id);
    if (!decision.allowed) return board;
  }

  // A full (WIP-limited) destination refuses cards from other columns, and
  // no move — inverse or not — pushes a column past the absolute cap.
  if (!sameColumn) {
    if (to.cardIds.length >= LIMITS.cardsPerColumn) return board;
    if (guarded(action) && atWipLimit(to, true)) return board;
  }

  const columns = board.columns.map((col) => {
    if (col.id !== from.id && col.id !== to.id) return col;
    // Remove from the source column first (no same-column moves).
    let next = col.cardIds.filter((id) => id !== action.cardId);
    if (col.id === to.id) {
      const at = clamp(action.toIndex, 0, next.length);
      next = [...next.slice(0, at), action.cardId, ...next.slice(at)];
    }
    return { ...col, cardIds: next };
  });

  // A drop that lands the card back where it was (an out-of-range index
  // clamped onto its own position) must not count as a change: it would
  // bump `updatedAt` and cost the user an undo step for nothing.
  const orderChanged = !sameCardOrder(board.columns, columns);
  if (!orderChanged && !membershipChanged) return board;

  // Cross-column moves land in the feed; same-column reorders don't
  // (they're pure layout, not progress).
  let cards = board.cards;
  if (!sameColumn || membershipChanged) {
    const next = membershipChanged
      ? { ...withCardEpic(card, nextEpicId), updatedAt: cardStamp(action) }
      : card;
    const epicTitle = membershipChanged
      ? epicOf(board, nextEpicId ?? card.epicId)?.title
      : undefined;
    const type = orderChanged
      ? "moved"
      : nextEpicId === undefined
        ? "epic-removed"
        : "epic-set";
    const detail = type === "moved" ? to.title : epicTitle;
    cards = {
      ...board.cards,
      [action.cardId]: appendActivity(next, type, action, 0, options, detail),
    };
  }

  const nextColumns = orderChanged ? columns : board.columns;
  // Crossing the Done boundary changes which outgoing `blocks` rows are
  // active. The link rows stay; only the targets' derived facts move.
  if (!sameColumn) {
    const doneBefore = new Set(workflowDoneColumnIds(board));
    const doneAfter = new Set(
      workflowDoneColumnIds({ ...board, columns: nextColumns }),
    );
    if (doneBefore.has(from.id) !== doneAfter.has(to.id)) {
      cards = recomputeBlockedFacts({
        ...board,
        columns: nextColumns,
        cards,
      });
    }
  }

  return { ...board, columns: nextColumns, cards };
}

/** Reorder columns with arrayMove semantics (like @dnd-kit's arrayMove). */
/**
 * Sort a column's cards by a criterion. `cardIds` is the manual order —
 * sorting rewrites it, and any later drag simply overwrites it again
 * (manual order always wins, no "sort mode" to remember).
 * Due-date sorts float undated cards to the bottom; title compares
 * case-insensitively; priority follows the shared ladder (most urgent first)
 * and treats an unset priority as the default. Equal keys keep their manual
 * relative order (the sort is stable).
 */
function sortColumn(board: Board, action: SortColumnAction): Board {
  const column = board.columns.find((c) => c.id === action.columnId);
  if (!column) return board;
  const sorted = [...column.cardIds].sort((aId, bId) => {
    const a = cardOf(board, aId);
    const b = cardOf(board, bId);
    if (!a || !b) return 0;
    switch (action.sortBy) {
      case "createdAt":
        return a.createdAt - b.createdAt;
      case "dueDate": {
        const ad = a.dueDate ?? Number.POSITIVE_INFINITY;
        const bd = b.dueDate ?? Number.POSITIVE_INFINITY;
        if (ad !== bd) return ad - bd;
        // Same/no date — fall back to creation order for stability.
        return a.createdAt - b.createdAt;
      }
      case "title":
        return a.title.localeCompare(b.title, undefined, {
          sensitivity: "base",
        });
      case "priority": {
        // `CARD_PRIORITIES` is ordered most → least urgent, so index order is
        // the sort order. Unset cards rank exactly as the default.
        const ar = CARD_PRIORITIES.indexOf(a.priority ?? DEFAULT_CARD_PRIORITY);
        const br = CARD_PRIORITIES.indexOf(b.priority ?? DEFAULT_CARD_PRIORITY);
        return ar - br;
      }
    }
  });
  if (sorted.every((id, i) => id === column.cardIds[i])) return board;
  return {
    ...board,
    columns: board.columns.map((c) =>
      c.id === column.id ? { ...c, cardIds: sorted } : c,
    ),
  };
}

/**
 * Rewrite a column's card order outright.
 *
 * A *fresh* command accepts only a permutation of what the column already
 * holds, so a hand-edited command cannot drop, duplicate or smuggle in a
 * card. TASK-97: an *inverse* (undo of a reorder/sort) is never refused —
 * the doctrine is that an inverse adds nothing, so it must apply even when
 * the column gained or lost cards since. It keeps the remembered relative
 * order for the cards that still exist and appends the rest where they are,
 * which still never drops or duplicates a card.
 */
function setColumnCardOrder(
  board: Board,
  action: BoardScoped<SetColumnCardOrderAction>,
): Board {
  const column = board.columns.find((c) => c.id === action.columnId);
  if (!column) return board;
  const { cardIds } = action;
  const current = new Set(column.cardIds);
  let nextOrder: string[];
  if (guarded(action)) {
    if (cardIds.length !== column.cardIds.length) return board;
    if (new Set(cardIds).size !== cardIds.length) return board;
    if (!cardIds.every((id) => current.has(id))) return board;
    nextOrder = [...cardIds];
  } else {
    const seen = new Set<string>();
    nextOrder = [];
    for (const id of cardIds) {
      if (!current.has(id) || seen.has(id)) continue;
      seen.add(id);
      nextOrder.push(id);
    }
    // Cards the column gained since the undone command keep their place at
    // the end — the undo only rewinds the cards it remembers.
    for (const id of column.cardIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      nextOrder.push(id);
    }
  }
  if (nextOrder.every((id, i) => id === column.cardIds[i])) return board;
  return {
    ...board,
    columns: board.columns.map((c) =>
      c.id === column.id ? { ...c, cardIds: nextOrder } : c,
    ),
  };
}

/** Does any column of the board list `cardId`? */
function isPlaced(board: Board, cardId: string): boolean {
  return board.columns.some((column) => column.cardIds.includes(cardId));
}

/**
 * Put a card back exactly as it was, at its old position. The card object
 * travels in the command (the frontend has nowhere else to keep it), so no
 * data is invented here — `updatedAt`, `archivedAt` and the activity feed
 * come back untouched. A card with no `columnId` was archived when it was
 * deleted and belongs to no column.
 *
 * A restore only ever puts back what is gone: an id that still names a
 * card (or that a column still lists) is refused rather than overwritten,
 * and the two shapes must agree — a live card goes into a column, an
 * archived one into none. A column-less live card would be invisible yet
 * unbounded, the one way around `cardsPerColumn`. The per-column cap
 * itself holds even for an inverse; only the WIP limit steps aside.
 */
function restoreCard(
  board: Board,
  action: BoardScoped<RestoreCardAction>,
): Board {
  const { card } = action;
  if (!isFreshCardId(board, card.id) || isPlaced(board, card.id)) return board;
  if ((action.columnId === undefined) !== (card.archivedAt !== undefined)) {
    return board;
  }
  const column =
    action.columnId === undefined
      ? undefined
      : board.columns.find((c) => c.id === action.columnId);
  if (action.columnId !== undefined && !column) return board;
  if (column) {
    if (column.cardIds.length >= LIMITS.cardsPerColumn) return board;
    if (guarded(action) && atWipLimit(column, true)) return board;
  }
  const restoredCard: Card =
    card.title.trim() === "" ? { ...card, title: UNTITLED_CARD_TITLE } : card;
  const cards = { ...board.cards, [card.id]: restoredCard };
  const columns = column
    ? board.columns.map((c) =>
        c.id === column.id
          ? {
              ...c,
              cardIds: insertAt(
                c.cardIds,
                clamp(action.index ?? c.cardIds.length, 0, c.cardIds.length),
                card.id,
              ),
            }
          : c,
      )
    : board.columns;
  const restoredBoard: Board = { ...board, columns };
  // The card row (and therefore its relations) survived the soft delete;
  // bring the degree — and, for a live card, the blocked fact — back.
  attachSourceLinks(
    restoredBoard,
    restoredCard,
    cards,
    column !== undefined &&
      workflowDoneColumnIds(restoredBoard).includes(column.id),
  );
  attachIncomingLinks(restoredBoard, restoredCard, cards);
  return {
    ...restoredBoard,
    ...(board.archivedCardIds !== undefined
      ? {
          archivedCardIds:
            card.archivedAt !== undefined
              ? [...new Set([...board.archivedCardIds, card.id])]
              : board.archivedCardIds.filter((id) => id !== card.id),
        }
      : {}),
    cards,
  };
}

/**
 * Put a deleted column back at its index, with the cards it took down.
 *
 * Everything it brings back must be gone from the board: its id, and every
 * card it lists. Otherwise a crafted restore takes over a live card — the
 * snapshot overwrites it and the card ends up in two columns. The payload
 * cards must all belong to the column (a card outside it would be an
 * invisible extra). Board- and column-size caps hold even for an inverse.
 */
function restoreColumn(
  board: Board,
  action: BoardScoped<RestoreColumnAction>,
): Board {
  const { column } = action;
  if (board.columns.some((c) => c.id === column.id)) return board;
  if (board.columns.length >= LIMITS.columnsPerBoard) return board;
  const listed = new Set(column.cardIds);
  if (listed.size !== column.cardIds.length) return board;
  if (listed.size > LIMITS.cardsPerColumn) return board;
  if (
    column.cardIds.some(
      (id) => !isFreshCardId(board, id) || isPlaced(board, id),
    )
  ) {
    return board;
  }
  const payload = new Set(action.cards.map((card) => card.id));
  if (payload.size !== action.cards.length) return board;
  if (!action.cards.every((card) => listed.has(card.id))) return board;
  const cards = { ...board.cards };
  for (const card of action.cards) cards[card.id] = card;
  const columns = insertAt(
    board.columns,
    clamp(action.index, 0, board.columns.length),
    column,
  );
  const restoredBoard: Board = { ...board, columns };
  const columnDone = workflowDoneColumnIds(restoredBoard).includes(column.id);
  for (const card of action.cards) {
    attachSourceLinks(restoredBoard, card, cards, columnDone);
  }
  for (const card of action.cards) {
    attachIncomingLinks(restoredBoard, card, cards);
  }
  return {
    ...restoredBoard,
    cards,
  };
}

/** Put a deleted label back at its index, re-attached where it was. */
function restoreLabel(
  board: Board,
  action: BoardScoped<RestoreLabelAction>,
): Board {
  const { label } = action;
  if (board.labels.some((l) => l.id === label.id)) return board;
  if (guarded(action) && board.labels.length >= LIMITS.labelsPerBoard) {
    return board;
  }
  const cards = { ...board.cards };
  for (const { cardId, index, updatedAt } of action.assignments ?? []) {
    const card = Object.hasOwn(cards, cardId) ? cards[cardId] : undefined;
    if (!card || card.labelIds.includes(label.id)) continue;
    if (guarded(action) && card.labelIds.length >= LIMITS.labelsPerCard) {
      continue;
    }
    cards[cardId] = {
      ...card,
      labelIds: insertAt(
        card.labelIds,
        clamp(index, 0, card.labelIds.length),
        label.id,
      ),
      // TASK-183.3: a restore rewrites card content, so it stamps the card
      // like any other mutation. The inverse carries the pre-delete stamp;
      // a pre-183.3 inverse has none and falls back to the command stamp.
      updatedAt: updatedAt ?? cardStamp(action),
    };
  }
  return {
    ...board,
    labels: insertAt(
      board.labels,
      clamp(action.index, 0, board.labels.length),
      label,
    ),
    cards,
  };
}

/** Put a deleted checklist back on its card, at its old position. */
function restoreChecklist(
  board: Board,
  action: BoardScoped<RestoreChecklistAction>,
  options: ReduceOptions,
): Board | null {
  return patchChecklists(
    board,
    action,
    (checklists) =>
      checklists.some((c) => c.id === action.checklist.id) ||
      (guarded(action) && checklists.length >= LIMITS.checklistsPerCard)
        ? null
        : insertAt(
            checklists,
            clamp(action.index, 0, checklists.length),
            action.checklist,
          ),
    options,
  );
}

/** Put a deleted checklist item back, at its old position. */
function restoreChecklistItem(
  board: Board,
  action: BoardScoped<RestoreChecklistItemAction>,
  options: ReduceOptions,
): Board | null {
  return patchChecklists(
    board,
    action,
    (checklists) =>
      mapChecklistItems(checklists, action.checklistId, (items) =>
        items.some((item) => item.id === action.item.id) ||
        (guarded(action) && items.length >= LIMITS.itemsPerChecklist)
          ? null
          : insertAt(items, clamp(action.index, 0, items.length), action.item),
      ),
    options,
  );
}

/**
 * Put a column's bulk-archived cards back, in their old order. Cards the
 * column gained in the meantime keep their place at the end — this is a
 * compensation for one command, not a snapshot of the whole column.
 *
 * The cards in the payload are authoritative: whatever `cardIds` does not
 * list is taken out of the column. So the command undoes itself — pass the
 * previous card objects and the previous order and the column is exactly
 * where it was.
 */
function restoreColumnCards(
  board: Board,
  action: BoardScoped<RestoreColumnCardsAction>,
): Board {
  const column = board.columns.find((c) => c.id === action.columnId);
  if (!column) return board;
  const own = new Set(column.cardIds);
  const written = new Set(action.cards.map((card) => card.id));
  if (written.size !== action.cards.length) return board;
  // Rewind only: every card in the payload must still be on the board, and
  // not live in *another* column — writing it here would put one card in
  // two columns and overwrite whatever was done to it there. A hand-made
  // payload that would conjure new cards is refused the same way.
  for (const card of action.cards) {
    if (!cardOf(board, card.id)) return board;
    if (!own.has(card.id) && isPlaced(board, card.id)) return board;
  }
  const cards = { ...board.cards };
  // Archive undo only owns placement and archive metadata. The current
  // row may contain edits made since the original snapshot was captured.
  for (const snapshot of action.cards) {
    const current = cards[snapshot.id];
    const restored = { ...current };
    if (snapshot.archivedAt === undefined) delete restored.archivedAt;
    else restored.archivedAt = snapshot.archivedAt;
    if (snapshot.archivedFromColumnId === undefined)
      delete restored.archivedFromColumnId;
    else restored.archivedFromColumnId = snapshot.archivedFromColumnId;
    if (
      current.updatedAt === current.archivedAt ||
      snapshot.archivedAt !== undefined
    ) {
      restored.updatedAt = snapshot.updatedAt;
      if (snapshot.activity === undefined) delete restored.activity;
      else restored.activity = snapshot.activity;
    }
    cards[snapshot.id] = restored;
  }
  // RESTORE_COLUMN_CARDS changes archive state; unarchived cards block their
  // targets again unless the column is Done, archived ones stop blocking
  // (the degree is unchanged).
  const columnDone = workflowDoneColumnIds(board).includes(column.id);
  for (const { id } of action.cards) {
    const card = cards[id];
    updateTargetsForArchivedSource(
      board,
      card,
      cards,
      card.archivedAt !== undefined,
      card.archivedAt === undefined && columnDone,
    );
  }
  // The order may only place cards this command rewrote live, or that the
  // column already holds — never a card that sits elsewhere or stays
  // archived — and each of them once.
  const restored = [
    ...new Set(
      action.cardIds.filter((id) =>
        written.has(id) ? cards[id].archivedAt === undefined : own.has(id),
      ),
    ),
  ];
  const kept = new Set(restored);
  // Kept: what the column gained meanwhile. Dropped: cards this command
  // rewrote but left out of the order (they go back to the archive).
  const extras = column.cardIds.filter(
    (id) => !kept.has(id) && !written.has(id),
  );
  const cardIds = [...restored, ...extras];
  // The absolute cap holds even for an inverse (the WIP limit does not).
  if (cardIds.length > LIMITS.cardsPerColumn) return board;
  if (
    cardIds.length === column.cardIds.length &&
    cardIds.every((id, i) => id === column.cardIds[i]) &&
    action.cards.every((card) => cardOf(board, card.id) === card)
  ) {
    return board;
  }
  let archivedCardIds: string[] | undefined;
  if (board.archivedCardIds !== undefined) {
    const archived = new Set(board.archivedCardIds);
    for (const card of action.cards) {
      if (card.archivedAt !== undefined) archived.add(card.id);
      else archived.delete(card.id);
    }
    archivedCardIds = [...archived];
  }
  return {
    ...board,
    ...(archivedCardIds !== undefined ? { archivedCardIds } : {}),
    columns: board.columns.map((c) =>
      c.id === column.id ? { ...c, cardIds } : c,
    ),
    cards,
  };
}

/**
 * Set (or clear) a column's WIP limit — `undefined` drops the field
 * entirely. The value is clamped to 1…LIMITS.wipLimitMax so hand-edited
 * imports/console dispatches cannot poison the UI.
 */
function setColumnWipLimit(
  board: Board,
  action: SetColumnWipLimitAction,
): Board {
  const column = board.columns.find((c) => c.id === action.columnId);
  if (!column) return board;
  const wipLimit =
    action.wipLimit !== undefined && Number.isFinite(action.wipLimit)
      ? clamp(Math.round(action.wipLimit), 1, LIMITS.wipLimitMax)
      : undefined;
  if (wipLimit === column.wipLimit) return board;
  const columns = board.columns.map((col) => {
    if (col.id !== action.columnId) return col;
    const next = { ...col };
    if (wipLimit === undefined) {
      // Drop the field entirely (no `wipLimit: undefined` key left behind).
      delete next.wipLimit;
    } else {
      next.wipLimit = wipLimit;
    }
    return next;
  });
  return { ...board, columns };
}

function setColumnAccent(board: Board, action: SetColumnAccentAction): Board {
  const column = board.columns.find((c) => c.id === action.columnId);
  if (!column) return board;
  // A malformed accent is treated as removal, like a card cover.
  const accent = isValidCover(action.accent) ? action.accent : undefined;
  if (isSameCover(accent, column.accent)) return board;
  const columns = board.columns.map((col) => {
    if (col.id !== action.columnId) return col;
    const next = { ...col };
    if (accent === undefined) {
      // Drop the field entirely (no `accent: undefined` key left behind).
      delete next.accent;
    } else {
      next.accent = structuredClone(accent);
    }
    return next;
  });
  return { ...board, columns };
}

/**
 * Set the board-wide column accent shape. `undefined` drops the field (the
 * implicit `signature` default); an unknown shape is a no-op. A requested
 * `signature` is stored explicitly so undo can restore the exact previous
 * state even when an import carried the field.
 */
function setBoardColumnStyle(
  board: Board,
  action: SetBoardColumnStyleAction,
): Board {
  if (
    action.columnStyle !== undefined &&
    !isColumnAccentStyle(action.columnStyle)
  ) {
    return board;
  }
  const nextStyle = action.columnStyle;
  if (nextStyle === board.columnStyle) return board;
  const next = { ...board };
  if (nextStyle === undefined) {
    delete next.columnStyle;
  } else {
    next.columnStyle = nextStyle;
  }
  return next;
}

/**
 * Store (or clear) the board workflow. The action's config is canonicalized
 * through the shared shape validator, so a hand-crafted command carrying an
 * unknown field cannot land in the board JSON. An invalid config is a no-op
 * (the server validator refuses it before the reducer runs).
 */
function setBoardWorkflow(board: Board, action: SetBoardWorkflowAction): Board {
  if (action.workflow === undefined) {
    if (board.workflow === undefined && board.workflowInvalid === undefined) {
      return board;
    }
    const next = { ...board };
    delete next.workflow;
    // TASK-200.10: clearing repairs a previously unreadable workflow; the
    // warning flag must not outlive the config it described.
    delete next.workflowInvalid;
    return next;
  }
  const workflow = readBoardWorkflow(action.workflow);
  if (!workflow) return board;
  const same = JSON.stringify(workflow) === JSON.stringify(board.workflow);
  if (same && board.workflowInvalid === undefined) return board;
  const next = { ...board, workflow };
  delete next.workflowInvalid;
  return next;
}

function moveColumn(
  board: Board,
  action: BoardScoped<MoveColumnAction>,
): Board {
  if (action.fromIndex === action.toIndex) return board;
  const columns = [...board.columns];
  if (columns[action.fromIndex]?.id !== action.columnId) return board;
  const [moved] = columns.splice(action.fromIndex, 1);
  const to = clamp(action.toIndex, 0, columns.length);
  columns.splice(to, 0, moved);
  // A clamped target can land the column back on its own index.
  if (columns.every((col, i) => col === board.columns[i])) return board;
  return { ...board, columns };
}

/**
 * Bump the updated board's `updatedAt` and write it back at its position
 * (board order in the array is stable — the active board is picked by the
 * router, not by position).
 */
function commit(
  state: BoardState,
  index: number,
  board: Board,
  action: BoardScopedAction,
): BoardState {
  return state.map((b, i) =>
    i === index ? { ...board, updatedAt: boardStamp(action) } : b,
  );
}

/**
 * A summary link fact can change without stamping the target card. Merge the
 * fresh count/blocked into cached detail, keep `detailLoaded`, drop the
 * reverse rows that may now name the wrong sources, and mark them stale.
 */
function mergeFreshLinkFacts(
  existing: Card,
  incoming: Card,
  atSeq?: number,
): Card {
  const merged: Card = {
    ...existing,
    readModel: {
      ...existing.readModel!,
      linkCount: incoming.readModel?.linkCount ?? existing.readModel!.linkCount,
      blocked: incoming.readModel?.blocked ?? existing.readModel!.blocked,
      reverseLinksStale: true,
      ...(atSeq !== undefined ? { factsAtSeq: atSeq } : {}),
    },
  };
  delete merged.incomingLinks;
  return merged;
}

/**
 * Mark cached detail's reverse rows stale without dropping the body or the
 * rows. The dialog keeps its last complete view (no empty intermediate
 * flash); the link index treats the stale detail as non-authoritative and
 * keeps the fresh server `blocked` fact, and the next detail read replaces
 * the rows.
 */
function markReverseLinksStale(existing: Card): Card {
  if (
    existing.readModel === undefined ||
    existing.readModel.detailLoaded !== true ||
    existing.readModel.reverseLinksStale === true
  ) {
    return existing;
  }
  const merged: Card = {
    ...existing,
    readModel: { ...existing.readModel, reverseLinksStale: true },
  };
  return merged;
}

/**
 * Identity of the reverse relation set (ids, types, sources, archive/Done
 * state) plus the server's fresh degree and blocked fact. A summary refresh
 * can change Done membership without a new `updatedAt`; keeping those facts
 * in the identity prevents the hydration from being discarded.
 */
function sameIncomingLinks(left: Card, right: Card): boolean {
  if (
    left.readModel?.linkCount !== right.readModel?.linkCount ||
    left.readModel?.blocked !== right.readModel?.blocked
  ) {
    return false;
  }
  const key = (card: Card) =>
    (card.incomingLinks ?? [])
      .map(
        (link) =>
          `${link.id}:${link.type}:${link.fromCardId}:${link.fromArchived ? 1 : 0}:${link.fromDone ? 1 : 0}`,
      )
      .sort()
      .join("|");
  return key(left) === key(right);
}

/**
 * Undo restores the card's previous timestamp. A versioned read also
 * takes precedence over a full card created by ADD_CARD without read metadata.
 * The provider discards snapshots and page rows raced by local edits.
 */
export function isOlderCardRead(
  existing: Card,
  updatedAt: number,
  atSeq?: number,
): boolean {
  const cachedSeq = existing.readModel?.factsAtSeq;
  if (atSeq === undefined || atSeq === cachedSeq) {
    return updatedAt < existing.updatedAt;
  }
  return cachedSeq !== undefined && atSeq < cachedSeq;
}

/** A later edit to another field can make two different titles share a stamp. */
export function sameCardStamp(
  existing: Card,
  incoming: Pick<Card, "updatedAt" | "title">,
): boolean {
  return (
    existing.updatedAt === incoming.updatedAt &&
    existing.title === incoming.title
  );
}

/**
 * Merge read-model cards into a card map (TASK-200.9). Returns the same map
 * when nothing changed so the reducer can keep its identity and skip a
 * re-render. Full detail always wins over a summary; an older summary never
 * replaces a newer local card.
 */
function hydrateCards(
  board: Board,
  incoming: readonly Card[],
  atSeq?: number,
): Board["cards"] {
  const current = board.cards;
  const inScope = (id: string) =>
    board.columns.some((column) => column.cardIds.includes(id)) ||
    board.archivedCardIds?.includes(id) === true ||
    current[id]?.archivedAt !== undefined;
  let next: Board["cards"] | null = null;
  for (const card of incoming) {
    // Never add an id the summary does not place yet: a late page/detail
    // from before a move, create or delete would resurrect a card outside
    // every column.
    if (!inScope(card.id)) continue;
    const existing = cardOf(board, card.id);
    if (existing === card) continue;
    const incomingIsDetail =
      card.readModel === undefined || card.readModel.detailLoaded;
    const readSeq = atSeq ?? card.readModel?.factsAtSeq;
    if (existing && isOlderCardRead(existing, card.updatedAt, readSeq))
      continue;
    let chosen: Card;
    if (existing === undefined) {
      chosen = card;
    } else if (incomingIsDetail) {
      chosen =
        card.activity === undefined && existing.activity !== undefined
          ? { ...card, activity: existing.activity }
          : card;
      if (
        existing.readModel?.reverseLinksStale !== true &&
        sameCardStamp(existing, chosen) &&
        chosen.readModel?.detailLoaded === true &&
        existing.readModel?.detailLoaded === true &&
        sameIncomingLinks(chosen, existing)
      ) {
        continue;
      }
    } else if (
      existing.readModel === undefined ||
      existing.readModel.detailLoaded
    ) {
      // A fact-only change keeps the body and marks the reverse rows stale.
      // A stamp change invalidates the body so the dialog refetches it.
      const factsSeq = existing.readModel?.factsAtSeq;
      const factsChanged =
        existing.readModel !== undefined &&
        (existing.readModel.linkCount !== card.readModel?.linkCount ||
          existing.readModel.blocked !== card.readModel?.blocked);
      if (sameCardStamp(existing, card)) {
        if (factsChanged) {
          // At the same or an older board revision the detail is still the
          // fresher fact source; a same-stamp page cannot prove otherwise.
          if (
            factsSeq !== undefined &&
            (atSeq === undefined || atSeq <= factsSeq)
          ) {
            continue;
          }
          chosen = mergeFreshLinkFacts(existing, card, atSeq ?? factsSeq);
        } else if (
          existing.readModel !== undefined &&
          factsSeq !== undefined &&
          atSeq !== undefined &&
          atSeq > factsSeq &&
          (existing.readModel.linkCount > 0 || existing.readModel.blocked)
        ) {
          // Same count/blocked at a newer revision may still be a reverse-set
          // swap the summary cannot show: refresh rows lazily.
          chosen = markReverseLinksStale(existing);
        } else {
          continue;
        }
      } else {
        chosen = card;
      }
    } else {
      chosen = card;
    }
    next ??= { ...current };
    next[card.id] = chosen;
  }
  return next ?? current;
}

/**
 * Apply one command. `options` only changes what is *recorded* alongside
 * the result (the activity feed) — never the data itself, so the client and
 * the backend compute the same board from the same command (§7.4.1).
 */
export function boardReducer(
  state: BoardState,
  action: BoardAction,
  options: ReduceOptions = CLIENT_OPTIONS,
): BoardState {
  // Array-level actions do not target a single board.
  if (action.type === "ADD_BOARD") {
    if (!action.remote && state.length >= LIMITS.boardsCount) return state;
    return state.some((b) => b.id === action.board.id)
      ? state
      : [...state, action.board];
  }
  if (action.type === "REMOVE_BOARD") {
    // The last remaining board cannot be removed (the app always shows one).
    return state.length <= 1
      ? state
      : state.filter((b) => b.id !== action.boardId);
  }
  if (action.type === "ARCHIVE_BOARD") {
    // Archiving keeps every byte of the board — only the timestamp is set.
    // Like REMOVE_BOARD this is organizational (no per-board undo entry).
    return state.map((b) =>
      b.id === action.boardId && !b.archivedAt
        ? { ...b, archivedAt: action.at, updatedAt: action.at }
        : b,
    );
  }
  if (action.type === "UNARCHIVE_BOARD") {
    return state.map((b) => {
      if (b.id !== action.boardId || !b.archivedAt) return b;
      const { archivedAt: _archivedAt, ...rest } = b;
      return { ...rest, updatedAt: action.at };
    });
  }
  if (action.type === "IMPORT_BOARDS") {
    return action.boards;
  }

  const boardId = "boardId" in action ? action.boardId : undefined;
  const index = boardId ? state.findIndex((b) => b.id === boardId) : 0;
  const board = state[index];
  if (!board) return state;

  if (action.type === "HYDRATE_CARDS") {
    const cards = hydrateCards(board, action.cards, action.atSeq);
    return cards === board.cards
      ? state
      : state.map((b, i) => (i === index ? { ...b, cards } : b));
  }

  if (action.type === "HYDRATE_EPIC") {
    const epics = board.epics;
    if (!epics) return state;
    const existing = epics.find((epic) => epic.id === action.epic.id);
    // A detail read that predates an optimistic edit must not roll it back.
    if (!existing || existing.updatedAt > action.epic.updatedAt) return state;
    const hydrated = { ...existing, ...action.epic };
    return state.map((b, i) =>
      i === index
        ? {
            ...b,
            epics: epics.map((epic) =>
              epic.id === hydrated.id ? hydrated : epic,
            ),
          }
        : b,
    );
  }

  if (action.type === "RESTORE_BOARD") {
    // A whole-board snapshot (backup restore) — keep its timestamps
    // untouched. Undo no longer goes through here (TASK-21.7d), which is
    // also why this is the one board-scoped action without a command clock.
    //
    // The snapshot usually comes from the server aggregate, which carries no
    // card activity feed (client-only, §7.4.1; the backend derives it from
    // the command log) — replacing the board blindly would erase the feed
    // the client itself recorded, e.g. a foreign "archived" event arriving
    // right before a focus refetch. Cards that bring their own feed (the
    // failed-command rollback path snapshots local state) keep it byte for
    // byte; cards without one inherit the local feed.
    const cards: Board["cards"] = {};
    for (const [id, card] of Object.entries(action.board.cards)) {
      const local = cardOf(board, id);
      cards[id] =
        card.activity === undefined && local?.activity !== undefined
          ? { ...card, activity: local.activity }
          : card;
    }
    return state.map((b, i) => (i === index ? { ...action.board, cards } : b));
  }

  /** Commit a handler's result, or nothing when it changed nothing. */
  const committed = (next: Board | null): BoardState =>
    next === null || next === board
      ? state
      : commit(state, index, next, action);

  /**
   * Refresh derived `blocked` facts for actions that can change which
   * `blocks` rows are active: link add/remove, archive/restore, a Done
   * configuration edit or a column-order change under the last-column
   * fallback. Full-aggregate boards carry no summary facts, so this is a
   * no-op there; the UI index derives the badge from the rows instead.
   */
  const reconciled = (next: Board | null): Board | null => {
    if (next === null || next === board) return next;
    const cards = recomputeBlockedFacts(next);
    return cards === next.cards ? next : { ...next, cards };
  };

  switch (action.type) {
    case "ADD_COLUMN":
      return committed(reconciled(addColumn(board, action)));
    case "RENAME_COLUMN":
      return committed(renameColumn(board, action));
    case "DELETE_COLUMN":
      return committed(reconciled(deleteColumn(board, action)));
    case "RENAME_BOARD":
      return committed(renameBoard(board, action));
    case "ADD_EPIC":
    case "UPDATE_EPIC":
    case "SET_EPIC_STATUS":
    case "DELETE_EPIC":
    case "RESTORE_EPIC":
      return committed(reduceEpic(board, action));
    case "SET_CARD_EPIC":
      return committed(setCardEpic(board, action, options));
    case "ADD_CARD":
      return committed(addCard(board, action, options));
    case "UPDATE_CARD":
      return committed(updateCard(board, action, options));
    case "TOUCH_CARD":
      return committed(touchCard(board, action));
    case "DELETE_CARD":
      return committed(reconciled(deleteCard(board, action)));
    case "ARCHIVE_CARD":
      return committed(reconciled(archiveCard(board, action, options)));
    case "UNARCHIVE_CARD":
      return committed(reconciled(unarchiveCard(board, action, options)));
    case "ARCHIVE_COLUMN_CARDS":
      return committed(reconciled(archiveColumnCards(board, action, options)));
    case "SET_CARD_LABEL":
      return committed(setCardLabel(board, action, options));
    case "ADD_LABEL":
      return committed(addLabel(board, action));
    case "RENAME_LABEL":
      return committed(renameLabel(board, action));
    case "SET_LABEL_COLOR":
      return committed(setLabelColor(board, action));
    case "DELETE_LABEL":
      return committed(deleteLabel(board, action));
    case "ADD_CHECKLIST":
      return committed(addChecklist(board, action, options));
    case "RENAME_CHECKLIST":
      return committed(renameChecklist(board, action, options));
    case "DELETE_CHECKLIST":
      return committed(deleteChecklist(board, action, options));
    case "ADD_CHECKLIST_ITEM":
      return committed(addChecklistItem(board, action, options));
    case "SET_CHECKLIST_ITEM_DONE":
      return committed(setChecklistItemDone(board, action, options));
    case "RENAME_CHECKLIST_ITEM":
      return committed(renameChecklistItem(board, action, options));
    case "DELETE_CHECKLIST_ITEM":
      return committed(deleteChecklistItem(board, action, options));
    case "SET_CARD_DUE_DATE":
      return committed(setCardDueDate(board, action, options));
    case "SET_CARD_PRIORITY":
      return committed(setCardPriority(board, action, options));
    case "SET_CARD_ASSIGN":
      return committed(setCardAssign(board, action, options));
    case "CLAIM_CARD":
      return committed(claimCard(board, action, options));
    case "SET_CARD_TASK_SPEC":
      return committed(setCardTaskSpec(board, action, options));
    case "ADD_CARD_LINK":
      return committed(reconciled(addCardLink(board, action, options)));
    case "REMOVE_CARD_LINK":
      return committed(reconciled(removeCardLink(board, action, options)));
    case "SET_CARD_COVER":
      return committed(setCardCover(board, action, options));
    case "DUPLICATE_CARD":
      return committed(duplicateCard(board, action, options));
    case "DUPLICATE_COLUMN":
      return committed(reconciled(duplicateColumn(board, action, options)));
    case "MOVE_CARD":
      return committed(moveCard(board, action, options));
    case "MOVE_COLUMN":
      return committed(reconciled(moveColumn(board, action)));
    case "SORT_COLUMN":
      return committed(sortColumn(board, action));
    case "SET_COLUMN_CARD_ORDER":
      return committed(setColumnCardOrder(board, action));
    case "SET_COLUMN_WIP_LIMIT":
      return committed(setColumnWipLimit(board, action));
    case "SET_COLUMN_ACCENT":
      return committed(setColumnAccent(board, action));
    case "SET_BOARD_COLUMN_STYLE":
      return committed(setBoardColumnStyle(board, action));
    case "SET_BOARD_WORKFLOW":
      return committed(reconciled(setBoardWorkflow(board, action)));
    case "RESTORE_CARD":
      return committed(reconciled(restoreCard(board, action)));
    case "RESTORE_COLUMN":
      return committed(reconciled(restoreColumn(board, action)));
    case "RESTORE_LABEL":
      return committed(restoreLabel(board, action));
    case "RESTORE_CHECKLIST":
      return committed(restoreChecklist(board, action, options));
    case "RESTORE_CHECKLIST_ITEM":
      return committed(restoreChecklistItem(board, action, options));
    case "RESTORE_COLUMN_CARDS":
      return committed(reconciled(restoreColumnCards(board, action)));
    default: {
      // TASK-96: a new board-scoped action that reaches here is a compile
      // error, not a silent no-op.
      const exhaustive: never = action;
      void exhaustive;
      return state;
    }
  }
}

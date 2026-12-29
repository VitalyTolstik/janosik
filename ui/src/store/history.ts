import type { Board, BoardAction, LabelAssignment } from "@janosik/shared";
import { invert } from "@janosik/shared";

/**
 * Undo/redo history for a single board — a stack of *commands*, not of
 * board snapshots (TASK-21.7d).
 *
 * The provider keeps one `BoardHistory` per board id, so undo/redo always
 * operates on the active board only. Before a dispatched command changes
 * the board, the provider hands it here together with the board it is
 * about to change; the history pairs it with its inverse (`invert()`) and
 * keeps the two actions. Undo then hands back a command to dispatch —
 * a compensation that touches only what the original command touched.
 *
 * Why not snapshots: 50 steps × a full board is tens of megabytes of live
 * objects, and restoring one in a shared board erases every edit someone
 * else made in between. A command pair is a few hundred bytes and only
 * ever undoes its own change.
 *
 * Coalescing: consecutive UPDATE_CARD / TOUCH_CARD commands for the *same*
 * card collapse into a single step, so typing a long title (plus the
 * debounced quiet-edit commit) produces one undo, not one per keystroke.
 * The step keeps the *oldest* "before" and the *newest* "after" (merged
 * field-wise, since redo replays one command); a touch only moves the
 * clock, and a touch with no run to join is not a step at all.
 */

/** One undoable step: what happened, and the command that takes it back. */
export interface HistoryEntry {
  /** The command as it was dispatched (redo re-sends it). */
  do: BoardAction;
  /** The command that undoes it, computed when it was still possible. */
  undo: BoardAction;
  /**
   * Set when another writer has since changed something this step touches:
   * undoing it would silently overwrite their work, so the step is skipped.
   * Marked by foreign commands (SSE, TASK-30) and by the focus refetch when
   * it finds server state the local board did not have (TASK-29).
   */
  dead?: boolean;
}

/** What a failed send could do about the step it recorded. */
export type RollbackOutcome =
  /** The step was the newest one and was removed; apply `undo` to revert. */
  | { kind: "reverted"; undo: BoardAction }
  /** The step is buried under newer commands — marked dead, nothing applied. */
  | { kind: "dead" }
  /** A newer membership edit already replaced the failed assignment. */
  | { kind: "superseded" }
  /** The command recorded no step (board-level, no inverse) — nothing to do. */
  | { kind: "none" };

/** Commands whose repeats for one card belong to a single undo step. */
function coalescibleCardId(action: BoardAction): string | null {
  return action.type === "UPDATE_CARD" || action.type === "TOUCH_CARD"
    ? action.cardId
    : null;
}

/**
 * The entities a command changes, as plain ids. Used to decide whether a
 * foreign command has invalidated a recorded step.
 */
function touchedIds(action: BoardAction): string[] {
  const ids: string[] = [];
  for (const key of [
    "cardId",
    "newCardId",
    "columnId",
    "toColumnId",
    "fromColumnId",
    "newColumnId",
    "labelId",
    "checklistId",
    "itemId",
  ] as const) {
    const value = (action as unknown as Record<string, unknown>)[key];
    if (typeof value === "string") ids.push(value);
  }
  switch (action.type) {
    case "ADD_EPIC":
    case "RESTORE_EPIC":
      ids.push(action.epic.id);
      break;
    case "UPDATE_EPIC":
    case "SET_EPIC_STATUS":
    case "DELETE_EPIC":
      ids.push(action.epicId);
      break;
  }
  // Board-level commands with an undo step: the server's `touches` list
  // already uses the plain board id for these.
  if (
    action.type === "RENAME_BOARD" ||
    action.type === "SET_BOARD_COLUMN_STYLE"
  ) {
    const boardId = (action as unknown as Record<string, unknown>).boardId;
    if (typeof boardId === "string") ids.push(boardId);
  }
  return ids;
}

const DEFAULT_LIMIT = 50;

export class BoardHistory {
  private past: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private readonly coalescedEdits = new WeakMap<
    BoardAction,
    {
      entry: HistoryEntry;
      previous: HistoryEntry;
      merged: BoardAction;
      undo: BoardAction;
    }
  >();
  private lastAction: BoardAction | null = null;
  /** Dead steps skipped by undo/redo since the last `consumeSkippedDead()`. */
  private skippedDead = 0;

  constructor(private readonly limit: number = DEFAULT_LIMIT) {}

  /**
   * Record a command that changed `before`. Returns `false` when the
   * command has no inverse and therefore no undo step (imports, board
   * bookkeeping).
   *
   * A foreign command (someone else's, arriving over SSE) never enters the
   * undo stack — undo must only take back the user's own work. It does
   * break the current coalescing run and marks every recorded step that
   * touches the same entity dead, since undoing those would now clobber
   * the other writer's change.
   */
  push(
    before: Board,
    action: BoardAction,
    options?: { foreign?: boolean },
  ): boolean {
    if (options?.foreign) {
      this.markForeign(touchedIds(action));
      this.lastAction = null;
      // Someone else's command is not a step of *this* user's history, so
      // it leaves the redo stack alone.
      return false;
    }

    const undoAction = invert(before, action);
    if (undoAction === null) return false;

    const cardId = coalescibleCardId(action);
    const previous = this.past[this.past.length - 1];
    const coalesce =
      cardId !== null &&
      previous !== undefined &&
      // A dead step stays dead: it was overtaken by someone else's edit
      // (SSE, TASK-29/30), so the new edit starts a fresh step rather than
      // resurrecting a range whose undo would clobber that edit.
      !previous.dead &&
      this.lastAction !== null &&
      !(
        this.lastAction.type === "TOUCH_CARD" && action.type === "UPDATE_CARD"
      ) &&
      coalescibleCardId(this.lastAction) === cardId;

    if (coalesce && previous) {
      const beforeMerge = { ...previous };
      // Keep the oldest "before" (`previous.undo`), take the newest "after".
      // The merge is field-wise: a run can carry a title edit and a
      // description edit, and redo replays a single command. A TOUCH_CARD
      // must not replace the text command at all — replaying it would redo
      // nothing visible (live bug, 2026-09-18) — so it only moves the clock.
      previous.do =
        action.type === "TOUCH_CARD"
          ? ({ ...previous.do, at: action.at } as BoardAction)
          : ({ ...previous.do, ...action } as BoardAction);
      // The inverse of the coalesced run must cover every field either
      // command touched. Since TASK-200.9 an UPDATE_CARD inverse only
      // carries the fields its own command changed, so keep the oldest
      // inverse's fields and fill the gaps from the newer one.
      if (action.type !== "TOUCH_CARD") {
        previous.undo = {
          ...undoAction,
          ...previous.undo,
        } as BoardAction;
      }
      // Transport failures roll back one request. The grouped history entry
      // still needs to undo the whole sequence of accepted edits.
      this.coalescedEdits.set(action, {
        entry: previous,
        previous: beforeMerge,
        merged: previous.do,
        undo: undoAction,
      });
    } else if (action.type === "TOUCH_CARD") {
      // A touch with nothing to coalesce into is not a step: it would cost
      // an undo press that only moves a timestamp, and the debounced stamp
      // often lands right after an undo — recording it would wipe the redo
      // stack the user is about to use.
      this.lastAction = null;
      return false;
    } else {
      this.past.push({ do: action, undo: undoAction });
      if (this.past.length > this.limit) this.past.shift();
    }

    // The user's own new step invalidates the redo stack.
    this.future = [];
    this.lastAction = action;
    return true;
  }

  /**
   * TASK-200.9: replace a recorded DELETE_LABEL step's inverse assignment
   * list with the server's lock-consistent snapshot. The optimistic inverse
   * only knows the loaded cards; the command response knows every row the
   * delete removed. Amending the stored inverse keeps the stack order intact
   * when the response arrives after later commands were already recorded.
   */
  amendLabelAssignments(
    commandId: string,
    assignments: readonly LabelAssignment[],
  ): boolean {
    const entry = [...this.past, ...this.future].find(
      (candidate) =>
        (candidate.do as { commandId?: unknown }).commandId === commandId,
    );
    if (entry === undefined || entry.undo.type !== "RESTORE_LABEL") {
      return false;
    }
    entry.undo = { ...entry.undo, assignments: [...assignments] };
    return true;
  }

  /**
   * TASK-200.9: a redo re-sends DELETE_LABEL with a fresh command id, so the
   * response snapshot is matched by position instead: the step was just
   * moved back onto the past stack and its inverse must restore the rows the
   * redo actually removed.
   */
  amendLastLabelAssignments(assignments: readonly LabelAssignment[]): boolean {
    const entry = this.past[this.past.length - 1];
    if (entry === undefined || entry.undo.type !== "RESTORE_LABEL") {
      return false;
    }
    entry.undo = { ...entry.undo, assignments: [...assignments] };
    return true;
  }

  /**
   * The command that undoes the last step, or `null` when there is none.
   * The caller dispatches it; if it turns out to change nothing (the entity
   * it touched is gone), `dropUndone()` throws the empty step away so the
   * next press reaches a step that does something.
   */
  undo(): BoardAction | null {
    this.lastAction = null;
    for (;;) {
      const entry = this.past.pop();
      if (entry === undefined) return null;
      // A step someone else has overtaken is dropped, not applied.
      if (entry.dead) {
        this.skippedDead += 1;
        continue;
      }
      this.future.push(entry);
      return entry.undo;
    }
  }

  /**
   * The command that re-applies the last undone step. It is the original
   * command verbatim — the caller gives it a fresh `commandId`, since the
   * old one is spent as an idempotency key.
   */
  redo(): BoardAction | null {
    this.lastAction = null;
    for (;;) {
      const entry = this.future.pop();
      if (entry === undefined) return null;
      if (entry.dead) {
        this.skippedDead += 1;
        continue;
      }
      this.past.push(entry);
      return entry.do;
    }
  }

  /**
   * Throw away the step the last `undo()` handed out: its command changed
   * nothing, so there is nothing to redo either. Keeping it would leave a
   * step in the stack that makes `Ctrl+Z` do nothing, press after press.
   */
  dropUndone(): void {
    this.future.pop();
  }

  /** Same for a `redo()` whose command changed nothing. */
  dropRedone(): void {
    this.past.pop();
  }

  /**
   * Take back the step a failed send recorded (TASK-29): the server never
   * stored the command, so undo/redo must not offer it. Only the newest step
   * can be reverted — the inverse was computed while the pre-command board
   * was at hand, so the caller can apply it to restore exact values. When
   * newer commands already sit on top, the step is only marked dead (its
   * optimistic change stays until the board reconciles with the server).
   */
  rollbackStep(
    action: BoardAction,
    rebaseEpicAssignment = false,
  ): RollbackOutcome {
    const coalesced = this.coalescedEdits.get(action);
    const stamp =
      this.lastAction?.type === "TOUCH_CARD" ? this.lastAction : null;
    const stamped = stamp ? this.coalescedEdits.get(stamp) : undefined;
    const stampFollowsEdit =
      coalesced !== undefined &&
      stamped?.previous.do === coalesced.merged &&
      stamped.merged === coalesced.entry.do;
    if (
      coalesced &&
      coalesced.entry === this.past.at(-1) &&
      (coalesced.entry.do === coalesced.merged || stampFollowsEdit) &&
      !coalesced.entry.dead
    ) {
      coalesced.entry.do = coalesced.previous.do;
      coalesced.entry.undo = coalesced.previous.undo;
      this.coalescedEdits.delete(action);
      if (
        stampFollowsEdit &&
        stamp &&
        stamped.undo.type === "TOUCH_CARD" &&
        coalesced.undo.type === "UPDATE_CARD"
      ) {
        // The earlier accepted edit can stamp its time while this write is
        // pending. Keep that stamp and put its rollback over the accepted edit.
        coalesced.entry.do = {
          ...coalesced.entry.do,
          at: stamp.at,
        } as BoardAction;
        stamped.previous = coalesced.previous;
        stamped.merged = coalesced.entry.do;
        stamped.undo = {
          ...stamped.undo,
          boardUpdatedAt: coalesced.undo.boardUpdatedAt,
          cardUpdatedAt: coalesced.undo.cardUpdatedAt,
        };
        return {
          kind: "reverted",
          undo: {
            ...coalesced.undo,
            boardUpdatedAt: stamp.boardUpdatedAt ?? stamp.at,
            cardUpdatedAt: stamp.cardUpdatedAt ?? stamp.at,
          },
        };
      }
      this.lastAction = null;
      return { kind: "reverted", undo: coalesced.undo };
    }
    const commandId = (action as { commandId?: string }).commandId;
    const index = this.past.findIndex(
      (entry) =>
        entry.do === action ||
        (commandId !== undefined &&
          (entry.do as { commandId?: string }).commandId === commandId),
    );
    if (index === -1) return { kind: "none" };
    const entry = this.past[index];
    if (entry.dead) return { kind: "dead" };
    if (
      rebaseEpicAssignment &&
      action.type === "SET_CARD_EPIC" &&
      entry.undo.type === "SET_CARD_EPIC"
    ) {
      for (
        let laterIndex = index + 1;
        laterIndex < this.past.length;
        laterIndex++
      ) {
        const next = this.past[laterIndex];
        const { undo } = next;
        if (
          (undo.type !== "SET_CARD_EPIC" && undo.type !== "MOVE_CARD") ||
          undo.epicId === undefined ||
          undo.cardId !== action.cardId
        ) {
          continue;
        }
        if (undo.epicId !== action.epicId) break;
        // Undoing the newer choice must restore the membership that preceded
        // the failed command, which never reached the server.
        next.undo = {
          ...undo,
          epicId: entry.undo.epicId,
          cardUpdatedAt:
            undo.cardUpdatedAt === action.at
              ? entry.undo.cardUpdatedAt
              : undo.cardUpdatedAt,
          cardActivity: undo.cardActivity?.filter(
            ({ id }) => id !== action.activityIds?.[0],
          ),
        };
        this.past.splice(index, 1);
        return { kind: "superseded" };
      }
    }
    if (index !== this.past.length - 1) {
      this.past[index].dead = true;
      if (this.lastAction === this.past[index].do) this.lastAction = null;
      return { kind: "dead" };
    }
    this.past.splice(index, 1);
    if (this.lastAction === entry.do) this.lastAction = null;
    return { kind: "reverted", undo: entry.undo };
  }

  /**
   * Put the last undone step back after its undo command never reached the
   * server: the optimistic revert is rolled back, so the stack must match.
   */
  restoreUndone(): void {
    const entry = this.future.pop();
    if (entry !== undefined) this.past.push(entry);
    this.lastAction = null;
  }

  /** Same for a `redo()` whose command the server refused. */
  restoreRedone(): void {
    const entry = this.past.pop();
    if (entry !== undefined) this.future.push(entry);
    this.lastAction = null;
  }

  /**
   * Mark every recorded step that touches any of `ids` dead — a foreign
   * change makes undoing those steps unsafe (§7.0 conflict policy). Called
   * by the focus refetch (TASK-29) and by foreign commands (SSE, TASK-30).
   */
  markForeign(ids: readonly string[]): void {
    const foreign = new Set(ids);
    if (foreign.size === 0) return;
    for (const entry of [...this.past, ...this.future]) {
      // The bulk archive records only a column id. The inverse names
      // the actual cards, including ones now edited in the archive.
      if (
        touchedIds(entry.do).some((id) => foreign.has(id)) ||
        (entry.undo.type === "RESTORE_COLUMN_CARDS" &&
          entry.undo.cards.some((card) => foreign.has(card.id)))
      ) {
        entry.dead = true;
      }
    }
    this.lastAction = null;
  }

  /** How many dead steps `undo()`/`redo()` skipped since the last call. */
  consumeSkippedDead(): number {
    const skipped = this.skippedDead;
    this.skippedDead = 0;
    return skipped;
  }

  canUndo(): boolean {
    return this.past.some((entry) => !entry.dead);
  }

  canRedo(): boolean {
    return this.future.some((entry) => !entry.dead);
  }

  /** Forget all history (e.g. after importing a different data set). */
  reset(): void {
    this.past = [];
    this.future = [];
    this.lastAction = null;
    this.skippedDead = 0;
  }

  /** Recorded steps, oldest first — introspection for tests. */
  steps(): readonly HistoryEntry[] {
    return this.past;
  }
}

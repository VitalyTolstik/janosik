import { isBoardShortcutBlocked, shortcutLetterCode } from "@/utils/keyboard";
import { useCallback, useEffect, useRef, useState } from "react";

import type { Board, BoardAction, LabelAssignment } from "@janosik/shared";
import { invert, isColumnFull } from "@janosik/shared";
import { BoardHistory, type RollbackOutcome } from "@/store/history";
import type { SendFailure, SendOutcome } from "@/store/server-sync";
import { createId } from "@/utils/id";

/**
 * Undo/redo wiring, one stack per board (TASK-21.7d — extracted from
 * `BoardContext` so the provider is left with state, persistence and
 * routing; §7.5 wants this seam in place before the collaborative store
 * lands).
 *
 * The hook owns the stacks, the two availability flags the header renders,
 * and the keyboard shortcuts. It does not own state: it dispatches through
 * the `apply` funnel it is given, exactly like a user command, so undo
 * goes through the same reducer, persistence and backup path.
 */

export interface UndoHistory {
  canUndo: boolean;
  canRedo: boolean;
  /**
   * Record a command that changed `before`. Skip commands that changed
   * nothing — a no-op must not cost the user an undo press.
   */
  record: (
    boardId: string,
    before: Board,
    action: BoardAction,
    options?: { foreign?: boolean },
  ) => void;
  /**
   * TASK-200.9: replace a recorded DELETE_LABEL inverse's assignment list
   * with the server's lock-consistent snapshot once the response arrives.
   */
  amendLabelPreimage: (
    boardId: string,
    commandId: string,
    assignments: readonly LabelAssignment[],
  ) => void;
  undo: () => void;
  redo: () => void;
  /** Forget one board's history (the board is gone). */
  drop: (boardId: string) => void;
  /** Forget every history (a new data set replaced everything). */
  clear: () => void;
  /** Re-publish availability — the active board changed. */
  sync: () => void;
  /**
   * Take back a step whose command the server refused (TASK-29): the
   * opposite side (`undo` inside `do`) is returned for the caller to apply,
   * or the step is only marked dead when newer commands sit on top.
   */
  rollback: (
    boardId: string,
    action: BoardAction,
    rebaseEpicAssignment?: boolean,
  ) => RollbackOutcome;
  /**
   * Mark steps invalidated by a foreign change (focus refetch, TASK-29) —
   * undo will skip them instead of clobbering the other writer's edit.
   */
  markForeign: (boardId: string, ids: readonly string[]) => void;
}

/**
 * TASK-180.2 M16/M13: an undo of MOVE_CARD/UNARCHIVE_CARD re-adds a card to
 * a column, and the server now checks that column's WIP/absolute cap exactly
 * like a fresh add (client `inverse:true` buys no exemption). Give the user
 * the refusal before their board flickers: preflight the same predicate.
 */
function undoWouldExceedWip(board: Board, action: BoardAction): boolean {
  if (action.type === "MOVE_CARD") {
    if (action.fromColumnId === action.toColumnId) return false;
    const to = board.columns.find((column) => column.id === action.toColumnId);
    return to !== undefined && isColumnFull(to);
  }
  if (action.type === "UNARCHIVE_CARD") {
    const to =
      action.columnId === undefined
        ? board.columns[0]
        : board.columns.find((column) => column.id === action.columnId);
    return to !== undefined && isColumnFull(to);
  }
  return false;
}

interface Options {
  hotkeysEnabled?: boolean;
  /** The board a command targets, as it stands right now. */
  getBoard: (boardId: string) => Board | undefined;
  /** The board undo/redo applies to (the URL's board). */
  getActiveBoardId: () => string | undefined;
  /** Sends a command through the provider's single state funnel. */
  apply: (action: BoardAction) => void;
  /** Server send for undo/redo commands; absent in local mode. */
  send?: (boardId: string, action: BoardAction) => Promise<SendOutcome>;
  /** Called when an undo/redo command failed on the server (toast hook). */
  onSendFailed?: (failure: SendFailure) => void;
  /** Called after local rollback, before processing deferred remote events. */
  onUncertain?: (boardId: string, commandId: string) => void;
  /** Called when undo skipped steps a foreign change had overtaken. */
  onForeignSkipped?: () => void;
  /** Release desktop edits after both the command and its stack have settled. */
  onStepSettled?: (boardId: string) => void;
  /**
   * TASK-200.9: an undo/redo press must wait until an in-flight
   * `DELETE_LABEL` response has amended its inverse with the complete
   * server snapshot. `undefined` when nothing is pending.
   */
  waitForPreimage?: (boardId: string) => Promise<boolean> | undefined;
}

export function useUndoHistory({
  getBoard,
  getActiveBoardId,
  hotkeysEnabled = true,
  apply,
  send,
  onSendFailed,
  onUncertain,
  onForeignSkipped,
  onStepSettled,
  waitForPreimage,
}: Options): UndoHistory {
  // One undo/redo stack per board; created lazily, dropped on remove/import.
  const historiesRef = useRef(new Map<string, BoardHistory>());

  // Undo availability, mirrored into state: `BoardHistory` is mutable, so
  // reading it during render would be both impure and invisible to React.
  // Every mutation path calls `sync()` right after touching a stack.
  // Two booleans rather than one object: React compares primitives, so an
  // unchanged flag bails out exactly and the context value above keeps its
  // identity. (An updater returning a fresh object is re-run by React —
  // eagerly and again while rendering — and each fresh object counts as a
  // change, costing the header an extra render on every flip.)
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const sync = useCallback(() => {
    const boardId = getActiveBoardId();
    const stack = boardId ? historiesRef.current.get(boardId) : undefined;
    setCanUndo(stack?.canUndo() ?? false);
    setCanRedo(stack?.canRedo() ?? false);
  }, [getActiveBoardId]);

  const stackFor = useCallback((boardId: string): BoardHistory => {
    let stack = historiesRef.current.get(boardId);
    if (!stack) {
      stack = new BoardHistory();
      historiesRef.current.set(boardId, stack);
    }
    return stack;
  }, []);

  const record = useCallback<UndoHistory["record"]>(
    (boardId, before, action, options) => {
      stackFor(boardId).push(before, action, options);
      sync();
    },
    [stackFor, sync],
  );

  /**
   * Dispatch one side of a step, and keep going until the board actually
   * changes: a press of Ctrl+Z either undoes something visible or there is
   * genuinely nothing left to undo. A step can only turn out empty when the
   * thing it touched is gone, and such a step is worth nothing to anybody,
   * so it is dropped rather than left to swallow the next press.
   *
   * On the server (TASK-29) most commands are sent after the optimistic
   * apply; a refusal reverts the apply (the inverse of the inverse is the
   * original command, computed against the pre-apply board), puts the stack
   * entry back where it came from and reports the failure for a toast.
   *
   * TASK-180.2 M16: undo of `MOVE_CARD`/`UNARCHIVE_CARD` is not applied
   * optimistically. The server no longer exempts an inverse from the WIP
   * check, so the board would visibly add the card and then take it back.
   * These two wait for the server answer (after a local WIP preflight); a
   * refusal leaves the board untouched and keeps the undo step in place.
   */
  // Server mode: the tail of the running undo/redo presses. Each press
  // waits for the previous one to be answered — two presses racing over the
  // same stack could pop, send and restore out of order, so a refused undo
  // would land back above a newer step (Low: overlapping Ctrl+Z).
  const queueRef = useRef<Promise<void> | null>(null);

  const runOnce = useCallback(
    async (direction: "undo" | "redo", boardId: string): Promise<void> => {
      if (getActiveBoardId() !== boardId) return;
      // A label delete records its step optimistically but its inverse is
      // only complete when the command response arrives. Waiting here makes
      // a fast Ctrl+Z safe instead of restoring the loaded subset. A failed
      // delete resolves the gate false: the rollback already undid it, so
      // this press must not pop an unrelated older step. Local mode has no
      // gate and stays synchronous.
      const gate = waitForPreimage?.(boardId);
      if (
        gate !== undefined &&
        (!(await gate) || getActiveBoardId() !== boardId)
      )
        return;
      const stack = historiesRef.current.get(boardId);
      if (!stack) return;
      for (;;) {
        const action = direction === "undo" ? stack.undo() : stack.redo();
        if (action === null) break;
        const before = getBoard(boardId);
        // Undo gets the current clock. Redo keeps the original clock and
        // marks creates/copies so the server requires their retained rows.
        // Both get a fresh idempotency key.
        // The per-keystroke `quiet` marker must not survive either: quiet
        // commands skip the version preconditions (§7.0) and are coalesced
        // by the sync queue, so a redo would silently clobber a foreign
        // edit it never saw (live bug, 2026-09-18).
        const { quiet: _quiet, ...plain } = action as BoardAction & {
          quiet?: boolean;
        };
        const applied = {
          ...plain,
          ...(direction === "undo" ? { at: Date.now() } : {}),
          ...(direction === "redo" &&
          (action.type === "ADD_CARD" ||
            action.type === "DUPLICATE_CARD" ||
            action.type === "ADD_COLUMN" ||
            action.type === "DUPLICATE_COLUMN")
            ? { redo: true }
            : {}),
          commandId: createId(),
        } as BoardAction;
        // The stored step still carries the original idempotency key; it is
        // the stable handle for amending the redo inverse later.
        const stepCommandId = (action as { commandId?: string }).commandId;
        // M16: wait for the server for the two inverse kinds that can be
        // refused by WIP. No optimistic apply = no rollback flicker, and the
        // stack entry is explicitly restored on every refusal.
        const deferredUndo =
          send !== undefined &&
          direction === "undo" &&
          (applied.type === "MOVE_CARD" || applied.type === "UNARCHIVE_CARD");
        if (deferredUndo) {
          if (before !== undefined && undoWouldExceedWip(before, applied)) {
            stack.restoreUndone();
            onSendFailed?.({
              kind: "wip",
              columnId:
                applied.type === "MOVE_CARD"
                  ? applied.toColumnId
                  : applied.type === "UNARCHIVE_CARD"
                    ? (applied.columnId ?? before.columns[0]?.id)
                    : undefined,
            });
            sync();
            return;
          }
          const outcome = await send!(boardId, applied);
          if (!outcome.ok) {
            stack.restoreUndone();
            if (outcome.uncertainCommandId !== undefined) {
              onUncertain?.(boardId, outcome.uncertainCommandId);
            } else {
              onSendFailed?.(outcome.failure);
            }
            sync();
            return;
          }
          apply(applied);
          break;
        }
        apply(applied);
        if (before !== undefined && getBoard(boardId) !== before) {
          if (send !== undefined) {
            const outcome = await send(boardId, applied);
            if (!outcome.ok) {
              const revert = invert(before, applied);
              if (revert !== null) apply(revert);
              if (direction === "undo") stack.restoreUndone();
              else stack.restoreRedone();
              if (outcome.uncertainCommandId !== undefined) {
                onUncertain?.(boardId, outcome.uncertainCommandId);
              } else {
                onSendFailed?.(outcome.failure);
              }
              sync();
              return;
            }
            // A redo of DELETE_LABEL gets a fresh command id, so its inverse
            // is matched by position and refreshed with the snapshot the
            // redo actually removed.
            if (
              direction === "redo" &&
              applied.type === "DELETE_LABEL" &&
              outcome.preimage !== undefined
            ) {
              const amended =
                stepCommandId !== undefined &&
                stack.amendLabelAssignments(
                  stepCommandId,
                  outcome.preimage.labelAssignments,
                );
              if (!amended) {
                stack.amendLastLabelAssignments(
                  outcome.preimage.labelAssignments,
                );
              }
            }
          }
          break;
        }
        if (direction === "undo") stack.dropUndone();
        else stack.dropRedone();
      }
      // Skipping happens when a foreign change overtook a step: the user
      // gets told why Ctrl+Z skipped their edit instead of undoing it.
      if (stack.consumeSkippedDead() > 0) onForeignSkipped?.();
      sync();
    },
    [
      apply,
      getBoard,
      getActiveBoardId,
      sync,
      send,
      onSendFailed,
      onUncertain,
      onForeignSkipped,
      waitForPreimage,
    ],
  );

  const run = useCallback(
    (direction: "undo" | "redo") => {
      // Capture the board at keypress. A queued press must never consume
      // history from a board opened while the previous command was in flight.
      const boardId = getActiveBoardId();
      if (!boardId) return;
      // Local mode never awaits: the press completes synchronously, exactly
      // as before.
      if (send === undefined) {
        void runOnce(direction, boardId);
        return;
      }
      const previous = queueRef.current;
      const current =
        previous === null
          ? runOnce(direction, boardId)
          : previous.then(() => runOnce(direction, boardId));
      const settled = current.catch(() => undefined);
      queueRef.current = settled;
      void settled.then(() => {
        onStepSettled?.(boardId);
        if (queueRef.current === settled) queueRef.current = null;
      });
    },
    [getActiveBoardId, runOnce, send, onStepSettled],
  );

  const undo = useCallback(() => run("undo"), [run]);
  const redo = useCallback(() => run("redo"), [run]);

  const rollback = useCallback<UndoHistory["rollback"]>(
    (boardId, action, rebaseEpicAssignment) => {
      const outcome = stackFor(boardId).rollbackStep(
        action,
        rebaseEpicAssignment,
      );
      // The step is gone: the header's undo button must not offer it.
      sync();
      return outcome;
    },
    [stackFor, sync],
  );

  const markForeign = useCallback(
    (boardId: string, ids: readonly string[]) => {
      historiesRef.current.get(boardId)?.markForeign(ids);
      sync();
    },
    [sync],
  );

  const amendLabelPreimage = useCallback(
    (
      boardId: string,
      commandId: string,
      assignments: readonly LabelAssignment[],
    ) => {
      historiesRef.current
        .get(boardId)
        ?.amendLabelAssignments(commandId, assignments);
    },
    [],
  );

  const drop = useCallback(
    (boardId: string) => {
      historiesRef.current.delete(boardId);
      sync();
    },
    [sync],
  );

  const clear = useCallback(() => {
    historiesRef.current.clear();
    sync();
  }, [sync]);

  // Hotkeys: Ctrl/⌘+Z undo, Ctrl/⌘+Shift+Z or Ctrl+Y redo. Skip while the
  // user is typing inside an editable field (native text undo takes over).
  useEffect(() => {
    if (!hotkeysEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        !(event.metaKey || event.ctrlKey) ||
        isBoardShortcutBlocked(event.target)
      )
        return;
      const code = shortcutLetterCode(event);
      if (code === "KeyZ") {
        event.preventDefault();
        if (event.shiftKey) {
          redo();
        } else {
          undo();
        }
      } else if (code === "KeyY") {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hotkeysEnabled, undo, redo]);

  return {
    canUndo,
    canRedo,
    record,
    undo,
    redo,
    drop,
    clear,
    sync,
    rollback,
    markForeign,
    amendLabelPreimage,
  };
}

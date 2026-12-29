import { describe, expect, it } from "vitest";

import { BoardHistory } from "@/store/history";
import {
  boardReducer,
  initialBoardState,
  type BoardAction,
  type Board,
} from "@janosik/shared";
import { MAX_CARD_ACTIVITY } from "@janosik/shared";

/**
 * Tests for the undo/redo history after TASK-21.7d: it keeps command pairs
 * (`{do, undo}`) instead of board snapshots. What is asserted here is the
 * bookkeeping — which command comes back out, coalescing, the step limit,
 * the redo stack, foreign commands and the memory promise. That the
 * commands themselves undo what they did is `invert.test.ts`'s job.
 */

const AT = 1_700_000_000_000;

function freshBoard(): Board {
  // A single board (history is per board, not per array).
  return initialBoardState()[0];
}

function apply(board: Board, action: BoardAction): Board {
  return boardReducer([board], action)[0];
}

function updateCard(
  cardId: string,
  title: string,
  extra?: { quiet?: boolean },
): BoardAction {
  return { type: "UPDATE_CARD", cardId, title, at: AT, ...extra };
}

describe("BoardHistory", () => {
  it("amends a recorded label delete with the server's complete preimage", () => {
    const history = new BoardHistory();
    const base = freshBoard();
    const before: Board = {
      ...base,
      labels: [{ id: "l-1", name: "Bug", color: "red" }],
      cards: {
        ...base.cards,
        "card-1": { ...base.cards["card-1"], labelIds: ["l-1"] },
      },
    };
    const command: BoardAction = {
      type: "DELETE_LABEL",
      boardId: base.id,
      labelId: "l-1",
      at: AT,
      commandId: "cmd-label",
    } as BoardAction;

    expect(history.push(before, command)).toBe(true);
    // The optimistic inverse knows only the loaded card; the response adds
    // the card on a later page that the delete also stripped.
    expect(
      history.amendLabelAssignments("cmd-label", [
        { cardId: "card-1", index: 0, updatedAt: 1 },
        { cardId: "page-two", index: 0, updatedAt: 2 },
      ]),
    ).toBe(true);
    expect(history.undo()).toMatchObject({
      type: "RESTORE_LABEL",
      assignments: [
        { cardId: "card-1", index: 0, updatedAt: 1 },
        { cardId: "page-two", index: 0, updatedAt: 2 },
      ],
    });
  });

  it("hands back the inverse command of the last step", () => {
    const history = new BoardHistory();
    const before = freshBoard();
    const original = before.cards["card-1"].title;

    history.push(before, updateCard("card-1", "Renamed"));

    const undo = history.undo();
    expect(undo).toMatchObject({
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: original,
    });
  });

  it("undo then redo walks the board back and forward", () => {
    const history = new BoardHistory();
    const before = freshBoard();
    const command = updateCard("card-1", "Renamed");

    history.push(before, command);
    const after = apply(before, command);
    expect(after.cards["card-1"].title).toBe("Renamed");

    const undone = apply(after, history.undo()!);
    expect(undone.cards["card-1"].title).toBe(before.cards["card-1"].title);

    // Redo re-sends the original command, so the same edit lands again.
    const redone = apply(undone, history.redo()!);
    expect(redone.cards["card-1"].title).toBe("Renamed");
  });

  it("redo re-sends the original command verbatim", () => {
    const history = new BoardHistory();
    const command = updateCard("card-1", "Renamed");
    history.push(freshBoard(), command);
    history.undo();
    expect(history.redo()).toEqual(command);
  });

  it("returns null when there is nothing to undo or redo", () => {
    const history = new BoardHistory();
    expect(history.undo()).toBeNull();
    expect(history.redo()).toBeNull();
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
  });

  it("refuses a command that has no inverse", () => {
    const history = new BoardHistory();
    const recorded = history.push(freshBoard(), {
      type: "IMPORT_BOARDS",
      boards: [freshBoard()],
    });
    expect(recorded).toBe(false);
    expect(history.canUndo()).toBe(false);
  });

  it("coalesces consecutive UPDATE_CARD edits for the same card", () => {
    const history = new BoardHistory();
    const before = freshBoard();
    const original = before.cards["card-1"].title;

    // One typing session: three keystrokes, each pushed with the board it
    // found — the step must keep the *first* board's title as its undo.
    let board = before;
    for (const title of ["T", "Ty", "Typ"]) {
      const command = updateCard("card-1", title);
      history.push(board, command);
      board = apply(board, command);
    }

    expect(history.steps()).toHaveLength(1);
    const undone = apply(board, history.undo()!);
    expect(undone.cards["card-1"].title).toBe(original);
    expect(history.canUndo()).toBe(false);
  });

  it("coalesces the debounced TOUCH_CARD into the editing step", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, updateCard("card-1", "T"));
    history.push(board, updateCard("card-1", "Ty", { quiet: true }));
    history.push(board, { type: "TOUCH_CARD", cardId: "card-1", at: AT });
    expect(history.steps()).toHaveLength(1);
  });

  it("starts a new undo step when editing resumes after the touch", () => {
    const history = new BoardHistory();
    let board = freshBoard();
    const original = board.cards["card-1"].title;
    const first = updateCard("card-1", "First", { quiet: true });
    history.push(board, first);
    board = apply(board, first);
    const touch: BoardAction = {
      type: "TOUCH_CARD",
      cardId: "card-1",
      at: AT + 1,
    };
    history.push(board, touch);
    board = apply(board, touch);
    const second = updateCard("card-1", "Second", { quiet: true });
    history.push(board, second);
    board = apply(board, second);
    board = apply(board, history.undo()!);
    expect(board.cards["card-1"].title).toBe("First");
    board = apply(board, history.undo()!);
    expect(board.cards["card-1"].title).toBe(original);
    board = apply(board, history.redo()!);
    board = apply(board, history.redo()!);
    expect(board.cards["card-1"].title).toBe("Second");
  });

  it("redo replays the text, not the debounced touch", () => {
    const history = new BoardHistory();
    const before = freshBoard();
    const original = before.cards["card-1"].title;

    // A typing session: two quiet keystrokes and the debounced stamp.
    let board = before;
    for (const title of ["T", "Typ"]) {
      const command = updateCard("card-1", title, { quiet: true });
      history.push(board, command);
      board = apply(board, command);
    }
    const touch: BoardAction = {
      type: "TOUCH_CARD",
      cardId: "card-1",
      at: AT + 1,
    };
    history.push(board, touch);
    board = apply(board, touch);
    expect(history.steps()).toHaveLength(1);

    const undone = apply(board, history.undo()!);
    expect(undone.cards["card-1"].title).toBe(original);

    // Redo must bring the typed title back — replaying the touch would only
    // move `updatedAt` and leave the old text in place (live bug 2026-09-18).
    const redone = apply(undone, history.redo()!);
    expect(redone.cards["card-1"].title).toBe("Typ");
  });

  it("coalesces a title and a description edit into one redo", () => {
    const history = new BoardHistory();
    const before = freshBoard();
    let board = before;
    const withTitle = {
      ...updateCard("card-1", "New title"),
    } as BoardAction;
    history.push(board, withTitle);
    board = apply(board, withTitle);
    const withDescription: BoardAction = {
      type: "UPDATE_CARD",
      cardId: "card-1",
      description: "New description",
      at: AT + 1,
    };
    history.push(board, withDescription);
    board = apply(board, withDescription);
    expect(history.steps()).toHaveLength(1);

    const undone = apply(board, history.undo()!);
    expect(undone.cards["card-1"].title).toBe(before.cards["card-1"].title);
    expect(undone.cards["card-1"].description).toBe(
      before.cards["card-1"].description,
    );

    // Redo replays one command, so it must carry both fields of the run.
    const redone = apply(undone, history.redo()!);
    expect(redone.cards["card-1"].title).toBe("New title");
    expect(redone.cards["card-1"].description).toBe("New description");
  });

  it("a standalone touch neither becomes a step nor clears redo", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, updateCard("card-1", "A"));
    history.undo();

    // The debounced stamp often lands right after an undo — recording it
    // would wipe the redo the user is about to use and then offer an undo
    // press that only moves a timestamp.
    const recorded = history.push(board, {
      type: "TOUCH_CARD",
      cardId: "card-1",
      at: AT + 1,
    });
    expect(recorded).toBe(false);
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);
    expect(history.redo()).toMatchObject({ type: "UPDATE_CARD" });
  });

  it("does not coalesce edits for different cards", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, updateCard("card-1", "A"));
    history.push(board, updateCard("card-2", "B"));
    expect(history.steps()).toHaveLength(2);
  });

  it("does not coalesce non-UPDATE_CARD commands", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, updateCard("card-1", "A"));
    history.push(board, {
      type: "ADD_CARD",
      newCardId: "c-new",
      columnId: "col-done",
      title: "X",
      at: AT,
    });
    expect(history.steps()).toHaveLength(2);
  });

  it("respects the step limit", () => {
    const history = new BoardHistory(3);
    const board = freshBoard();
    for (let i = 0; i < 5; i++) {
      // Alternate cards so nothing coalesces.
      history.push(
        board,
        updateCard(i % 2 === 0 ? "card-1" : "card-2", `T${i}`),
      );
    }
    expect(history.steps()).toHaveLength(3);
  });

  it("a fresh step of the user's own clears the redo stack", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, updateCard("card-1", "A"));
    history.undo();
    expect(history.canRedo()).toBe(true);

    history.push(board, updateCard("card-2", "B"));
    expect(history.canRedo()).toBe(false);
  });

  it("reset forgets everything", () => {
    const history = new BoardHistory();
    history.push(freshBoard(), updateCard("card-1", "A"));
    history.reset();
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
  });

  it("dropUndone throws away a step whose command changed nothing", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, updateCard("card-1", "A"));
    history.push(board, updateCard("card-2", "B"));

    // The step came out and turned out to be empty: it must not go back to
    // either stack, or Ctrl+Z would keep landing on it and do nothing.
    history.undo();
    history.dropUndone();
    expect(history.canRedo()).toBe(false);
    // The step below it is still there and still undoable.
    expect(history.canUndo()).toBe(true);
    expect(history.undo()).toMatchObject({ cardId: "card-1" });
  });

  /**
   * Groundwork for the shared board (TASK-29/30): a command that is not the
   * user's own must never become one of *their* undo steps, must not wipe
   * their redo stack, and invalidates the steps it has overtaken.
   */
  describe("foreign commands", () => {
    it("never enter the undo stack and leave redo alone", () => {
      const history = new BoardHistory();
      const board = freshBoard();
      history.push(board, updateCard("card-1", "Mine"));
      history.undo();
      expect(history.canRedo()).toBe(true);

      const recorded = history.push(board, updateCard("card-2", "Theirs"), {
        foreign: true,
      });
      expect(recorded).toBe(false);
      expect(history.canUndo()).toBe(false);
      // Someone else's edit is not a reason to drop the user's redo.
      expect(history.canRedo()).toBe(true);
    });

    it("mark a step dead when they touch the same entity", () => {
      const history = new BoardHistory();
      const board = freshBoard();
      history.push(board, updateCard("card-1", "Mine"));
      history.push(board, updateCard("card-2", "Also mine"));

      history.push(board, updateCard("card-2", "Theirs"), { foreign: true });

      // The overtaken step is skipped; the untouched one still undoes.
      expect(history.canUndo()).toBe(true);
      expect(history.undo()).toMatchObject({ cardId: "card-1" });
      expect(history.canUndo()).toBe(false);
    });

    it("break the coalescing run", () => {
      const history = new BoardHistory();
      const board = freshBoard();
      history.push(board, updateCard("card-1", "T"));
      history.push(board, updateCard("card-9", "Theirs"), { foreign: true });
      history.push(board, updateCard("card-1", "Ty"));
      // Two steps: the foreign command ended the typing session.
      expect(history.steps()).toHaveLength(2);
    });

    it("never revive a dead step — a new edit starts a fresh one", () => {
      const history = new BoardHistory();
      const board = freshBoard();
      history.push(board, updateCard("card-1", "T"));
      history.push(board, updateCard("card-1", "Theirs"), { foreign: true });
      history.push(board, updateCard("card-1", "Ty"));

      // A fresh second step, not the dead one extended.
      expect(history.steps()).toHaveLength(2);
      // Undo skips the dead step and lands on the new one — the undo of
      // the fresh step (harness feeds one static `before`, so the base
      // title comes back), not the dead step's command.
      expect(history.canUndo()).toBe(true);
      expect(history.undo()).toMatchObject({
        title: "Design the new onboarding flow",
      });
      expect(history.canUndo()).toBe(false);
    });
  });

  it("marks a local board rename dead when someone else renames it", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, {
      type: "RENAME_BOARD",
      boardId: board.id,
      title: "Mine",
      at: AT,
    } as BoardAction);

    // The server's board touch is the plain board id.
    history.markForeign([board.id]);

    expect(history.canUndo()).toBe(false);
    expect(history.undo()).toBeNull();
  });

  it("marks a local column-style change dead when someone else changes it", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, {
      type: "SET_BOARD_COLUMN_STYLE",
      boardId: board.id,
      columnStyle: "band",
      at: AT,
    } as BoardAction);

    history.markForeign([board.id]);

    expect(history.canUndo()).toBe(false);
    expect(history.undo()).toBeNull();
  });

  it("keeps commands, not boards — 50 steps stay in kilobytes", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    for (let i = 0; i < 50; i++) {
      history.push(board, {
        type: "RENAME_COLUMN",
        columnId: i % 2 === 0 ? "col-backlog" : "col-done",
        title: `Title ${i}`,
        at: AT + i,
      });
    }
    expect(history.steps()).toHaveLength(50);
    for (const step of history.steps()) {
      // No step carries a board: no `columns`/`cards` pair anywhere in it.
      expect(step.do).not.toHaveProperty("columns");
      expect(step.undo).not.toHaveProperty("columns");
      expect(step.do).not.toHaveProperty("board");
      expect(step.undo).not.toHaveProperty("board");
    }
    const bytes = JSON.stringify(history.steps()).length;
    // A single seed board serializes to more than this on its own.
    expect(bytes).toBeLessThan(20_000);
  });

  it("stays in kilobytes even in the worst case for a card's feed", () => {
    // The heaviest step there is: a card command whose inverse carries the
    // card's activity feed back, on a card whose feed is already full, with
    // the types alternating so nothing coalesces into one step.
    const card = {
      id: "card-1",
      title: "Card",
      labelIds: [] as string[],
      createdAt: 1,
      updatedAt: 1,
      activity: Array.from({ length: MAX_CARD_ACTIVITY }, (_, i) => ({
        id: `ev-${i}`,
        type: "renamed" as const,
        at: 1000 + i,
        actorId: null,
      })),
    };
    let board: Board = {
      id: "b-1",
      title: "Board",
      columns: [
        { id: "col-1", title: "Column", cardIds: ["card-1"], createdAt: 1 },
      ],
      cards: { "card-1": card },
      labels: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const history = new BoardHistory();
    for (let i = 0; i < 50; i++) {
      const at = 2_000_000 + i * 5000;
      const action: BoardAction =
        i % 2 === 0
          ? { type: "SET_CARD_DUE_DATE", cardId: "card-1", dueDate: at, at }
          : { type: "UPDATE_CARD", cardId: "card-1", title: `T${i}`, at };
      history.push(board, action);
      board = boardReducer([board], action)[0];
    }
    expect(history.steps()).toHaveLength(50);
    // Measured: ~167 KB. Fifty snapshots of a large board would be tens of
    // megabytes — that is the whole point of keeping commands instead.
    expect(JSON.stringify(history.steps()).length).toBeLessThan(300_000);
  });
});

/**
 * TASK-29: a command the server refused must not stay in the history —
 * `rollbackStep` hands the exact inverse back (the caller applies it) and
 * removes the step; a step buried under newer commands is only marked dead.
 */
describe("BoardHistory rollback (TASK-29)", () => {
  it("reverts and removes the newest step", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    const action = updateCard("card-1", "Mine");
    history.push(board, action);

    const outcome = history.rollbackStep(action);
    expect(outcome.kind).toBe("reverted");
    if (outcome.kind === "reverted") {
      expect(outcome.undo).toMatchObject({
        type: "UPDATE_CARD",
        cardId: "card-1",
        title: board.cards["card-1"].title,
      });
    }
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
  });

  it("finds the step by commandId when the object differs", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    const action = {
      ...updateCard("card-1", "Mine"),
      commandId: "cmd-1",
    } as BoardAction;
    history.push(board, action);

    const outcome = history.rollbackStep({
      ...updateCard("card-1", "Mine"),
      commandId: "cmd-1",
    } as BoardAction);
    expect(outcome.kind).toBe("reverted");
  });

  it("marks a buried step dead instead of reverting it", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    const first = updateCard("card-1", "A");
    history.push(board, first);
    history.push(board, updateCard("card-2", "B"));

    expect(history.rollbackStep(first)).toEqual({ kind: "dead" });
    // Undo skips the buried step and reaches the newer one.
    expect(history.undo()).toMatchObject({ cardId: "card-2" });
  });

  it("reverts only the refused tail of a coalesced edit", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    const first = {
      ...updateCard("card-1", "Confirmed"),
      commandId: "confirmed",
    } as BoardAction;
    const second = {
      ...updateCard("card-1", "Refused"),
      commandId: "refused",
    } as BoardAction;
    const confirmed = apply(board, first);
    history.push(board, first);
    history.push(confirmed, second);
    expect(history.steps()).toHaveLength(1);

    const rollback = history.rollbackStep(second);
    expect(rollback).toMatchObject({
      kind: "reverted",
      undo: { title: "Confirmed" },
    });
    if (rollback.kind !== "reverted") return;
    expect(apply(apply(confirmed, second), rollback.undo)).toEqual(confirmed);
    expect(history.undo()).toMatchObject({
      title: board.cards["card-1"].title,
    });
    expect(history.redo()).toMatchObject({ title: "Confirmed" });
  });

  it.each([true, false])(
    "keeps the accepted title when its delayed stamp follows a refused edit (stamp accepted: %s)",
    (stampAccepted) => {
      const history = new BoardHistory();
      const board = freshBoard();
      const first = {
        ...updateCard("card-1", "Confirmed", { quiet: true }),
        commandId: "confirmed",
      } as BoardAction;
      const second = {
        ...updateCard("card-1", "Refused", { quiet: true }),
        commandId: "refused",
        at: AT + 1,
      } as BoardAction;
      const stamp = {
        type: "TOUCH_CARD",
        cardId: "card-1",
        at: AT + 2,
      } as const;
      history.push(board, first);
      const confirmed = apply(board, first);
      history.push(confirmed, second);
      const pending = apply(confirmed, second);
      history.push(pending, stamp);

      const rollback = history.rollbackStep(second);
      expect(rollback).toMatchObject({
        kind: "reverted",
        undo: { title: "Confirmed", cardUpdatedAt: stamp.at },
      });
      if (rollback.kind !== "reverted") return;
      const rolledBack = apply(apply(pending, stamp), rollback.undo);
      expect(rolledBack).toEqual(apply(confirmed, stamp));

      if (!stampAccepted) {
        const stampRollback = history.rollbackStep(stamp);
        expect(stampRollback).toMatchObject({ kind: "reverted" });
        if (stampRollback.kind !== "reverted") return;
        expect(apply(rolledBack, stampRollback.undo)).toEqual(confirmed);
      }
      expect(history.undo()).toMatchObject({
        title: board.cards["card-1"].title,
      });
      expect(history.redo()).toMatchObject({
        title: "Confirmed",
        at: stampAccepted ? stamp.at : AT,
      });
    },
  );

  it.each(["SET_CARD_EPIC", "MOVE_CARD"] as const)(
    "rebases a later %s inverse past the failed assignment",
    (type) => {
      const history = new BoardHistory();
      const board = freshBoard();
      board.epics = ["failed-epic", "chosen-epic"].map((id, position) => ({
        id,
        title: id,
        color: "rose",
        status: "active",
        position,
        createdAt: 1,
        updatedAt: 1,
      }));
      const failed: BoardAction = {
        type: "SET_CARD_EPIC",
        cardId: "card-1",
        epicId: "failed-epic",
        at: AT,
        activityIds: ["failed-activity"],
      };
      const choice = {
        ...failed,
        epicId: "chosen-epic",
        at: AT + 1,
        activityIds: ["chosen-activity"],
      };
      const later: BoardAction =
        type === "MOVE_CARD"
          ? {
              ...choice,
              type,
              fromColumnId: "col-backlog",
              fromIndex: 0,
              toColumnId: "col-progress",
              toIndex: 1,
            }
          : choice;
      const optimistic = apply(board, failed);
      expect(optimistic.cards["card-1"].activity).toContainEqual(
        expect.objectContaining({ id: "failed-activity" }),
      );
      history.push(board, failed);
      history.push(optimistic, later);

      expect(history.rollbackStep(failed, true)).toEqual({
        kind: "superseded",
      });
      const restored = apply(apply(optimistic, later), history.undo()!);
      expect(restored.cards["card-1"]).toEqual(board.cards["card-1"]);
      expect(restored.columns).toEqual(board.columns);
      expect(history.canUndo()).toBe(false);
      expect(history.redo()).toEqual(later);
      expect(apply(restored, later).cards["card-1"].epicId).toBe("chosen-epic");
      expect(history.canRedo()).toBe(false);
    },
  );

  it("reports none for a command that recorded no step", () => {
    const history = new BoardHistory();
    expect(history.rollbackStep(updateCard("card-1", "X"))).toEqual({
      kind: "none",
    });
  });

  it("restores an undone step when its undo never reached the server", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, updateCard("card-1", "A"));
    history.undo();
    history.restoreUndone();
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);
    expect(history.undo()).toMatchObject({ cardId: "card-1" });
  });

  it("restores a redone step when its redo never reached the server", () => {
    const history = new BoardHistory();
    const board = freshBoard();
    history.push(board, updateCard("card-1", "A"));
    history.undo();
    history.redo();
    history.restoreRedone();
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);
  });

  it("restores nothing on an empty stack", () => {
    const history = new BoardHistory();
    expect(() => {
      history.restoreUndone();
      history.restoreRedone();
    }).not.toThrow();
  });
});

describe("BoardHistory foreign marking from the refetch (TASK-29)", () => {
  it("marks overtaken steps dead and counts what undo skipped", () => {
    const history = new BoardHistory();
    history.push(freshBoard(), updateCard("card-1", "Mine"));
    history.markForeign(["card-1"]);

    expect(history.canUndo()).toBe(false);
    expect(history.undo()).toBeNull();
    expect(history.consumeSkippedDead()).toBe(1);
    expect(history.consumeSkippedDead()).toBe(0);
  });

  it("counts dead steps skipped by redo as well", () => {
    const history = new BoardHistory();
    history.push(freshBoard(), updateCard("card-1", "Mine"));
    history.undo();
    history.markForeign(["card-1"]);

    expect(history.redo()).toBeNull();
    expect(history.consumeSkippedDead()).toBe(1);
  });

  it("ignores an empty id list", () => {
    const history = new BoardHistory();
    history.push(freshBoard(), updateCard("card-1", "Mine"));
    history.markForeign([]);
    expect(history.canUndo()).toBe(true);
  });
});

import { beforeAll, describe, expect, it } from "vitest";

import {
  boardReducer,
  duplicateChecklistId,
  duplicateChecklistItemId,
  initialBoardState,
  type BoardAction,
  type BoardState,
} from "./board-reducer";
import type { Board, Card } from "../types/kanban";
import { LIMITS, UNTITLED_CARD_TITLE } from "../types/kanban";
import { invert } from "./invert";

/**
 * Tests for the pure board reducer — the core move logic (cards within and
 * across columns, column reordering), plus the CRUD actions. Each test
 * reduces a fresh seed board and inspects the returned state (never mutating
 * the input).
 */

function freshBoard(): Board {
  return initialBoardState()[0];
}

/**
 * Fields the reducer no longer invents (TASK-21.7a): the command clock and
 * the ids of whatever a command creates. A test that does not care about
 * the exact value leaves them out and the helpers below stamp one; a test
 * that asserts on them passes them explicitly and the stamp steps aside.
 */
type Stamped =
  | "at"
  | "commandId"
  | "activityIds"
  | "fromIndex"
  | "newCardId"
  | "newCardIds"
  | "newColumnId"
  | "newChecklistId"
  | "newItemId";

type Unstamped<A> = A extends unknown
  ? Omit<A, Stamped> & Partial<Pick<A, Extract<keyof A, Stamped>>>
  : never;

/** A command as a test writes it: only what the test actually cares about. */
type TestAction = Unstamped<BoardAction>;

// Later than the seed board's own timestamps, so "bumped the stamp"
// assertions stay true, and one millisecond per command so repeats keep
// their order.
const CLOCK = Date.now();
let commands = 0;

function stamp(action: TestAction, state?: BoardState): BoardAction {
  commands += 1;
  const filled = { at: CLOCK + commands, ...action } as Record<
    string,
    unknown
  > & { type: string };
  const id = (kind: string) => `${kind}-${commands}`;
  if (filled.type === "ADD_COLUMN") filled.newColumnId ??= id("new-col");
  if (filled.type === "ADD_CARD") filled.newCardId ??= id("new-card");
  if (filled.type === "DUPLICATE_CARD") filled.newCardId ??= id("copy-card");
  if (filled.type === "DUPLICATE_COLUMN") {
    filled.newColumnId ??= id("copy-col");
    // Positional ids for the copies — exactly one per source card, or the
    // reducer refuses the command (S-2).
    const board =
      state?.find((b) => b.id === filled.boardId) ?? state?.[0] ?? undefined;
    const source = board?.columns.find((c) => c.id === filled.columnId);
    filled.newCardIds ??= Array.from(
      { length: source?.cardIds.length ?? 0 },
      (_, i) => `${id("copy-card")}-${i}`,
    );
  }
  if (filled.type === "ADD_CHECKLIST") {
    filled.newChecklistId ??= id("new-checklist");
  }
  if (filled.type === "ADD_CHECKLIST_ITEM") filled.newItemId ??= id("new-item");
  // The reducer moves a card by id; the index only matters to the inverse.
  if (filled.type === "MOVE_CARD") filled.fromIndex ??= 0;
  return filled as unknown as BoardAction;
}

function reduceState(state: BoardState, action: TestAction): BoardState {
  return boardReducer(state, stamp(action, state));
}

function reduceBoard(seed: Board, action: TestAction): Board {
  return reduceState([seed], action)[0];
}

describe("boardReducer — columns", () => {
  it("adds a column at the end", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_COLUMN",
      title: "Testing",
    });
    expect(board.columns.map((c) => c.title)).toEqual([
      "Backlog",
      "In Progress",
      "Done",
      "Testing",
    ]);
  });

  it("renames a column", () => {
    const board = reduceBoard(freshBoard(), {
      type: "RENAME_COLUMN",
      columnId: "col-backlog",
      title: "Ideas",
    });
    expect(board.columns[0].title).toBe("Ideas");
  });

  it("does not write a step when a column rename changes nothing", () => {
    const board = freshBoard();
    // Renaming to the current title leaves the board object untouched.
    const same = reduceState([board], {
      type: "RENAME_COLUMN",
      columnId: "col-backlog",
      title: board.columns[0].title,
    })[0];
    expect(same).toBe(board);

    // A missing column is a no-op too, not a fresh board.
    const missing = reduceState([board], {
      type: "RENAME_COLUMN",
      columnId: "col-missing",
      title: "Ideas",
    })[0];
    expect(missing).toBe(board);
  });

  it("deletes a column and cascades to its cards", () => {
    const board = reduceBoard(freshBoard(), {
      type: "DELETE_COLUMN",
      columnId: "col-backlog",
    });
    expect(board.columns.map((c) => c.id)).toEqual([
      "col-progress",
      "col-done",
    ]);
    // card-1 / card-2 / card-6 lived in the deleted column.
    expect(board.cards["card-1"]).toBeUndefined();
    expect(board.cards["card-2"]).toBeUndefined();
    expect(board.cards["card-3"]).toBeDefined();
  });
});

describe("boardReducer — board", () => {
  it("renames the board title", () => {
    const board = reduceBoard(freshBoard(), {
      type: "RENAME_BOARD",
      title: "Launch 2.0",
    });
    expect(board.title).toBe("Launch 2.0");
  });

  it("trims the title and rejects empty names", () => {
    const trimmed = reduceBoard(freshBoard(), {
      type: "RENAME_BOARD",
      title: "  Launch 2.0  ",
    });
    expect(trimmed.title).toBe("Launch 2.0");

    const empty = reduceBoard(freshBoard(), {
      type: "RENAME_BOARD",
      title: "   ",
    });
    expect(empty.title).toBe("Product Launch");
  });
});

describe("boardReducer — cards", () => {
  it("adds a card to the end of a column", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      columnId: "col-done",
      title: "Ship it",
    });
    const done = board.columns.find((c) => c.id === "col-done");
    expect(done).toBeDefined();
    expect(done?.cardIds.at(-1)).toBeDefined();
    expect(board.cards[done?.cardIds.at(-1) ?? ""]?.title).toBe("Ship it");
  });

  it("attaches labels to a card created with labelIds", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      columnId: "col-done",
      title: "Buy milk",
      labelIds: ["label-urgent", "label-later"],
    });
    const done = board.columns.find((c) => c.id === "col-done");
    const id = done?.cardIds.at(-1) ?? "";
    const card = board.cards[id];
    expect(card).toBeDefined();
    expect(card?.labelIds).toEqual(["label-urgent", "label-later"]);
  });

  it.each([
    ["duplicate", ["label-urgent", "label-urgent"]],
    ["unavailable", ["label-urgent", "gone"]],
  ] as const)("rejects the entire create for a %s label", (_, labelIds) => {
    const board = freshBoard();
    const after = reduceBoard(board, {
      type: "ADD_CARD",
      columnId: "col-done",
      newCardId: "new-card",
      title: "Ship it",
      labelIds: [...labelIds],
    });
    expect(after).toBe(board);
    expect(after.cards["new-card"]).toBeUndefined();
  });

  it("creates a card without labels when labelIds is omitted", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      columnId: "col-done",
      title: "No labels",
    });
    const done = board.columns.find((c) => c.id === "col-done");
    expect(board.cards[done?.cardIds.at(-1) ?? ""]?.labelIds).toEqual([]);
  });

  it("inserts a card at atIndex (inline hover-zone add)", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      columnId: "col-done",
      title: "First!",
      atIndex: 0,
    });
    const done = board.columns.find((c) => c.id === "col-done");
    const newId = done?.cardIds[0] ?? "";
    expect(board.cards[newId]?.title).toBe("First!");
  });

  it("clamps atIndex beyond the column length to an append", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      columnId: "col-done",
      title: "Too far",
      atIndex: 99,
    });
    const done = board.columns.find((c) => c.id === "col-done");
    expect(board.cards[done?.cardIds.at(-1) ?? ""]?.title).toBe("Too far");
  });

  it("updates a card title", () => {
    const board = reduceBoard(freshBoard(), {
      type: "UPDATE_CARD",
      cardId: "card-5",
      title: "Fix auth bug (urgent)",
    });
    expect(board.cards["card-5"].title).toBe("Fix auth bug (urgent)");
  });

  it("deletes a card and removes it from its column", () => {
    const board = reduceBoard(freshBoard(), {
      type: "DELETE_CARD",
      cardId: "card-5",
    });
    expect(board.cards["card-5"]).toBeUndefined();
    const progress = board.columns.find((c) => c.id === "col-progress");
    expect(progress?.cardIds).toEqual(["card-4"]);
  });

  it("stamps the card when a label is attached or detached", () => {
    const seed = freshBoard();
    const attachAt = seed.cards["card-2"].updatedAt + 1;
    const board = reduceBoard(seed, {
      type: "SET_CARD_LABEL",
      cardId: "card-2",
      labelId: "label-urgent",
      on: true,
      at: attachAt,
    });
    expect(board.cards["card-2"].labelIds).toContain("label-urgent");
    expect(board.cards["card-2"].updatedAt).toBe(attachAt);

    const cleared = reduceBoard(board, {
      type: "SET_CARD_LABEL",
      cardId: "card-2",
      labelId: "label-urgent",
      on: false,
      at: attachAt + 1,
    });
    expect(cleared.cards["card-2"].labelIds).not.toContain("label-urgent");
    expect(cleared.cards["card-2"].updatedAt).toBe(attachAt + 1);
  });

  it("uses the saved card stamp when undoing a label change", () => {
    const seed = freshBoard();
    const card = seed.cards["card-2"];
    const next = reduceBoard(seed, {
      type: "SET_CARD_LABEL",
      cardId: card.id,
      labelId: "label-dev",
      on: false,
      inverse: true,
      cardUpdatedAt: card.updatedAt - 1,
      at: card.updatedAt + 1,
    });
    expect(next.cards[card.id].labelIds).toEqual([]);
    expect(next.cards[card.id].updatedAt).toBe(card.updatedAt - 1);
  });

  it.each([
    ["unknown label", "card-2", "no-such-label", true],
    ["unknown card", "no-such-card", "label-dev", true],
    ["already attached", "card-2", "label-dev", true],
    ["already detached", "card-2", "label-urgent", false],
  ])(
    "keeps the card stamp for a label no-op (%s)",
    (_case, cardId, labelId, on) => {
      const board = freshBoard();
      const card = board.cards["card-2"];
      const updatedAt = card.updatedAt;
      const next = reduceBoard(board, {
        type: "SET_CARD_LABEL",
        cardId,
        labelId,
        on,
        at: updatedAt + 1,
      });
      // Seed card-2 already carries the Development label — unchanged.
      expect(next.cards["card-2"].labelIds).toEqual(["label-dev"]);
      expect(next.cards["card-2"].updatedAt).toBe(updatedAt);
      expect(next).toBe(board);
    },
  );
});

describe("boardReducer — LABEL management", () => {
  it("adds a label", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_LABEL",
      label: { id: "label-new", name: "Docs", color: "blue" },
    });
    expect(board.labels.some((l) => l.id === "label-new")).toBe(true);
  });

  it("renames a label", () => {
    const board = reduceBoard(freshBoard(), {
      type: "RENAME_LABEL",
      labelId: "label-design",
      name: "UX",
    });
    expect(board.labels.find((l) => l.id === "label-design")?.name).toBe("UX");
  });

  it("recolors a label", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_LABEL_COLOR",
      labelId: "label-design",
      color: "pink",
    });
    expect(board.labels.find((l) => l.id === "label-design")?.color).toBe(
      "pink",
    );
  });

  it("does not write a step when a label rename changes nothing", () => {
    const board = freshBoard();
    const label = board.labels[0];

    // Same name.
    const same = reduceState([board], {
      type: "RENAME_LABEL",
      labelId: label.id,
      name: label.name,
    })[0];
    expect(same).toBe(board);

    // Blank input falls back to the current name — still a no-op.
    const blank = reduceState([board], {
      type: "RENAME_LABEL",
      labelId: label.id,
      name: "   ",
    })[0];
    expect(blank).toBe(board);

    // Missing label.
    const missing = reduceState([board], {
      type: "RENAME_LABEL",
      labelId: "label-missing",
      name: "Docs",
    })[0];
    expect(missing).toBe(board);
  });

  it("does not write a step when a label recolor changes nothing", () => {
    const board = freshBoard();
    const label = board.labels[0];

    const same = reduceState([board], {
      type: "SET_LABEL_COLOR",
      labelId: label.id,
      color: label.color,
    })[0];
    expect(same).toBe(board);

    const missing = reduceState([board], {
      type: "SET_LABEL_COLOR",
      labelId: "label-missing",
      color: "pink",
    })[0];
    expect(missing).toBe(board);
  });

  it("deletes a label and strips it from every card", () => {
    const board = freshBoard();
    // card-5 has Urgent from the seed; give card-1 the label too.
    expect(board.cards["card-5"].labelIds).toContain("label-urgent");
    const withLabel = reduceBoard(board, {
      type: "SET_CARD_LABEL",
      cardId: "card-1",
      labelId: "label-urgent",
      on: true,
    });
    expect(withLabel.cards["card-1"].labelIds).toContain("label-urgent");

    const next = reduceBoard(withLabel, {
      type: "DELETE_LABEL",
      labelId: "label-urgent",
    });
    expect(next.labels.some((l) => l.id === "label-urgent")).toBe(false);
    expect(next.cards["card-1"].labelIds).not.toContain("label-urgent");
    expect(next.cards["card-5"].labelIds).not.toContain("label-urgent");
  });

  // TASK-183.3: one delete touches every card wearing the label. Each one
  // gets the command stamp, and the inverse's per-card stamps bring back the
  // exact pre-delete values.
  it("stamps every card on a multi-card label delete and restores each prior stamp", () => {
    const seed = reduceBoard(freshBoard(), {
      type: "SET_CARD_LABEL",
      cardId: "card-1",
      labelId: "label-urgent",
      on: true,
    });
    const affected = ["card-1", "card-5"];
    const label = seed.labels.find((entry) => entry.id === "label-urgent")!;
    const at = CLOCK + 50;
    const deleted = boardReducer([seed], {
      type: "DELETE_LABEL",
      labelId: label.id,
      at,
    } as BoardAction)[0];
    for (const id of affected) {
      expect(deleted.cards[id].labelIds).not.toContain(label.id);
      expect(deleted.cards[id].updatedAt).toBe(at);
    }
    // A card without the label is untouched.
    expect(deleted.cards["card-2"]).toBe(seed.cards["card-2"]);

    const assignments = affected.map((cardId) => ({
      cardId,
      index: seed.cards[cardId].labelIds.indexOf(label.id),
      updatedAt: seed.cards[cardId].updatedAt,
    }));
    const restoreAt = at + 100;
    const restored = boardReducer([deleted], {
      type: "RESTORE_LABEL",
      label,
      index: seed.labels.findIndex((entry) => entry.id === label.id),
      assignments,
      at: restoreAt,
    } as BoardAction)[0];
    for (const id of affected) {
      expect(restored.cards[id].labelIds).toEqual(seed.cards[id].labelIds);
      expect(restored.cards[id].updatedAt).toBe(seed.cards[id].updatedAt);
    }
    expect(restored.cards["card-2"].updatedAt).toBe(
      seed.cards["card-2"].updatedAt,
    );
  });

  it("accepts a pre-183.3 label restore and falls back to the command stamp", () => {
    const seed = freshBoard();
    const label = seed.labels.find((entry) => entry.id === "label-urgent")!;
    const deleted = reduceBoard(seed, {
      type: "DELETE_LABEL",
      labelId: label.id,
    });
    const at = CLOCK + 200;
    const restored = boardReducer([deleted], {
      type: "RESTORE_LABEL",
      label,
      index: seed.labels.findIndex((entry) => entry.id === label.id),
      // An old inverse has no per-card `updatedAt`.
      assignments: [{ cardId: "card-5", index: 0 }],
      at,
    } as BoardAction)[0];
    expect(restored.cards["card-5"].labelIds).toContain(label.id);
    expect(restored.cards["card-5"].updatedAt).toBe(at);
  });
});

describe("boardReducer — MOVE_CARD", () => {
  const ids = (board: Board, columnId: string) =>
    board.columns.find((c) => c.id === columnId)?.cardIds;

  it("reorders a card within the same column", () => {
    const board = reduceBoard(freshBoard(), {
      type: "MOVE_CARD",
      cardId: "card-1",
      fromColumnId: "col-backlog",
      toColumnId: "col-backlog",
      toIndex: 1, // arrayMove semantics: final position of the card
    });
    expect(ids(board, "col-backlog")).toEqual(["card-2", "card-1", "card-6"]);
  });

  it("moves a card to the end of another column", () => {
    const board = reduceBoard(freshBoard(), {
      type: "MOVE_CARD",
      cardId: "card-1",
      fromColumnId: "col-backlog",
      toColumnId: "col-progress",
      toIndex: 2, // beyond the 2 existing cards → clamped to end
    });
    expect(ids(board, "col-backlog")).toEqual(["card-2", "card-6"]);
    expect(ids(board, "col-progress")).toEqual(["card-4", "card-5", "card-1"]);
  });

  it("moves a card to the middle of another column", () => {
    const board = reduceBoard(freshBoard(), {
      type: "MOVE_CARD",
      cardId: "card-6",
      fromColumnId: "col-backlog",
      toColumnId: "col-progress",
      toIndex: 1,
    });
    expect(ids(board, "col-progress")).toEqual(["card-4", "card-6", "card-5"]);
  });

  it("is a no-op when the target position is unchanged", () => {
    const board = freshBoard();
    const next = reduceBoard(board, {
      type: "MOVE_CARD",
      cardId: "card-1",
      fromColumnId: "col-backlog",
      toColumnId: "col-backlog",
      toIndex: 0,
    });
    expect(next.columns).toEqual(board.columns);
  });

  it("ignores unknown card ids", () => {
    const board = freshBoard();
    const next = reduceBoard(board, {
      type: "MOVE_CARD",
      cardId: "ghost",
      fromColumnId: "col-backlog",
      toColumnId: "col-done",
      toIndex: 0,
    });
    expect(next).toEqual(board);
  });
});

describe("boardReducer — MOVE_COLUMN", () => {
  const ids = (board: Board) => board.columns.map((c) => c.id);

  it("moves a column forward", () => {
    const board = reduceBoard(freshBoard(), {
      type: "MOVE_COLUMN",
      columnId: "col-backlog",
      fromIndex: 0,
      toIndex: 2,
    });
    expect(ids(board)).toEqual(["col-progress", "col-done", "col-backlog"]);
  });

  it("moves a column backward", () => {
    const board = reduceBoard(freshBoard(), {
      type: "MOVE_COLUMN",
      columnId: "col-done",
      fromIndex: 2,
      toIndex: 0,
    });
    expect(ids(board)).toEqual(["col-done", "col-backlog", "col-progress"]);
  });

  it("moves a column to an adjacent position", () => {
    const board = reduceBoard(freshBoard(), {
      type: "MOVE_COLUMN",
      columnId: "col-progress",
      fromIndex: 1,
      toIndex: 2,
    });
    expect(ids(board)).toEqual(["col-backlog", "col-done", "col-progress"]);
  });

  it("is a no-op for an unchanged position or unknown column", () => {
    const board = freshBoard();
    const same = reduceBoard(board, {
      type: "MOVE_COLUMN",
      columnId: "col-progress",
      fromIndex: 1,
      toIndex: 1,
    });
    expect(same.columns).toEqual(board.columns);

    const unknown = reduceBoard(board, {
      type: "MOVE_COLUMN",
      columnId: "col-ghost",
      fromIndex: 1,
      toIndex: 2,
    });
    expect(unknown.columns).toEqual(board.columns);
  });
});

describe("boardReducer — UPDATE_CARD patch", () => {
  it("updates only the title when description is not provided", () => {
    const board = reduceBoard(freshBoard(), {
      type: "UPDATE_CARD",
      cardId: "card-2", // a card without a seed description
      title: "New title",
    });
    expect(board.cards["card-2"].title).toBe("New title");
    expect(board.cards["card-2"].description).toBeUndefined();
  });

  it("updates only the description when title is not provided", () => {
    const board = reduceBoard(freshBoard(), {
      type: "UPDATE_CARD",
      cardId: "card-1",
      description: "Detailed notes",
    });
    expect(board.cards["card-1"].title).toBe("Design the new onboarding flow");
    expect(board.cards["card-1"].description).toBe("Detailed notes");
  });

  it("clears an existing description with an empty string", () => {
    const withDesc = reduceBoard(freshBoard(), {
      type: "UPDATE_CARD",
      cardId: "card-1",
      description: "Some notes",
    });
    expect(withDesc.cards["card-1"].description).toBe("Some notes");

    const cleared = reduceBoard(withDesc, {
      type: "UPDATE_CARD",
      cardId: "card-1",
      description: "",
    });
    expect(cleared.cards["card-1"].description).toBeUndefined();
  });

  it("is a no-op when nothing changes", () => {
    const board = freshBoard();
    const next = reduceBoard(board, {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: board.cards["card-1"].title,
    });
    expect(next).toEqual(board);
  });

  it("keeps the stored title when an edit would blank it", () => {
    const board = freshBoard();
    const original = board.cards["card-1"].title;
    for (const title of ["", "   ", "\n\t"]) {
      const next = reduceBoard(board, {
        type: "UPDATE_CARD",
        cardId: "card-1",
        title,
      });
      expect(next.cards["card-1"].title).toBe(original);
    }
  });
});

describe("boardReducer — quiet updatedAt (TASK-18)", () => {
  it("keeps updatedAt quiet on live edits marked quiet", () => {
    const board = freshBoard();
    const before = board.cards["card-1"].updatedAt;
    const next = reduceBoard(board, {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: "Typed live",
      quiet: true,
    });
    expect(next.cards["card-1"].title).toBe("Typed live");
    expect(next.cards["card-1"].updatedAt).toBe(before);
  });

  it("stamps one updatedAt per editing session via TOUCH_CARD", () => {
    const board = freshBoard();
    const before = board.cards["card-1"].updatedAt;
    const typed = reduceBoard(board, {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: "T",
      quiet: true,
    });
    const typedMore = reduceBoard(typed, {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: "Ty",
      quiet: true,
    });
    expect(typedMore.cards["card-1"].updatedAt).toBe(before);
    const touched = reduceBoard(typedMore, {
      type: "TOUCH_CARD",
      cardId: "card-1",
      at: 987654,
    });
    expect(touched.cards["card-1"].updatedAt).toBe(987654);
  });

  it("stamps updatedAt from the command clock, not from a clock read", () => {
    const next = reduceBoard(freshBoard(), {
      type: "TOUCH_CARD",
      cardId: "card-1",
      at: 424242,
    });
    expect(next.cards["card-1"].updatedAt).toBe(424242);
  });

  it("ignores TOUCH_CARD for a missing card", () => {
    const board = freshBoard();
    expect(reduceBoard(board, { type: "TOUCH_CARD", cardId: "nope" })).toEqual(
      board,
    );
  });
});

describe("boardReducer — card archive (TASK-18.1)", () => {
  it("archives a card: off the column, kept in board.cards", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ARCHIVE_CARD",
      cardId: "card-1",
    });
    expect(board.columns[0].cardIds).not.toContain("card-1");
    const card = board.cards["card-1"];
    expect(card).toBeDefined();
    expect(card.archivedAt).toBeGreaterThan(0);
    expect(card.activity?.at(-1)?.type).toBe("archived");
  });

  it("is a no-op when the card is already archived", () => {
    const once = reduceBoard(freshBoard(), {
      type: "ARCHIVE_CARD",
      cardId: "card-1",
    });
    expect(reduceBoard(once, { type: "ARCHIVE_CARD", cardId: "card-1" })).toBe(
      once,
    );
  });

  it("defaults only an omitted unarchive target, never a removed target", () => {
    const archived = reduceBoard(freshBoard(), {
      type: "ARCHIVE_CARD",
      cardId: "card-1",
    });
    const action = { type: "UNARCHIVE_CARD", cardId: "card-1" } as const;
    expect(reduceBoard(archived, { ...action, columnId: "removed" })).toBe(
      archived,
    );
    expect(reduceBoard(archived, action).columns[0].cardIds).toContain(
      "card-1",
    );
  });

  it("restores an archived card to the end of the picked column", () => {
    const archived = reduceBoard(freshBoard(), {
      type: "ARCHIVE_CARD",
      cardId: "card-1",
    });
    const restored = reduceBoard(archived, {
      type: "UNARCHIVE_CARD",
      cardId: "card-1",
      columnId: "col-done",
    });
    expect(restored.columns[2].cardIds).toContain("card-1");
    expect(restored.cards["card-1"].archivedAt).toBeUndefined();
    expect(restored.cards["card-1"].activity?.at(-1)?.type).toBe("unarchived");
  });

  it("is a no-op when restoring a card that is not archived", () => {
    const board = freshBoard();
    expect(
      reduceBoard(board, {
        type: "UNARCHIVE_CARD",
        cardId: "card-1",
        columnId: "col-done",
      }),
    ).toBe(board);
  });

  it("refuses a restore into a column at its WIP limit", () => {
    let board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-done",
      wipLimit: 1,
    });
    board = reduceBoard(board, { type: "ARCHIVE_CARD", cardId: "card-1" });
    // The archive dialog's own restore respects the limit (the UI shows the
    // full column disabled).
    expect(
      reduceBoard(board, {
        type: "UNARCHIVE_CARD",
        cardId: "card-1",
        columnId: "col-done",
      }),
    ).toBe(board);

    // The same command as an *undo* of the archive is never refused: the
    // card goes back where it was, limit or no limit.
    const undone = reduceBoard(board, {
      type: "UNARCHIVE_CARD",
      cardId: "card-1",
      columnId: "col-done",
      index: 0,
      inverse: true,
    });
    expect(undone.columns[2].cardIds).toEqual(["card-1", "card-3"]);
  });

  it("archives every card of a column in one step", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ARCHIVE_COLUMN_CARDS",
      columnId: "col-backlog",
      at: 555_000,
    });
    expect(board.columns[0].cardIds).toEqual([]);
    for (const id of ["card-1", "card-2", "card-6"]) {
      // One archive stamp for the whole command.
      expect(board.cards[id]?.archivedAt).toBe(555_000);
    }
    // Cards of other columns stay untouched.
    expect(board.columns[1].cardIds.length).toBeGreaterThan(0);
  });

  it("is a no-op for an empty or missing column", () => {
    const seed = freshBoard();
    const empty = reduceBoard(seed, {
      type: "ARCHIVE_COLUMN_CARDS",
      columnId: "col-backlog",
    });
    // Nothing to archive on a second pass — state identity preserved.
    expect(
      reduceBoard(empty, {
        type: "ARCHIVE_COLUMN_CARDS",
        columnId: "col-backlog",
      }),
    ).toBe(empty);
    expect(
      reduceBoard(seed, {
        type: "ARCHIVE_COLUMN_CARDS",
        columnId: "nope",
      }),
    ).toBe(seed);
  });
});

describe("boardReducer — RESTORE_BOARD and IMPORT_BOARDS", () => {
  it("restores an exact board snapshot and keeps other boards", () => {
    const seed = freshBoard();
    const restored: Board = {
      ...seed,
      title: "Restored",
      updatedAt: 1234, // untouched by restore
    };
    const two = [seed, { ...seed, id: "board-2", title: "Second" }];
    const next = reduceState(two, { type: "RESTORE_BOARD", board: restored });
    expect(next[0].title).toBe("Restored");
    expect(next[0].updatedAt).toBe(1234);
    expect(next[1]?.id).toBe("board-2");
  });

  it("imports a completely new state", () => {
    const seed = freshBoard();
    const imported: Board = {
      ...seed,
      id: "board-imported",
      title: "Imported",
    };
    const next = reduceState([seed], {
      type: "IMPORT_BOARDS",
      boards: [imported],
    });
    expect(next).toHaveLength(1);
    expect(next[0].id).toBe("board-imported");
  });

  it("keeps the client-only activity feed when the snapshot has none", () => {
    // The server aggregate never carries `activity`; a focus refetch that
    // replaces the board must not erase the feed the client recorded
    // (foreign "archived" event vanishing live, 2026-09-17).
    const withFeed = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      newCardId: "card-feed",
      columnId: "col-backlog",
      title: "Feed me",
    });
    const cardId = "card-feed";
    expect(withFeed.cards[cardId]?.activity).toHaveLength(1);

    const snapshot: Board = {
      ...withFeed,
      cards: {
        ...withFeed.cards,
        // Server copy: same data, no activity field.
        [cardId]: (() => {
          const { activity: _activity, ...rest } = withFeed.cards[cardId]!;
          return rest as Card;
        })(),
      },
    };
    const next = reduceState([withFeed], {
      type: "RESTORE_BOARD",
      board: snapshot,
    });
    expect(next[0].cards[cardId]?.activity).toEqual(
      withFeed.cards[cardId]?.activity,
    );
  });

  it("keeps the snapshot's own activity feed (rollback path)", () => {
    const local = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      newCardId: "card-1",
      columnId: "col-backlog",
      title: "Optimistic",
    });
    const before: Board = {
      ...local,
      cards: {
        ...local.cards,
        "card-1": { ...local.cards["card-1"]!, activity: [] },
      },
    };
    const next = reduceState([local], { type: "RESTORE_BOARD", board: before });
    expect(next[0].cards["card-1"]?.activity).toEqual([]);
  });
});

describe("boardReducer — checklists", () => {
  /** Add a checklist to card-1 and return the board with its id resolved. */
  function withChecklist(title = "Steps") {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      title,
    });
    const checklist = board.cards["card-1"].checklists?.[0];
    expect(checklist).toBeDefined();
    return { board, checklistId: checklist!.id };
  }

  it("adds a checklist to a card", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      title: "  Steps  ",
    });
    expect(board.cards["card-1"].checklists).toHaveLength(1);
    expect(board.cards["card-1"].checklists?.[0].title).toBe("Steps");
    expect(board.cards["card-1"].checklists?.[0].items).toEqual([]);
  });

  it("does not mutate the source card", () => {
    const seed = freshBoard();
    const next = reduceBoard(seed, {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      title: "Steps",
    });
    expect(seed.cards["card-1"].checklists).toBeUndefined();
    expect(next).not.toBe(seed);
  });

  it("rejects an empty checklist title", () => {
    const next = reduceBoard(freshBoard(), {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      title: "   ",
    });
    expect(next.cards["card-1"].checklists).toBeUndefined();
  });

  it("ignores checklists for unknown cards", () => {
    const board = freshBoard();
    const next = reduceBoard(board, {
      type: "ADD_CHECKLIST",
      cardId: "no-such-card",
      title: "Steps",
    });
    expect(next).toBe(board);
  });

  it("renames a checklist", () => {
    const { board, checklistId } = withChecklist();
    const next = reduceBoard(board, {
      type: "RENAME_CHECKLIST",
      cardId: "card-1",
      checklistId,
      title: "Launch steps",
    });
    expect(next.cards["card-1"].checklists?.[0].title).toBe("Launch steps");
  });

  it("keeps the old title when the rename is empty", () => {
    const { board, checklistId } = withChecklist();
    const next = reduceBoard(board, {
      type: "RENAME_CHECKLIST",
      cardId: "card-1",
      checklistId,
      title: "   ",
    });
    expect(next.cards["card-1"].checklists?.[0].title).toBe("Steps");
  });

  it("deletes a checklist", () => {
    const { board, checklistId } = withChecklist();
    const next = reduceBoard(board, {
      type: "DELETE_CHECKLIST",
      cardId: "card-1",
      checklistId,
    });
    // The field is dropped entirely once the last checklist is gone.
    expect(next.cards["card-1"].checklists).toBeUndefined();
  });

  it("adds items and toggles them done", () => {
    const { board, checklistId } = withChecklist();
    const added = reduceBoard(board, {
      type: "ADD_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId,
      text: "Write docs",
    });
    const itemId = added.cards["card-1"].checklists?.[0].items[0].id ?? "";
    expect(added.cards["card-1"].checklists?.[0].items).toEqual([
      { id: itemId, text: "Write docs", done: false },
    ]);

    const toggled = reduceBoard(added, {
      type: "SET_CHECKLIST_ITEM_DONE",
      cardId: "card-1",
      checklistId,
      itemId,
      done: true,
    });
    expect(toggled.cards["card-1"].checklists?.[0].items[0].done).toBe(true);

    const untoggled = reduceBoard(toggled, {
      type: "SET_CHECKLIST_ITEM_DONE",
      cardId: "card-1",
      checklistId,
      itemId,
      done: false,
    });
    expect(untoggled.cards["card-1"].checklists?.[0].items[0].done).toBe(false);
  });

  it("rejects an empty item text and unknown checklists", () => {
    const { board, checklistId } = withChecklist();
    const empty = reduceBoard(board, {
      type: "ADD_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId,
      text: "  ",
    });
    expect(empty.cards["card-1"].checklists?.[0].items).toEqual([]);

    const unknown = reduceBoard(board, {
      type: "ADD_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId: "no-such-checklist",
      text: "Write docs",
    });
    expect(unknown.cards["card-1"].checklists?.[0].items).toEqual([]);
  });

  it("renames and deletes items", () => {
    const { board, checklistId } = withChecklist();
    const added = reduceBoard(board, {
      type: "ADD_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId,
      text: "Write docs",
    });
    const itemId = added.cards["card-1"].checklists?.[0].items[0].id ?? "";

    const renamed = reduceBoard(added, {
      type: "RENAME_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId,
      itemId,
      text: "Review docs",
    });
    expect(renamed.cards["card-1"].checklists?.[0].items[0].text).toBe(
      "Review docs",
    );

    // Empty rename keeps the old text.
    const empty = reduceBoard(renamed, {
      type: "RENAME_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId,
      itemId,
      text: "",
    });
    expect(empty.cards["card-1"].checklists?.[0].items[0].text).toBe(
      "Review docs",
    );

    const deleted = reduceBoard(renamed, {
      type: "DELETE_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId,
      itemId,
    });
    expect(deleted.cards["card-1"].checklists?.[0].items).toEqual([]);
  });

  it("checking an unknown item is a no-op", () => {
    const { board, checklistId } = withChecklist();
    const next = reduceBoard(board, {
      type: "SET_CHECKLIST_ITEM_DONE",
      cardId: "card-1",
      checklistId,
      itemId: "no-such-item",
      done: true,
    });
    expect(next.cards["card-1"]).toBe(board.cards["card-1"]);
  });
});

describe("boardReducer — due dates", () => {
  it("sets a due date and bumps the card's updatedAt", () => {
    const seed = freshBoard();
    const due = seed.cards["card-1"].createdAt + 86_400_000;
    const next = reduceBoard(seed, {
      type: "SET_CARD_DUE_DATE",
      cardId: "card-1",
      dueDate: due,
    });
    expect(next.cards["card-1"].dueDate).toBe(due);
    expect(next.cards["card-1"].updatedAt).toBeGreaterThanOrEqual(
      seed.cards["card-1"].updatedAt,
    );
  });

  it("clears the due date by dropping the field entirely", () => {
    const seed = freshBoard();
    const withDue = reduceBoard(seed, {
      type: "SET_CARD_DUE_DATE",
      cardId: "card-1",
      dueDate: 1234567890,
    });
    const cleared = reduceBoard(withDue, {
      type: "SET_CARD_DUE_DATE",
      cardId: "card-1",
      dueDate: undefined,
    });
    expect(cleared.cards["card-1"].dueDate).toBeUndefined();
    expect("dueDate" in cleared.cards["card-1"]).toBe(false);
  });

  it("setting the same due date is a no-op", () => {
    const seed = freshBoard();
    const due = 1234567890;
    const withDue = reduceBoard(seed, {
      type: "SET_CARD_DUE_DATE",
      cardId: "card-1",
      dueDate: due,
    });
    const again = reduceBoard(withDue, {
      type: "SET_CARD_DUE_DATE",
      cardId: "card-1",
      dueDate: due,
    });
    expect(again.cards["card-1"]).toBe(withDue.cards["card-1"]);
  });

  it("ignores unknown cards and non-finite timestamps", () => {
    const board = freshBoard();
    const unknown = reduceBoard(board, {
      type: "SET_CARD_DUE_DATE",
      cardId: "no-such-card",
      dueDate: 1234567890,
    });
    expect(unknown).toBe(board);

    const garbage = reduceBoard(board, {
      type: "SET_CARD_DUE_DATE",
      cardId: "card-1",
      dueDate: Number.NaN,
    });
    expect(garbage.cards["card-1"].dueDate).toBeUndefined();
    expect("dueDate" in garbage.cards["card-1"]).toBe(false);
  });
});

describe("boardReducer — covers", () => {
  it("sets a color cover and bumps the card's updatedAt", () => {
    const seed = freshBoard();
    const next = reduceBoard(seed, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: { type: "color", value: "teal" },
    });
    expect(next.cards["card-1"].cover).toEqual({
      type: "color",
      value: "teal",
    });
    expect(next.cards["card-1"].updatedAt).toBeGreaterThanOrEqual(
      seed.cards["card-1"].updatedAt,
    );
  });

  it("replaces a color with a gradient", () => {
    const seed = freshBoard();
    const colored = reduceBoard(seed, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: { type: "color", value: "red" },
    });
    const gradiented = reduceBoard(colored, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: { type: "gradient", value: "sunset" },
    });
    expect(gradiented.cards["card-1"].cover).toEqual({
      type: "gradient",
      value: "sunset",
    });
  });

  it("clears the cover by dropping the field entirely", () => {
    const seed = freshBoard();
    const withCover = reduceBoard(seed, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: { type: "gradient", value: "ocean" },
    });
    const cleared = reduceBoard(withCover, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: undefined,
    });
    expect(cleared.cards["card-1"].cover).toBeUndefined();
    expect("cover" in cleared.cards["card-1"]).toBe(false);
  });

  it("setting the same cover is a no-op", () => {
    const seed = freshBoard();
    const withCover = reduceBoard(seed, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: { type: "color", value: "blue" },
    });
    const again = reduceBoard(withCover, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: { type: "color", value: "blue" },
    });
    expect(again.cards["card-1"]).toBe(withCover.cards["card-1"]);
  });

  it("records cover events in the activity feed", () => {
    const set = reduceBoard(freshBoard(), {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: { type: "gradient", value: "sunset" },
    });
    expect(set.cards["card-1"].activity!.at(-1)!.type).toBe("cover-set");

    const cleared = reduceBoard(set, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      cover: undefined,
    });
    expect(cleared.cards["card-1"].activity!.at(-1)!.type).toBe(
      "cover-removed",
    );
  });

  it("ignores unknown cards and malformed covers", () => {
    const board = freshBoard();
    const unknown = reduceBoard(board, {
      type: "SET_CARD_COVER",
      cardId: "no-such-card",
      cover: { type: "color", value: "red" },
    });
    expect(unknown).toBe(board);

    const badType = reduceBoard(board, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      // @ts-expect-error — malformed payload from a hand-edited import.
      cover: { type: "image", value: "x" },
    });
    expect("cover" in badType.cards["card-1"]).toBe(false);

    const badValue = reduceBoard(board, {
      type: "SET_CARD_COVER",
      cardId: "card-1",
      // @ts-expect-error — malformed payload from a hand-edited import.
      cover: { type: "color", value: "chartreuse" },
    });
    expect("cover" in badValue.cards["card-1"]).toBe(false);
  });
});

describe("boardReducer — DUPLICATE_CARD", () => {
  it("duplicates a card right below the original with a copy title", () => {
    const seed = freshBoard();
    const next = reduceBoard(seed, {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
      title: "Copy of card 1",
    });
    const column = next.columns.find((c) => c.id === "col-backlog")!;
    expect(column.cardIds).toHaveLength(4);
    expect(column.cardIds[1]).not.toBe("card-1");
    const copy = next.cards[column.cardIds[1]];
    expect(copy.title).toBe("Copy of card 1");
    // Content is copied, ids/timestamps are fresh.
    expect(copy.labelIds).toEqual(["label-design"]);
    expect(copy.id).not.toBe("card-1");
    expect(copy.createdAt).toBeGreaterThanOrEqual(
      seed.cards["card-1"].createdAt,
    );
    expect(copy.updatedAt).toBe(copy.createdAt);
    // The original is untouched.
    expect(next.cards["card-1"]).toEqual(seed.cards["card-1"]);
  });

  it("drops the source key from the optimistic copy until the ack", () => {
    const seed = freshBoard();
    seed.cards["card-1"].issueKey = "JC-001";
    const next = reduceBoard(seed, {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
      title: "Copy",
    });
    const copyId = next.columns[0].cardIds[1];
    expect(next.cards[copyId].issueKey).toBeUndefined();
    expect(next.cards["card-1"].issueKey).toBe("JC-001");
  });

  it("falls back to the source title for a blank copy title", () => {
    const seed = freshBoard();
    const sourceTitle = seed.cards["card-1"].title;
    const next = reduceBoard(seed, {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
      title: "   ",
    });
    const column = next.columns.find((c) => c.id === "col-backlog")!;
    expect(next.cards[column.cardIds[1]].title).toBe(sourceTitle);
  });

  it("labels a copy of a legacy blank-title card", () => {
    const seed = freshBoard();
    seed.cards["card-1"] = { ...seed.cards["card-1"], title: "" };
    const next = reduceBoard(seed, {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
    });
    const column = next.columns.find((c) => c.id === "col-backlog")!;
    expect(next.cards[column.cardIds[1]].title).toBe(UNTITLED_CARD_TITLE);
  });

  it("copies description, checklists, due date and cover", () => {
    const now = Date.now();
    const seed = freshBoard();
    seed.cards["card-1"] = {
      ...seed.cards["card-1"],
      description: "Some notes",
      checklists: [
        {
          id: "cl-1",
          title: "Steps",
          items: [{ id: "cli-1", text: "First", done: false }],
        },
      ],
      dueDate: now + 86_400_000,
      cover: { type: "color", value: "blue" },
    };
    const next = reduceBoard(seed, {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
    });
    const column = next.columns.find((c) => c.cardIds.length === 4)!;
    const copy = next.cards[column.cardIds[1]];
    const sourceChecklists = seed.cards["card-1"].checklists!;
    expect(copy.description).toBe("Some notes");
    expect(copy.dueDate).toBe(seed.cards["card-1"].dueDate);
    expect(copy.cover).toEqual({ type: "color", value: "blue" });
    // Content is cloned, but checklist/item ids are fresh: reusing the
    // source ids would let the global-id upsert re-parent the original.
    expect(copy.checklists).toHaveLength(1);
    expect(copy.checklists?.[0].title).toBe("Steps");
    expect(copy.checklists?.[0].id).not.toBe(sourceChecklists[0].id);
    expect(copy.checklists?.[0].items).toHaveLength(1);
    expect(copy.checklists?.[0].items[0]).toMatchObject({
      text: "First",
      done: false,
    });
    expect(copy.checklists?.[0].items[0].id).not.toBe(
      sourceChecklists[0].items[0].id,
    );
    // Nested structures must not alias the source card.
    expect(copy.checklists).not.toBe(sourceChecklists);
    expect(copy.checklists?.[0]).not.toBe(sourceChecklists[0]);
    expect(copy.checklists?.[0].items).not.toBe(sourceChecklists[0].items);
    // The original is untouched.
    expect(seed.cards["card-1"].checklists).toBe(sourceChecklists);
  });

  it("derives duplicate checklist ids from the new card id", () => {
    const seed = freshBoard();
    seed.cards["card-1"] = {
      ...seed.cards["card-1"],
      checklists: [
        {
          id: "cl-1",
          title: "One",
          items: [{ id: "cli-1", text: "First", done: false }],
        },
      ],
    };
    const next = reduceBoard(seed, {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
      newCardId: "copy-card",
    });
    const copy = next.cards["copy-card"];
    expect(copy.checklists?.[0].id).toBe(duplicateChecklistId("copy-card", 0));
    expect(copy.checklists?.[0].items[0].id).toBe(
      duplicateChecklistItemId("copy-card", 0, 0),
    );
    // A second duplicate gets a different, still-deterministic id.
    const second = reduceBoard(next, {
      type: "DUPLICATE_CARD",
      cardId: "copy-card",
      newCardId: "second-copy",
    });
    expect(second.cards["second-copy"].checklists?.[0].id).toBe(
      duplicateChecklistId("second-copy", 0),
    );
    expect(second.cards["second-copy"].checklists?.[0].id).not.toBe(
      copy.checklists?.[0].id,
    );
  });

  it("hashes the whole card id and never emits a colon", () => {
    const sharedPrefix = "x".repeat(120);
    const firstLong = `${sharedPrefix}-a`;
    const secondLong = `${sharedPrefix}-b`;
    expect(duplicateChecklistId(firstLong, 0)).not.toBe(
      duplicateChecklistId(secondLong, 0),
    );

    const colonCard = "copy:with:colons";
    const checklistId = duplicateChecklistId(colonCard, 0);
    const itemId = duplicateChecklistItemId(colonCard, 1, 2);
    expect(checklistId).not.toContain(":");
    expect(itemId).not.toContain(":");
    // Touch labels are `kind:id`; the id half must survive a first-colon split.
    expect(`checklist:${checklistId}`.split(":")[1]).toBe(checklistId);
    expect(checklistId.length).toBeLessThanOrEqual(128);
    expect(itemId.length).toBeLessThanOrEqual(128);
  });

  it("keeps the source title when no copy title is provided", () => {
    const next = reduceBoard(freshBoard(), {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
    });
    const column = next.columns.find((c) => c.id === "col-backlog")!;
    expect(next.cards[column.cardIds[1]].title).toBe(
      "Design the new onboarding flow",
    );
  });

  it("ignores unknown card ids", () => {
    const board = freshBoard();
    expect(reduceBoard(board, { type: "DUPLICATE_CARD", cardId: "nope" })).toBe(
      board,
    );
  });
});

describe("boardReducer — DUPLICATE_COLUMN", () => {
  it("duplicates a column with all cards placed to its right", () => {
    const seed = freshBoard();
    const next = reduceBoard(seed, {
      type: "DUPLICATE_COLUMN",
      columnId: "col-backlog",
      title: "Copy of Backlog",
    });
    expect(next.columns).toHaveLength(4);
    expect(next.columns[1].title).toBe("Copy of Backlog");
    expect(next.columns[1].id).not.toBe("col-backlog");
    // Every card is copied with a fresh id, same title and labels.
    const source = seed.columns[0];
    const copy = next.columns[1];
    expect(copy.cardIds).toHaveLength(source.cardIds.length);
    copy.cardIds.forEach((id, index) => {
      const sourceCard = seed.cards[source.cardIds[index]];
      const copied = next.cards[id];
      expect(copied.title).toBe(sourceCard.title);
      expect(copied.labelIds).toEqual(sourceCard.labelIds);
      expect(id).not.toBe(sourceCard.id);
    });
    // Original cards stay referenced by the original column only.
    expect(next.columns[0].cardIds).toEqual(["card-1", "card-2", "card-6"]);
  });

  it("drops source keys from every optimistic column copy", () => {
    const seed = freshBoard();
    seed.cards["card-1"].issueKey = "JC-001";
    seed.cards["card-2"].issueKey = "JC-002";
    const next = reduceBoard(seed, {
      type: "DUPLICATE_COLUMN",
      columnId: "col-backlog",
      title: "Copy",
    });
    for (const id of next.columns[1].cardIds) {
      expect(next.cards[id].issueKey).toBeUndefined();
    }
    expect(next.cards["card-1"].issueKey).toBe("JC-001");
  });

  it("falls back to the source column title for a blank copy title", () => {
    const seed = freshBoard();
    const sourceTitle = seed.columns[0].title;
    const next = reduceBoard(seed, {
      type: "DUPLICATE_COLUMN",
      columnId: "col-backlog",
      title: "   ",
    });
    expect(next.columns[1].title).toBe(sourceTitle);
  });

  it("labels a copied legacy blank column and its blank cards", () => {
    const seed = freshBoard();
    seed.columns[0] = { ...seed.columns[0], title: "" };
    seed.cards["card-1"] = { ...seed.cards["card-1"], title: "" };
    const next = reduceBoard(seed, {
      type: "DUPLICATE_COLUMN",
      columnId: "col-backlog",
    });
    expect(next.columns[1].title).toBe(UNTITLED_CARD_TITLE);
    expect(next.cards[next.columns[1].cardIds[0]].title).toBe(
      UNTITLED_CARD_TITLE,
    );
  });

  it("gives copied checklists fresh ids and starts cards unlinked", () => {
    const seed = freshBoard();
    seed.cards["card-1"] = {
      ...seed.cards["card-1"],
      checklists: [
        {
          id: "cl-1",
          title: "Steps",
          items: [{ id: "cli-1", text: "First", done: false }],
        },
      ],
      links: [
        {
          id: "link-1",
          targetCardId: "card-2",
          type: "relates_to",
        },
      ],
    };
    const next = reduceBoard(seed, {
      type: "DUPLICATE_COLUMN",
      columnId: "col-backlog",
      title: "Copy of Backlog",
    });
    const copy = next.columns[1];
    const copiedCard = next.cards[copy.cardIds[0]];
    expect(copiedCard.checklists?.[0].id).not.toBe("cl-1");
    expect(copiedCard.checklists?.[0].id).toBe(
      duplicateChecklistId(copy.cardIds[0]!, 0),
    );
    expect(copiedCard.checklists?.[0].items[0].id).not.toBe("cli-1");
    expect(copiedCard.links).toBeUndefined();
    expect(seed.cards["card-1"].checklists?.[0].id).toBe("cl-1");
  });

  it("ignores unknown column ids", () => {
    const board = freshBoard();
    expect(
      reduceBoard(board, { type: "DUPLICATE_COLUMN", columnId: "nope" }),
    ).toBe(board);
  });
});

describe("boardReducer — multi-board routing", () => {
  function secondBoard(): Board {
    return {
      ...freshBoard(),
      id: "board-2",
      title: "Second",
      columns: [],
      cards: {},
    };
  }

  it("routes a board-scoped action to the board with the matching boardId", () => {
    const first = freshBoard();
    const second = secondBoard();
    const next = reduceState([first, second], {
      type: "ADD_COLUMN",
      title: "Only on second",
      boardId: "board-2",
    });
    // First board untouched, second got the column.
    expect(next[0]).toBe(first);
    expect(next[1].columns.map((c) => c.title)).toEqual(["Only on second"]);
  });

  it("applies actions without boardId to the first board", () => {
    const first = freshBoard();
    const second = secondBoard();
    const next = reduceState([first, second], {
      type: "ADD_COLUMN",
      title: "On first",
    });
    expect(next[1]).toBe(second);
    expect(next[0].columns).toHaveLength(freshBoard().columns.length + 1);
  });

  it("ignores board-scoped actions with an unknown boardId", () => {
    const state = reduceState([freshBoard()], {
      type: "ADD_COLUMN",
      title: "Nowhere",
      boardId: "ghost",
    });
    expect(state).toHaveLength(1);
    expect(state[0].columns).toHaveLength(freshBoard().columns.length);
  });

  it("ADD_BOARD appends a board with a fresh id", () => {
    const board = secondBoard();
    const next = reduceState([freshBoard()], {
      type: "ADD_BOARD",
      board,
    });
    expect(next).toHaveLength(2);
    expect(next[1].id).toBe("board-2");
    expect(next[1].columns).toEqual([]);
  });

  it("ADD_BOARD ignores a duplicate board id", () => {
    const seed = freshBoard();
    const next = reduceState([seed], {
      type: "ADD_BOARD",
      board: { ...seed },
    });
    expect(next).toHaveLength(1);
  });

  it("REMOVE_BOARD removes the targeted board and keeps the rest", () => {
    const next = reduceState([freshBoard(), secondBoard()], {
      type: "REMOVE_BOARD",
      boardId: "board-2",
    });
    expect(next).toHaveLength(1);
    expect(next[0].id).not.toBe("board-2");
  });

  it("REMOVE_BOARD refuses to remove the last remaining board", () => {
    const seed = freshBoard();
    const next = reduceState([seed], {
      type: "REMOVE_BOARD",
      boardId: seed.id,
    });
    expect(next).toEqual([seed]);
  });

  it("ARCHIVE_BOARD sets archivedAt and keeps all board data", () => {
    const seed = freshBoard();
    const next = reduceState([seed], {
      type: "ARCHIVE_BOARD",
      boardId: seed.id,
    });
    expect(next[0].archivedAt).toBeGreaterThan(0);
    // Nothing was destroyed — the board content is untouched.
    expect(next[0].columns).toEqual(seed.columns);
    expect(next[0].cards).toEqual(seed.cards);
    expect(next[0].labels).toEqual(seed.labels);
  });

  it("ARCHIVE_BOARD is idempotent (does not move the timestamp)", () => {
    const seed = { ...freshBoard(), archivedAt: 42 };
    const next = reduceState([seed], {
      type: "ARCHIVE_BOARD",
      boardId: seed.id,
    });
    expect(next[0].archivedAt).toBe(42);
  });

  it("UNARCHIVE_BOARD clears archivedAt", () => {
    const seed = { ...freshBoard(), archivedAt: 42 };
    const next = reduceState([seed], {
      type: "UNARCHIVE_BOARD",
      boardId: seed.id,
    });
    expect(next[0].archivedAt).toBeUndefined();
    expect("archivedAt" in next[0]).toBe(false);
  });

  it("UNARCHIVE_BOARD on a non-archived board is a no-op", () => {
    const seed = freshBoard();
    const next = reduceState([seed], {
      type: "UNARCHIVE_BOARD",
      boardId: seed.id,
    });
    expect(next[0]).toEqual(seed);
  });

  it("RESTORE_BOARD restores the snapshot into the targeted board slot", () => {
    const first = freshBoard();
    const second = secondBoard();
    const snapshot = { ...second, title: "Restored" };
    const next = reduceState([first, second], {
      type: "RESTORE_BOARD",
      boardId: "board-2",
      board: snapshot,
    });
    expect(next[0]).toBe(first);
    expect(next[1].title).toBe("Restored");
  });
});

describe("boardReducer — SORT_COLUMN", () => {
  const { now } = { now: 1_700_000_000_000 };
  function card(
    id: string,
    title: string,
    createdAt: number,
    dueDate?: number,
    priority?: Card["priority"],
  ) {
    return {
      id,
      title,
      labelIds: [] as string[],
      createdAt,
      updatedAt: createdAt,
      ...(dueDate !== undefined ? { dueDate } : {}),
      ...(priority !== undefined ? { priority } : {}),
    };
  }
  /** Board with one column holding cards c1..c3 in that (manual) order. */
  function seededBoard(): Board {
    return {
      ...freshBoard(),
      columns: [
        { id: "col-x", title: "X", cardIds: ["c1", "c2", "c3"], createdAt: 1 },
      ],
      cards: {
        c1: card("c1", "Banana", now + 300, now + 900),
        c2: card("c2", "apple", now + 100, now + 500),
        c3: card("c3", "Cherry", now + 200),
      },
      labels: [],
    };
  }

  it("sorts by title case-insensitively", () => {
    const next = reduceBoard(seededBoard(), {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "title",
    });
    expect(next.columns[0].cardIds).toEqual(["c2", "c1", "c3"]);
  });

  it("sorts by creation date ascending", () => {
    const next = reduceBoard(seededBoard(), {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "createdAt",
    });
    expect(next.columns[0].cardIds).toEqual(["c2", "c3", "c1"]);
  });

  it("sorts by due date and floats undated cards to the bottom", () => {
    const next = reduceBoard(seededBoard(), {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "dueDate",
    });
    // c2 (earliest) → c1 (later) → c3 (no date, last).
    expect(next.columns[0].cardIds).toEqual(["c2", "c1", "c3"]);
  });

  /** One column with the given priorities, in manual order p0..pN. */
  function priorityBoard(
    priorities: Array<Card["priority"] | undefined>,
  ): Board {
    const ids = priorities.map((_, index) => `p${index}`);
    const cards = Object.fromEntries(
      priorities.map((priority, index) => [
        ids[index],
        {
          id: ids[index],
          title: `Card ${index}`,
          labelIds: [] as string[],
          createdAt: now + index,
          updatedAt: now + index,
          ...(priority !== undefined ? { priority } : {}),
        },
      ]),
    );
    return {
      ...freshBoard(),
      columns: [{ id: "col-x", title: "X", cardIds: ids, createdAt: 1 }],
      cards,
      labels: [],
    };
  }

  it("sorts by the shared priority ladder from blocker to lowest", () => {
    const board = priorityBoard([
      "lowest",
      "high",
      "blocker",
      "medium",
      "highest",
      "low",
    ]);
    const next = reduceBoard(board, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "priority",
    });
    expect(next.columns[0].cardIds).toEqual([
      "p2", // blocker
      "p4", // highest
      "p1", // high
      "p3", // medium
      "p5", // low
      "p0", // lowest
    ]);
  });

  it("treats an unset priority as medium and keeps equal groups stable", () => {
    const board = priorityBoard([
      undefined, // p0
      "low", // p1
      "high", // p2
      undefined, // p3
      "blocker", // p4
      "high", // p5
      undefined, // p6
    ]);
    const next = reduceBoard(board, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "priority",
    });
    // Blocker first; the two highs keep p2 → p5; the three unset cards rank
    // as medium and keep p0 → p3 → p6; low last.
    expect(next.columns[0].cardIds).toEqual([
      "p4",
      "p2",
      "p5",
      "p0",
      "p3",
      "p6",
      "p1",
    ]);
  });

  it("is a no-op for an empty or already priority-sorted column", () => {
    const empty = priorityBoard([]);
    expect(
      reduceBoard(empty, {
        type: "SORT_COLUMN",
        columnId: "col-x",
        sortBy: "priority",
      }),
    ).toBe(empty);

    const sorted = priorityBoard(["blocker", "medium", "lowest"]);
    const once = reduceBoard(sorted, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "priority",
    });
    const twice = reduceBoard(once, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "priority",
    });
    expect(twice).toBe(once);
  });

  it("sorts the whole column behind a filtered view", () => {
    // A filter renders only a subset, but the command has no subset input:
    // the stored order of every card in the column is rewritten.
    const board = priorityBoard(["low", "blocker", "medium", "highest"]);
    const next = reduceBoard(board, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "priority",
    });
    expect(next.columns[0].cardIds).toEqual(["p1", "p3", "p2", "p0"]);
  });

  it("undoes a priority sort back to the exact previous order", () => {
    const board = priorityBoard(["medium", "lowest", "blocker", "high"]);
    const action: BoardAction = {
      type: "SORT_COLUMN",
      boardId: board.id,
      columnId: "col-x",
      sortBy: "priority",
      at: now,
    };
    const sorted = boardReducer([board], action)[0];
    expect(sorted.columns[0].cardIds).toEqual(["p2", "p3", "p0", "p1"]);
    const inverse = invert(board, action);
    expect(inverse).not.toBeNull();
    const restored = boardReducer([sorted], inverse!)[0];
    expect(restored.columns[0].cardIds).toEqual(board.columns[0].cardIds);
  });

  it("does not reorder a column when a card's priority changes", () => {
    const board = priorityBoard(["lowest", "blocker", "high"]);
    const next = reduceBoard(board, {
      type: "SET_CARD_PRIORITY",
      cardId: "p0",
      priority: "highest",
    });
    expect(next.columns[0].cardIds).toEqual(board.columns[0].cardIds);
    expect(next.cards.p0.priority).toBe("highest");
  });

  it("lets a manual move override the priority order afterwards", () => {
    const board = priorityBoard(["lowest", "blocker", "high"]);
    const sorted = reduceBoard(board, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "priority",
    });
    expect(sorted.columns[0].cardIds).toEqual(["p1", "p2", "p0"]);
    const moved = reduceBoard(sorted, {
      type: "MOVE_CARD",
      cardId: "p0",
      fromColumnId: "col-x",
      fromIndex: 2,
      toColumnId: "col-x",
      toIndex: 0,
    });
    expect(moved.columns[0].cardIds).toEqual(["p0", "p1", "p2"]);
  });

  it("keeps cards when the column already matches the order", () => {
    const seed = seededBoard();
    const once = reduceBoard(seed, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "title",
    });
    const twice = reduceBoard(once, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "title",
    });
    expect(twice).toBe(once);
  });

  it("is undone by RESTORE_BOARD (part of per-board history)", () => {
    const seed = seededBoard();
    const sorted = reduceBoard(seed, {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "title",
    });
    expect(sorted.columns[0].cardIds).not.toEqual(seed.columns[0].cardIds);
    // The history snapshot mechanism stores the pre-sort board — restoring
    // it brings the manual order back.
    const restored = reduceState([sorted], {
      type: "RESTORE_BOARD",
      board: seed,
    })[0];
    expect(restored.columns[0].cardIds).toEqual(["c1", "c2", "c3"]);
  });

  it("does not touch other columns", () => {
    const seed = {
      ...seededBoard(),
      columns: [
        { id: "col-x", title: "X", cardIds: ["c1", "c2", "c3"], createdAt: 1 },
        { id: "col-y", title: "Y", cardIds: [], createdAt: 2 },
      ],
    };
    const next = reduceState([seed], {
      type: "SORT_COLUMN",
      columnId: "col-x",
      sortBy: "title",
    })[0];
    expect(next.columns[1]).toEqual(seed.columns[1]);
  });
});

describe("boardReducer — card activity (TASK-12)", () => {
  it("adds a 'created' event when a card is added", () => {
    const board = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      columnId: "col-backlog",
      title: "New card",
    });
    const card = Object.values(board.cards).find(
      (c) => c.title === "New card",
    )!;
    expect(card.activity).toHaveLength(1);
    expect(card.activity![0].type).toBe("created");
    expect(card.activity![0].actorId).toBeNull();
  });

  it("stamps the action's actor on created and appended events (TASK-36)", () => {
    const added = reduceBoard(freshBoard(), {
      type: "ADD_CARD",
      columnId: "col-backlog",
      title: "Attributed",
      actorId: "u-boris",
    });
    const created = Object.values(added.cards).find(
      (card) => card.title === "Attributed",
    )!;
    expect(created.activity![0].actorId).toBe("u-boris");

    const renamed = reduceBoard(freshBoard(), {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: "Renamed",
      actorId: "u-boris",
    });
    expect(renamed.cards["card-1"].activity!.at(-1)!.actorId).toBe("u-boris");
  });

  it("appends 'renamed' / 'description-changed' events on update", () => {
    const board = reduceBoard(freshBoard(), {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: "Renamed",
      description: "New text",
    });
    const types = board.cards["card-1"].activity!.map((e) => e.type);
    expect(types).toEqual(["renamed", "description-changed"]);
  });

  it("does not append an event when nothing changed", () => {
    const seed = freshBoard();
    const same = reduceBoard(seed, {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: seed.cards["card-1"].title,
    });
    expect(same.cards["card-1"].activity).toBeUndefined();
  });

  it("coalesces rapid same-type edits into one event", () => {
    let state = reduceState([freshBoard()], {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: "First",
    });
    state = reduceState(state, {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: "Second",
    });
    const activity = state[0].cards["card-1"].activity!;
    expect(activity).toHaveLength(1);
    expect(activity[0].type).toBe("renamed");
  });

  it("records label changes with a name snapshot", () => {
    // card-1 already wears "label-design" — attach one it doesn't have.
    const labelId = "label-dev";
    const added = reduceBoard(freshBoard(), {
      type: "SET_CARD_LABEL",
      cardId: "card-1",
      labelId,
      on: true,
    });
    const addEvent = added.cards["card-1"].activity!.at(-1)!;
    expect(addEvent.type).toBe("label-added");
    expect(addEvent.detail).toBe("Development");
    const removed = reduceBoard(added, {
      type: "SET_CARD_LABEL",
      cardId: "card-1",
      labelId,
      on: false,
    });
    expect(removed.cards["card-1"].activity!.at(-1)!.type).toBe(
      "label-removed",
    );
  });

  it("records due date set/remove", () => {
    const set = reduceBoard(freshBoard(), {
      type: "SET_CARD_DUE_DATE",
      cardId: "card-1",
      dueDate: 1700000000000,
    });
    expect(set.cards["card-1"].activity!.at(-1)!.type).toBe("due-date-set");
    const removed = reduceBoard(set, {
      type: "SET_CARD_DUE_DATE",
      cardId: "card-1",
    });
    expect(removed.cards["card-1"].activity!.at(-1)!.type).toBe(
      "due-date-removed",
    );
  });

  it("records checklist and checklist item events with text snapshots", () => {
    const added = reduceBoard(freshBoard(), {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      newChecklistId: "cl-1",
      title: "Release",
    });
    const checklistEvent = added.cards["card-1"].activity!.at(-1)!;
    expect(checklistEvent.type).toBe("checklist-added");
    expect(checklistEvent.detail).toBe("Release");

    const renamed = reduceBoard(added, {
      type: "RENAME_CHECKLIST",
      cardId: "card-1",
      checklistId: "cl-1",
      title: "Ship it",
    });
    const renameEvent = renamed.cards["card-1"].activity!.at(-1)!;
    expect(renameEvent.type).toBe("checklist-renamed");
    expect(renameEvent.detail).toBe("Ship it");

    const withItem = reduceBoard(renamed, {
      type: "ADD_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId: "cl-1",
      newItemId: "it-1",
      text: "Tag the build",
    });
    const itemEvent = withItem.cards["card-1"].activity!.at(-1)!;
    expect(itemEvent.type).toBe("checklist-item-added");
    expect(itemEvent.detail).toBe("Tag the build");

    const renamedItem = reduceBoard(withItem, {
      type: "RENAME_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId: "cl-1",
      itemId: "it-1",
      text: "Cut the release",
    });
    const itemRenameEvent = renamedItem.cards["card-1"].activity!.at(-1)!;
    expect(itemRenameEvent.type).toBe("checklist-item-renamed");
    expect(itemRenameEvent.detail).toBe("Cut the release");

    const checked = reduceBoard(renamedItem, {
      type: "SET_CHECKLIST_ITEM_DONE",
      cardId: "card-1",
      checklistId: "cl-1",
      itemId: "it-1",
      done: true,
    });
    const checkedEvent = checked.cards["card-1"].activity!.at(-1)!;
    expect(checkedEvent.type).toBe("checklist-item-checked");
    expect(checkedEvent.detail).toBe("Cut the release");

    const unchecked = reduceBoard(checked, {
      type: "SET_CHECKLIST_ITEM_DONE",
      cardId: "card-1",
      checklistId: "cl-1",
      itemId: "it-1",
      done: false,
    });
    expect(unchecked.cards["card-1"].activity!.at(-1)!.type).toBe(
      "checklist-item-unchecked",
    );

    const withoutItem = reduceBoard(unchecked, {
      type: "DELETE_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId: "cl-1",
      itemId: "it-1",
    });
    const removedItem = withoutItem.cards["card-1"].activity!.at(-1)!;
    expect(removedItem.type).toBe("checklist-item-removed");
    expect(removedItem.detail).toBe("Cut the release");

    const withoutChecklist = reduceBoard(withoutItem, {
      type: "DELETE_CHECKLIST",
      cardId: "card-1",
      checklistId: "cl-1",
    });
    const removedChecklist = withoutChecklist.cards["card-1"].activity!.at(-1)!;
    expect(removedChecklist.type).toBe("checklist-removed");
    expect(removedChecklist.detail).toBe("Ship it");
  });

  it("records cross-column moves with the target column title, not reorders", () => {
    const moved = reduceBoard(freshBoard(), {
      type: "MOVE_CARD",
      cardId: "card-1",
      fromColumnId: "col-backlog",
      toColumnId: "col-progress",
      toIndex: 0,
    });
    const moveEvent = moved.cards["card-1"].activity!.at(-1)!;
    expect(moveEvent.type).toBe("moved");
    expect(moveEvent.detail).toBe("In Progress");
    const reordered = reduceBoard(freshBoard(), {
      type: "MOVE_CARD",
      cardId: "card-1",
      fromColumnId: "col-backlog",
      toColumnId: "col-backlog",
      toIndex: 1,
    });
    expect(reordered.cards["card-1"].activity).toBeUndefined();
  });

  it("duplicates start a fresh history", () => {
    const seed = freshBoard();
    const board = reduceBoard(seed, {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
    });
    // The copy is the one card id the seed didn't have.
    const copyId = Object.keys(board.cards).find((id) => !(id in seed.cards))!;
    expect(board.cards[copyId].activity).toHaveLength(1);
    expect(board.cards[copyId].activity![0].type).toBe("created");
  });

  it("caps the feed at MAX_CARD_ACTIVITY events", async () => {
    const { MAX_CARD_ACTIVITY } = await import("../types/kanban");
    let state = [freshBoard()];
    // Due-date flips are never coalesced — one distinct event per pass.
    for (let i = 0; i < MAX_CARD_ACTIVITY + 5; i++) {
      state = reduceState(state, {
        type: "SET_CARD_DUE_DATE",
        cardId: "card-1",
        dueDate: 1700000000000 + i,
      });
    }
    const activity = state[0].cards["card-1"].activity!;
    expect(activity).toHaveLength(MAX_CARD_ACTIVITY);
    expect(activity.at(-1)!.type).toBe("due-date-set");
  });
});

describe("boardReducer — input limits (TASK-20)", () => {
  const long = (n: number) => "x".repeat(n);

  it("clamps card titles to LIMITS.cardTitle", async () => {
    const { LIMITS } = await import("../types/kanban");
    const board = reduceBoard(freshBoard(), {
      type: "UPDATE_CARD",
      cardId: "card-1",
      title: long(LIMITS.cardTitle + 50),
    });
    expect(board.cards["card-1"].title).toHaveLength(LIMITS.cardTitle);
  });

  it("clamps card descriptions to LIMITS.description", async () => {
    const { LIMITS } = await import("../types/kanban");
    const board = reduceBoard(freshBoard(), {
      type: "UPDATE_CARD",
      cardId: "card-1",
      description: long(LIMITS.description + 500),
    });
    expect(board.cards["card-1"].description).toHaveLength(LIMITS.description);
  });

  it("clamps and trims column titles; whitespace-only is a no-op", async () => {
    const { LIMITS } = await import("../types/kanban");
    const board = reduceBoard(freshBoard(), {
      type: "RENAME_COLUMN",
      columnId: "col-backlog",
      title: `  ${long(LIMITS.columnTitle + 10)}  `,
    });
    expect(board.columns[0].title).toHaveLength(LIMITS.columnTitle);
    const unchanged = reduceBoard(freshBoard(), {
      type: "RENAME_COLUMN",
      columnId: "col-backlog",
      title: "   ",
    });
    expect(unchanged.columns[0].title).toBe("Backlog");
  });

  it("clamps label names on create and rename", async () => {
    const { LIMITS } = await import("../types/kanban");
    const label = {
      id: "l-new",
      name: long(LIMITS.labelName + 20),
      color: "red" as const,
    };
    const board = reduceBoard(freshBoard(), { type: "ADD_LABEL", label });
    expect(board.labels.find((l) => l.id === "l-new")!.name).toHaveLength(
      LIMITS.labelName,
    );
  });

  it("clamps checklist item text", async () => {
    const { LIMITS } = await import("../types/kanban");
    const seeded = reduceBoard(freshBoard(), {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      title: "Steps",
    });
    const checklistId = seeded.cards["card-1"].checklists![0].id;
    const board = reduceBoard(seeded, {
      type: "ADD_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId,
      text: long(LIMITS.checklistItem + 30),
    });
    const checklist = board.cards["card-1"].checklists![0];
    expect(checklist.items.at(-1)!.text).toHaveLength(LIMITS.checklistItem);
  });
});

describe("boardReducer — collection limits (TASK-20)", () => {
  let LIMITS: (typeof import("../types/kanban"))["LIMITS"];
  beforeAll(async () => {
    ({ LIMITS } = await import("../types/kanban"));
  });

  it("refuses new checklists beyond LIMITS.checklistsPerCard", () => {
    let state = [freshBoard()];
    for (let i = 0; i < LIMITS.checklistsPerCard + 3; i++) {
      state = reduceState(state, {
        type: "ADD_CHECKLIST",
        cardId: "card-1",
        title: `Checklist ${i}`,
      });
    }
    expect(state[0].cards["card-1"].checklists).toHaveLength(
      LIMITS.checklistsPerCard,
    );
  });

  it("refuses new checklist items beyond LIMITS.itemsPerChecklist", () => {
    let state = reduceState([freshBoard()], {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      title: "Steps",
    });
    const checklistId = state[0].cards["card-1"].checklists![0].id;
    for (let i = 0; i < LIMITS.itemsPerChecklist + 3; i++) {
      state = reduceState(state, {
        type: "ADD_CHECKLIST_ITEM",
        cardId: "card-1",
        checklistId,
        text: `Item ${i}`,
      });
    }
    expect(state[0].cards["card-1"].checklists![0].items).toHaveLength(
      LIMITS.itemsPerChecklist,
    );
  });

  it("refuses adding labels to a card beyond LIMITS.labelsPerCard", () => {
    // 25 board labels, then try to wear them all — the reducer stops at 20.
    let state = [freshBoard()];
    for (let i = 0; i < 25; i++) {
      state = reduceState(state, {
        type: "ADD_LABEL",
        label: { id: `extra-${i}`, name: `Extra ${i}`, color: "red" },
      });
    }
    for (const label of state[0].labels) {
      state = reduceState(state, {
        type: "SET_CARD_LABEL",
        cardId: "card-1",
        labelId: label.id,
        on: true,
      });
    }
    const board = state[0];
    const card = board.cards["card-1"];
    const updatedAt = card.updatedAt;
    expect(card.labelIds).toHaveLength(LIMITS.labelsPerCard);

    const extra = board.labels.find(
      (label) => !card.labelIds.includes(label.id),
    )!;
    const refused = reduceBoard(board, {
      type: "SET_CARD_LABEL",
      cardId: card.id,
      labelId: extra.id,
      on: true,
      at: updatedAt + 1,
    });
    expect(refused.cards[card.id].updatedAt).toBe(updatedAt);
    expect(refused).toBe(board);
  });

  it("refuses new labels on a board beyond LIMITS.labelsPerBoard", async () => {
    let state = [freshBoard()];
    const base = state[0].labels.length;
    for (let i = 0; i < 5; i++) {
      state = reduceState(state, {
        type: "ADD_LABEL",
        label: { id: `extra-${i}`, name: `Extra ${i}`, color: "red" },
      });
    }
    expect(state[0].labels.length).toBe(
      Math.min(
        base + 5,
        (await import("../types/kanban")).LIMITS.labelsPerBoard,
      ),
    );
  });

  it("refuses new boards beyond LIMITS.boardsCount", async () => {
    const { LIMITS: L } = await import("../types/kanban");
    let state = [freshBoard()];
    while (state.length < L.boardsCount) {
      state = reduceState(state, {
        type: "ADD_BOARD",
        board: {
          id: `b-${state.length}`,
          title: `Board ${state.length}`,
          columns: [],
          cards: {},
          labels: [],
          createdAt: 1,
          updatedAt: 1,
        },
      });
    }
    const next = reduceState(state, {
      type: "ADD_BOARD",
      board: {
        id: "overflow",
        title: "Overflow",
        columns: [],
        cards: {},
        labels: [],
        createdAt: 1,
        updatedAt: 1,
      },
    });
    expect(next).toHaveLength(L.boardsCount);

    // TASK-166: a board the server already accepted is never clipped by the
    // local quota again.
    const remote = reduceState(state, {
      type: "ADD_BOARD",
      remote: true,
      board: {
        id: "server-board",
        title: "Server board",
        columns: [],
        cards: {},
        labels: [],
        createdAt: 1,
        updatedAt: 1,
      },
    });
    expect(remote).toHaveLength(L.boardsCount + 1);
  });
});

describe("boardReducer — SET_COLUMN_WIP_LIMIT (TASK-13)", () => {
  it("sets a limit and keeps the omit-when-unset invariant on clear", () => {
    const set = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-backlog",
      wipLimit: 2,
    });
    expect(set.columns[0].wipLimit).toBe(2);

    const cleared = reduceBoard(set, {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-backlog",
    });
    expect(cleared.columns[0].wipLimit).toBeUndefined();
    expect("wipLimit" in cleared.columns[0]).toBe(false);
  });

  it("clamps out-of-range values into 1…LIMITS.wipLimitMax", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-backlog",
      wipLimit: 10000,
    });
    expect(board.columns[0].wipLimit).toBe(LIMITS.wipLimitMax);

    const board2 = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-backlog",
      wipLimit: -5,
    });
    expect(board2.columns[0].wipLimit).toBe(1);
  });

  it("is a no-op when the value or the column is unknown", () => {
    const seed = freshBoard();
    const board = reduceBoard(seed, {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "nope",
      wipLimit: 3,
    });
    expect(board).toBe(seed);
  });

  it("blocks ADD_CARD at the limit but allows it again after clearing", () => {
    let board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-done",
      wipLimit: 1,
    });
    const blocked = reduceBoard(board, {
      type: "ADD_CARD",
      columnId: "col-done",
      title: "One card too many",
    });
    expect(blocked.columns.find((c) => c.id === "col-done")?.cardIds).toEqual([
      "card-3",
    ]);

    board = reduceBoard(board, {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-done",
    });
    const allowed = reduceBoard(board, {
      type: "ADD_CARD",
      columnId: "col-done",
      title: "Fits now",
    });
    expect(
      allowed.columns.find((c) => c.id === "col-done")?.cardIds,
    ).toHaveLength(2);
  });

  it("blocks DUPLICATE_CARD at the limit", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-done",
      wipLimit: 1,
    });
    const next = reduceBoard(board, {
      type: "DUPLICATE_CARD",
      cardId: "card-3",
    });
    expect(next.columns.find((c) => c.id === "col-done")?.cardIds).toHaveLength(
      1,
    );
  });

  it("blocks cross-column MOVE_CARD into a full column, allows within-column moves", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-done",
      wipLimit: 1,
    });
    const blocked = reduceBoard(board, {
      type: "MOVE_CARD",
      cardId: "card-1",
      fromColumnId: "col-backlog",
      toColumnId: "col-done",
      toIndex: 1,
    });
    expect(blocked.columns.find((c) => c.id === "col-done")?.cardIds).toEqual([
      "card-3",
    ]);
    expect(
      blocked.columns.find((c) => c.id === "col-backlog")?.cardIds,
    ).toContain("card-1");

    const reordered = reduceBoard(board, {
      type: "MOVE_CARD",
      cardId: "card-1",
      fromColumnId: "col-backlog",
      toColumnId: "col-backlog",
      toIndex: 0,
    });
    expect(
      reordered.columns.find((c) => c.id === "col-backlog")?.cardIds[0],
    ).toBe("card-1");
  });

  it("keeps the limit on DUPLICATE_COLUMN", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-done",
      wipLimit: 1,
    });
    const next = reduceBoard(board, {
      type: "DUPLICATE_COLUMN",
      columnId: "col-done",
      title: "Done copy",
    });
    const copy = next.columns.find((c) => c.title === "Done copy");
    expect(copy?.wipLimit).toBe(1);
    expect(copy?.cardIds).toHaveLength(1);
  });
});

describe("boardReducer — SET_COLUMN_ACCENT (TASK-164)", () => {
  it("sets a color and a gradient, and clones on duplicate", () => {
    const colored = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_ACCENT",
      columnId: "col-backlog",
      accent: { type: "color", value: "brand" },
    });
    expect(colored.columns[0].accent).toEqual({
      type: "color",
      value: "brand",
    });

    const gradient = reduceBoard(colored, {
      type: "SET_COLUMN_ACCENT",
      columnId: "col-backlog",
      accent: { type: "gradient", value: "ocean" },
    });
    expect(gradient.columns[0].accent).toEqual({
      type: "gradient",
      value: "ocean",
    });

    const copy = reduceBoard(gradient, {
      type: "DUPLICATE_COLUMN",
      columnId: "col-backlog",
      title: "Accent copy",
    }).columns.find((column) => column.title === "Accent copy");
    expect(copy?.accent).toEqual({ type: "gradient", value: "ocean" });
    expect(copy?.accent).not.toBe(gradient.columns[0].accent);
  });

  it("clears the field entirely (omit-when-unset) and no-ops on repeats", () => {
    const colored = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_ACCENT",
      columnId: "col-backlog",
      accent: { type: "color", value: "red" },
    });
    const repeat = reduceBoard(colored, {
      type: "SET_COLUMN_ACCENT",
      columnId: "col-backlog",
      accent: { type: "color", value: "red" },
    });
    expect(repeat).toBe(colored);

    const cleared = reduceBoard(colored, {
      type: "SET_COLUMN_ACCENT",
      columnId: "col-backlog",
    });
    expect(cleared.columns[0].accent).toBeUndefined();
    expect("accent" in cleared.columns[0]).toBe(false);
  });

  it("treats an unknown palette value as a clear; missing columns are no-ops", () => {
    const seed = freshBoard();
    expect(
      reduceBoard(seed, {
        type: "SET_COLUMN_ACCENT",
        columnId: "nope",
        accent: { type: "color", value: "brand" },
      }),
    ).toBe(seed);

    const poisoned = reduceBoard(seed, {
      type: "SET_COLUMN_ACCENT",
      columnId: "col-backlog",
      accent: { type: "color", value: "chartreuse" } as never,
    });
    expect(poisoned).toBe(seed);
  });

  it("does not touch cards, WIP or the column order", () => {
    const seed = freshBoard();
    const board = reduceBoard(seed, {
      type: "SET_COLUMN_ACCENT",
      columnId: "col-backlog",
      accent: { type: "gradient", value: "sunset" },
    });
    expect(board.columns.map((column) => column.id)).toEqual(
      seed.columns.map((column) => column.id),
    );
    expect(board.columns[0].cardIds).toEqual(seed.columns[0].cardIds);
    expect(board.columns[0].wipLimit).toBe(seed.columns[0].wipLimit);
    expect(board.cards).toBe(seed.cards);
  });
});

describe("boardReducer — SET_BOARD_COLUMN_STYLE (TASK-164)", () => {
  it("stores the requested shape and drops the field on clear", () => {
    const rail = reduceBoard(freshBoard(), {
      type: "SET_BOARD_COLUMN_STYLE",
      columnStyle: "rail",
    });
    expect(rail.columnStyle).toBe("rail");

    // Explicit `signature` survives as a value (an import may carry it),
    // so undo can restore the exact stored shape.
    const signature = reduceBoard(rail, {
      type: "SET_BOARD_COLUMN_STYLE",
      columnStyle: "signature",
    });
    expect(signature.columnStyle).toBe("signature");

    const cleared = reduceBoard(rail, { type: "SET_BOARD_COLUMN_STYLE" });
    expect(cleared.columnStyle).toBeUndefined();
    expect("columnStyle" in cleared).toBe(false);
  });

  it("no-ops for the same shape and rejects unknown shapes", () => {
    const rail = reduceBoard(freshBoard(), {
      type: "SET_BOARD_COLUMN_STYLE",
      columnStyle: "rail",
    });
    expect(
      reduceBoard(rail, {
        type: "SET_BOARD_COLUMN_STYLE",
        columnStyle: "rail",
      }),
    ).toBe(rail);

    const seed = freshBoard();
    expect(reduceBoard(seed, { type: "SET_BOARD_COLUMN_STYLE" })).toBe(seed);
    expect(
      reduceBoard(seed, {
        type: "SET_BOARD_COLUMN_STYLE",
        columnStyle: "neon" as never,
      }),
    ).toBe(seed);
  });
});

/**
 * TASK-21.7b/c — the commands undo is built on: an absolute card order and
 * the restore family. The invariant that they actually invert their
 * counterparts lives in `invert.test.ts`; what matters here is that they
 * respect positions and the same guards as any other command.
 */
describe("boardReducer — explicit card order (TASK-21.7b)", () => {
  it("rewrites a column's order", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_CARD_ORDER",
      columnId: "col-backlog",
      cardIds: ["card-6", "card-1", "card-2"],
    });
    expect(board.columns[0].cardIds).toEqual(["card-6", "card-1", "card-2"]);
  });

  it("ignores an order that is not a permutation of the column", () => {
    const board = freshBoard();
    for (const cardIds of [
      ["card-1", "card-2"], // one short
      ["card-1", "card-2", "card-6", "card-3"], // a foreign card
      ["card-1", "card-1", "card-2"], // a duplicate
    ]) {
      expect(
        reduceBoard(board, {
          type: "SET_COLUMN_CARD_ORDER",
          columnId: "col-backlog",
          cardIds,
        }),
      ).toBe(board);
    }
  });

  it("TASK-97: an inverse applies even when the column changed since", () => {
    const seed = freshBoard();
    // The undone command remembered ["card-6", "card-1", "card-2"]; since
    // then a card joined the column, so the strict permutation no longer
    // holds. The inverse must still apply: the remembered order for the
    // cards that remain, the newcomer appended.
    const board = reduceBoard(seed, {
      type: "ADD_CARD",
      newCardId: "card-x",
      columnId: "col-backlog",
      title: "Newcomer",
    });
    const next = reduceBoard(board, {
      type: "SET_COLUMN_CARD_ORDER",
      columnId: "col-backlog",
      cardIds: ["card-6", "card-1", "card-2"],
      inverse: true,
    });
    expect(next.columns[0].cardIds).toEqual([
      "card-6",
      "card-1",
      "card-2",
      "card-x",
    ]);
  });

  it("TASK-97: an inverse never drops or duplicates a card", () => {
    const seed = freshBoard();
    const next = reduceBoard(seed, {
      type: "SET_COLUMN_CARD_ORDER",
      columnId: "col-backlog",
      cardIds: ["card-1", "card-1", "card-foreign"],
      inverse: true,
    });
    // The duplicate and the unknown id are ignored; the column is untouched.
    expect(next.columns[0].cardIds).toEqual(seed.columns[0].cardIds);
  });
});

describe("boardReducer — restore commands (TASK-21.7c)", () => {
  it("returns a deleted card to its exact position", () => {
    const seed = freshBoard();
    const card = seed.cards["card-1"];
    const deleted = reduceBoard(seed, {
      type: "DELETE_CARD",
      cardId: "card-1",
    });
    expect(deleted.cards["card-1"]).toBeUndefined();

    const restored = reduceBoard(deleted, {
      type: "RESTORE_CARD",
      card,
      columnId: "col-backlog",
      index: 0,
    });
    expect(restored.columns[0].cardIds).toEqual(seed.columns[0].cardIds);
    expect(restored.cards["card-1"]).toEqual(card);
  });

  it("returns an archived card that belonged to no column", () => {
    const seed = reduceBoard(freshBoard(), {
      type: "ARCHIVE_CARD",
      cardId: "card-1",
    });
    const card = seed.cards["card-1"];
    const deleted = reduceBoard(seed, {
      type: "DELETE_CARD",
      cardId: "card-1",
    });
    const restored = reduceBoard(deleted, { type: "RESTORE_CARD", card });
    expect(restored.cards["card-1"]).toEqual(card);
    expect(restored.columns.flatMap((c) => c.cardIds)).not.toContain("card-1");
  });

  it("returns a deleted column with its cards, at its old index", () => {
    const seed = freshBoard();
    const column = seed.columns[0];
    const cards = column.cardIds.map((id) => seed.cards[id]);
    const deleted = reduceBoard(seed, {
      type: "DELETE_COLUMN",
      columnId: column.id,
    });

    const restored = reduceBoard(deleted, {
      type: "RESTORE_COLUMN",
      column,
      index: 0,
      cards,
    });
    expect(restored.columns.map((c) => c.id)).toEqual(
      seed.columns.map((c) => c.id),
    );
    expect(restored.columns[0]).toEqual(column);
    for (const card of cards) expect(restored.cards[card.id]).toEqual(card);
  });

  it("returns a deleted label at its index and where it was worn", () => {
    const seed = freshBoard();
    const label = seed.labels[0]; // label-design, worn by card-1
    const deleted = reduceBoard(seed, {
      type: "DELETE_LABEL",
      labelId: label.id,
    });
    expect(deleted.cards["card-1"].labelIds).not.toContain(label.id);

    const restored = reduceBoard(deleted, {
      type: "RESTORE_LABEL",
      label,
      index: 0,
      assignments: [{ cardId: "card-1", index: 0 }],
    });
    expect(restored.labels[0]).toEqual(label);
    expect(restored.cards["card-1"].labelIds).toEqual(
      seed.cards["card-1"].labelIds,
    );
  });

  it("returns a deleted checklist and item to their positions", () => {
    let board = reduceBoard(freshBoard(), {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      newChecklistId: "cl-1",
      title: "Steps",
    });
    board = reduceBoard(board, {
      type: "ADD_CHECKLIST",
      cardId: "card-1",
      newChecklistId: "cl-2",
      title: "Later",
    });
    for (const [id, text] of [
      ["it-1", "First"],
      ["it-2", "Second"],
    ]) {
      board = reduceBoard(board, {
        type: "ADD_CHECKLIST_ITEM",
        cardId: "card-1",
        checklistId: "cl-1",
        newItemId: id,
        text,
      });
    }
    const checklists = board.cards["card-1"].checklists!;
    const first = checklists[0];

    const withoutItem = reduceBoard(board, {
      type: "DELETE_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId: "cl-1",
      itemId: "it-1",
    });
    const itemBack = reduceBoard(withoutItem, {
      type: "RESTORE_CHECKLIST_ITEM",
      cardId: "card-1",
      checklistId: "cl-1",
      item: first.items[0],
      index: 0,
    });
    expect(itemBack.cards["card-1"].checklists?.[0].items).toEqual(first.items);

    const withoutList = reduceBoard(board, {
      type: "DELETE_CHECKLIST",
      cardId: "card-1",
      checklistId: "cl-1",
    });
    const listBack = reduceBoard(withoutList, {
      type: "RESTORE_CHECKLIST",
      cardId: "card-1",
      checklist: first,
      index: 0,
    });
    expect(listBack.cards["card-1"].checklists).toEqual(checklists);
  });

  it("restores placement without overwriting newer archived content", () => {
    const seed = freshBoard();
    const { id: columnId, cardIds } = seed.columns[0];
    const archived = reduceBoard(seed, {
      type: "ARCHIVE_COLUMN_CARDS",
      columnId,
      at: 400,
    });
    const edited = reduceBoard(archived, {
      type: "UPDATE_CARD",
      cardId: cardIds[0],
      title: "New title",
      description: "New body",
      at: 500,
    });
    const restored = reduceBoard(edited, {
      type: "RESTORE_COLUMN_CARDS",
      columnId,
      cardIds,
      cards: cardIds.map((id) => seed.cards[id]),
    });
    expect(restored.cards[cardIds[0]]).toMatchObject({
      title: "New title",
      description: "New body",
      updatedAt: 500,
    });
    expect(restored.cards[cardIds[0]].archivedAt).toBeUndefined();
    expect(restored.columns[0].cardIds).toEqual(cardIds);
  });

  it("returns a bulk-archived column, keeping cards added since", () => {
    const seed = freshBoard();
    const column = seed.columns[0];
    const cards = column.cardIds.map((id) => seed.cards[id]);
    let board = reduceBoard(seed, {
      type: "ARCHIVE_COLUMN_CARDS",
      columnId: column.id,
    });
    board = reduceBoard(board, {
      type: "ADD_CARD",
      newCardId: "card-later",
      columnId: column.id,
      title: "Added after the archive",
    });

    const restored = reduceBoard(board, {
      type: "RESTORE_COLUMN_CARDS",
      columnId: column.id,
      cardIds: column.cardIds,
      cards,
    });
    // The archived cards come back in their old order; the newcomer keeps
    // its place at the end instead of being thrown away.
    expect(restored.columns[0].cardIds).toEqual([
      ...column.cardIds,
      "card-later",
    ]);
    for (const card of cards) expect(restored.cards[card.id]).toEqual(card);
  });

  it("refuses a card restore into a column at its WIP limit", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-done", // holds card-3
      wipLimit: 1,
    });
    const stranger: Card = {
      id: "card-stranger",
      title: "Stranger",
      labelIds: [],
      createdAt: 1,
      updatedAt: 1,
    };
    expect(
      reduceBoard(board, {
        type: "RESTORE_CARD",
        card: stranger,
        columnId: "col-done",
        index: 0,
      }),
    ).toBe(board);

    // As an undo it goes through — a refused undo loses data for good,
    // a column briefly over its limit does not.
    const undone = reduceBoard(board, {
      type: "RESTORE_CARD",
      card: stranger,
      columnId: "col-done",
      index: 0,
      inverse: true,
    });
    expect(undone.columns[2].cardIds).toEqual(["card-stranger", "card-3"]);
  });

  it("refuses a card restore past LIMITS.cardsPerColumn", () => {
    const cardIds = Array.from(
      { length: LIMITS.cardsPerColumn },
      (_, i) => `p-${i}`,
    );
    const board: Board = {
      id: "b-packed",
      title: "Packed",
      columns: [{ id: "col-packed", title: "Packed", cardIds, createdAt: 1 }],
      cards: Object.fromEntries(
        cardIds.map((id) => [
          id,
          { id, title: id, labelIds: [], createdAt: 1, updatedAt: 1 },
        ]),
      ),
      labels: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const card: Card = {
      id: "one-too-many",
      title: "One too many",
      labelIds: [],
      createdAt: 1,
      updatedAt: 1,
    };
    expect(
      reduceBoard(board, {
        type: "RESTORE_CARD",
        card,
        columnId: "col-packed",
        index: 0,
      }),
    ).toBe(board);

    // S-5: the absolute cap holds for an undo too — `inverse` comes from
    // the client, so it cannot be what keeps a column bounded.
    expect(
      reduceBoard(board, {
        type: "RESTORE_CARD",
        card,
        columnId: "col-packed",
        index: 0,
        inverse: true,
      }),
    ).toBe(board);
  });

  it("lets an undo restore a card past the WIP limit", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_COLUMN_WIP_LIMIT",
      columnId: "col-done",
      wipLimit: 1,
    });
    const card: Card = {
      id: "back-again",
      title: "Back again",
      labelIds: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const restore = {
      type: "RESTORE_CARD",
      card,
      columnId: "col-done",
    } as const;
    expect(reduceBoard(board, restore)).toBe(board);
    const undone = reduceBoard(board, { ...restore, inverse: true });
    expect(undone.columns[2].cardIds).toContain("back-again");
  });

  it("refuses a column restore past LIMITS.columnsPerBoard", () => {
    let state = [freshBoard()];
    while (state[0].columns.length < LIMITS.columnsPerBoard) {
      const before = state[0].columns.length;
      state = reduceState(state, {
        type: "ADD_COLUMN",
        title: `Extra ${before}`,
      });
      expect(state[0].columns.length).toBe(before + 1);
    }
    const board = state[0];
    const column = { id: "col-back", title: "Back", cardIds: [], createdAt: 1 };
    expect(
      reduceBoard(board, {
        type: "RESTORE_COLUMN",
        column,
        index: 0,
        cards: [],
      }),
    ).toBe(board);

    // S-5: the board-size cap holds for an undo too.
    expect(
      reduceBoard(board, {
        type: "RESTORE_COLUMN",
        column,
        index: 0,
        cards: [],
        inverse: true,
      }),
    ).toBe(board);
  });
});

describe("boardReducer — the activity feed is optional (TASK-21.7a)", () => {
  it("writes no feed at all when withActivity is false", () => {
    const seed = freshBoard();
    const state = boardReducer(
      [seed],
      stamp({
        type: "ADD_CARD",
        newCardId: "card-quiet",
        columnId: "col-done",
        title: "No feed",
      }),
      { withActivity: false },
    );
    // The backend derives card events from the command log (§7.4.1), so
    // the very same reducer must not produce an `activity` array there.
    expect(state[0].cards["card-quiet"]).not.toHaveProperty("activity");

    const renamed = boardReducer(
      state,
      stamp({ type: "UPDATE_CARD", cardId: "card-quiet", title: "Still none" }),
      { withActivity: false },
    );
    expect(renamed[0].cards["card-quiet"].activity).toBeUndefined();
    // With the default options the same command does record the event.
    const loud = reduceState(state, {
      type: "UPDATE_CARD",
      cardId: "card-quiet",
      title: "Recorded",
    });
    expect(loud[0].cards["card-quiet"].activity?.at(-1)?.type).toBe("renamed");
  });
});

describe("boardReducer — card links (TASK-46)", () => {
  type AddLinkAction = Extract<BoardAction, { type: "ADD_CARD_LINK" }>;
  const addLink = (overrides: Partial<AddLinkAction> = {}): TestAction => ({
    type: "ADD_CARD_LINK",
    cardId: "card-1",
    linkId: "link-1",
    targetCardId: "card-2",
    linkType: "blocks",
    ...overrides,
  });

  it("adds a link on the source card and logs the target's title", () => {
    const board = reduceBoard(freshBoard(), addLink());
    const links = board.cards["card-1"].links;
    expect(links).toEqual([
      { id: "link-1", type: "blocks", targetCardId: "card-2" },
    ]);
    // The target card itself stays untouched — the row lives on the source.
    expect(board.cards["card-2"].links).toBeUndefined();
    expect(board.cards["card-1"].activity?.at(-1)?.type).toBe("link-added");
    expect(board.cards["card-1"].activity?.at(-1)?.detail).toBe(
      "Set up CI/CD pipeline",
    );
  });

  it("removes a link by id and drops the field with the last one", () => {
    let board = reduceBoard(freshBoard(), addLink());
    board = reduceBoard(board, {
      type: "REMOVE_CARD_LINK",
      cardId: "card-1",
      linkId: "link-1",
      targetCardId: "card-2",
      linkType: "blocks",
    });
    expect(board.cards["card-1"].links).toBeUndefined();
    expect(board.cards["card-1"].activity?.at(-1)?.type).toBe("link-removed");
  });

  it("refuses self-links, unknown cards and unknown types", () => {
    const base = freshBoard();
    expect(reduceBoard(base, addLink({ targetCardId: "card-1" }))).toBe(base);
    expect(reduceBoard(base, addLink({ targetCardId: "nope" }))).toBe(base);
    expect(reduceBoard(base, addLink({ cardId: "nope" }))).toBe(base);
    expect(reduceBoard(base, addLink({ linkType: "hates" as never }))).toBe(
      base,
    );
  });

  it("allows one link per unordered pair, in either direction", () => {
    let board = reduceBoard(freshBoard(), addLink());
    // Same pair, same direction.
    expect(
      reduceBoard(board, addLink({ linkId: "link-2", linkType: "relates_to" })),
    ).toBe(board);
    // Same pair, stored on the other end.
    expect(
      reduceBoard(
        board,
        addLink({
          cardId: "card-2",
          linkId: "link-2",
          targetCardId: "card-1",
          linkType: "relates_to",
        }),
      ),
    ).toBe(board);
    // A different pair is fine.
    board = reduceBoard(
      board,
      addLink({ cardId: "card-2", linkId: "link-2", targetCardId: "card-3" }),
    );
    expect(board.cards["card-2"].links).toHaveLength(1);
  });

  it("refuses a blocks cycle — two cards and a three-card chain", () => {
    let board = reduceBoard(freshBoard(), addLink());
    // card-1 blocks card-2; card-2 blocking card-1 closes a 2-cycle.
    expect(
      reduceBoard(
        board,
        addLink({
          cardId: "card-2",
          linkId: "link-2",
          targetCardId: "card-1",
          linkType: "blocks",
        }),
      ),
    ).toBe(board);
    // card-2 blocks card-3, then card-3 blocks card-1: 1→2→3→1.
    board = reduceBoard(
      board,
      addLink({ cardId: "card-2", linkId: "link-2", targetCardId: "card-3" }),
    );
    expect(
      reduceBoard(
        board,
        addLink({ cardId: "card-3", linkId: "link-3", targetCardId: "card-1" }),
      ),
    ).toBe(board);
    // A non-blocks type may close the same shape freely.
    const related = reduceBoard(
      board,
      addLink({
        cardId: "card-3",
        linkId: "link-3",
        targetCardId: "card-1",
        linkType: "relates_to",
      }),
    );
    expect(related.cards["card-3"].links).toHaveLength(1);
  });

  it("caps the rows a card can hold", () => {
    let board = freshBoard();
    for (let i = 0; i < LIMITS.linksPerCard; i += 1) {
      const targetId = `extra-${i}`;
      board = reduceBoard(
        board,
        stamp({
          type: "ADD_CARD",
          newCardId: targetId,
          columnId: "col-backlog",
          title: `Extra ${i}`,
        }) as TestAction,
      );
      board = reduceBoard(
        board,
        addLink({ linkId: `link-${i}`, targetCardId: targetId }),
      );
    }
    expect(board.cards["card-1"].links).toHaveLength(LIMITS.linksPerCard);
    // Over the cap the command is a no-op (a guard applies to new content).
    expect(
      reduceBoard(
        board,
        addLink({ linkId: "link-over", targetCardId: "card-6" }),
      ),
    ).toBe(board);
    // Removing one row makes room again.
    const slimmed = reduceBoard(board, {
      type: "REMOVE_CARD_LINK",
      cardId: "card-1",
      linkId: "link-0",
      targetCardId: "extra-0",
      linkType: "blocks",
    } as TestAction);
    expect(slimmed.cards["card-1"].links).toHaveLength(LIMITS.linksPerCard - 1);
  });

  it("keeps dangling rows when the target is deleted and revives them", () => {
    let board = reduceBoard(freshBoard(), addLink());
    board = reduceBoard(board, { type: "DELETE_CARD", cardId: "card-2" });
    // The source keeps its row (dangling); every consumer skips it.
    expect(board.cards["card-1"].links).toEqual([
      { id: "link-1", type: "blocks", targetCardId: "card-2" },
    ]);
    // Undoing the delete brings the target back — the link just works.
    const restored = boardReducer(
      [board],
      stamp({
        type: "RESTORE_CARD",
        card: {
          id: "card-2",
          title: "Set up CI/CD pipeline",
          labelIds: [],
          createdAt: 1,
          updatedAt: 2,
        },
        columnId: "col-backlog",
        index: 0,
      }),
    )[0];
    expect(restored.cards["card-2"]).toBeDefined();
    expect(restored.cards["card-1"].links).toEqual([
      { id: "link-1", type: "blocks", targetCardId: "card-2" },
    ]);
  });

  it("does not copy links onto a duplicate", () => {
    const board = reduceBoard(freshBoard(), addLink());
    const dup = reduceBoard(board, {
      type: "DUPLICATE_CARD",
      cardId: "card-1",
      newCardId: "card-copy",
    });
    expect(dup.cards["card-copy"].links).toBeUndefined();
    expect(dup.cards["card-1"].links).toHaveLength(1);
  });
});

/**
 * Review findings S-1/S-2/S-5 and the prototype-key lookups: the reducer
 * trusts the board, not the command, about what exists and where it sits —
 * the same command reaches every viewer over SSE, so a card it duplicates
 * or captures is duplicated or captured everywhere.
 */
describe("boardReducer — commands cannot corrupt the board (review S-*)", () => {
  /** Column ids per column, in order — the shape every corruption shows in. */
  function layout(board: Board): string[][] {
    return board.columns.map((column) => column.cardIds);
  }

  /** No card id appears in two places. */
  function expectEachCardPlacedOnce(board: Board): void {
    const ids = board.columns.flatMap((column) => column.cardIds);
    expect(new Set(ids).size).toBe(ids.length);
  }

  describe("MOVE_CARD (S-1)", () => {
    it("ignores a stale fromColumnId instead of copying the card", () => {
      const board = freshBoard();
      // card-1 lives in col-backlog, not in col-progress.
      const next = reduceBoard(board, {
        type: "MOVE_CARD",
        cardId: "card-1",
        fromColumnId: "col-progress",
        toColumnId: "col-done",
        toIndex: 0,
      });
      expect(next).toBe(board);
      expectEachCardPlacedOnce(next);
    });

    it("ignores the move of an archived card", () => {
      const archived = reduceBoard(freshBoard(), {
        type: "ARCHIVE_CARD",
        cardId: "card-1",
      });
      const next = reduceBoard(archived, {
        type: "MOVE_CARD",
        cardId: "card-1",
        fromColumnId: "col-backlog",
        toColumnId: "col-done",
        toIndex: 0,
      });
      expect(next).toBe(archived);
    });

    it("ignores a card that is not on the board", () => {
      const board = freshBoard();
      expect(
        reduceBoard(board, {
          type: "MOVE_CARD",
          cardId: "card-ghost",
          fromColumnId: "col-backlog",
          toColumnId: "col-done",
          toIndex: 0,
        }),
      ).toBe(board);
    });

    it("moves by the real position whatever fromIndex says", () => {
      const next = reduceBoard(freshBoard(), {
        type: "MOVE_CARD",
        cardId: "card-2",
        fromColumnId: "col-backlog",
        fromIndex: 42,
        toColumnId: "col-done",
        toIndex: 0,
      });
      expect(layout(next)).toEqual([
        ["card-1", "card-6"],
        ["card-4", "card-5"],
        ["card-2", "card-3"],
      ]);
    });

    it("refuses an inverse move into a column at the absolute cap", () => {
      const board = freshBoard();
      const full: Board = {
        ...board,
        columns: board.columns.map((column) =>
          column.id === "col-done"
            ? {
                ...column,
                cardIds: Array.from(
                  { length: LIMITS.cardsPerColumn },
                  (_, i) => `filler-${i}`,
                ),
              }
            : column,
        ),
      };
      expect(
        reduceBoard(full, {
          type: "MOVE_CARD",
          cardId: "card-1",
          fromColumnId: "col-backlog",
          toColumnId: "col-done",
          toIndex: 0,
          inverse: true,
        }),
      ).toBe(full);
    });
  });

  describe("DUPLICATE_COLUMN (S-2)", () => {
    const duplicate = (newCardIds: string[]) =>
      ({
        type: "DUPLICATE_COLUMN",
        columnId: "col-backlog",
        newColumnId: "col-copy",
        newCardIds,
      }) as const;

    it("refuses a copy id that already names a card", () => {
      const board = freshBoard();
      const next = reduceBoard(board, duplicate(["x-1", "x-2", "card-3"]));
      expect(next).toBe(board);
      expect(next.cards["card-3"].title).toBe(board.cards["card-3"].title);
    });

    it("refuses a copy id repeated inside the list", () => {
      const board = freshBoard();
      expect(reduceBoard(board, duplicate(["x-1", "x-1", "x-2"]))).toBe(board);
    });

    it("refuses a list that does not match the source column", () => {
      const board = freshBoard();
      expect(reduceBoard(board, duplicate(["x-1", "x-2"]))).toBe(board);
      expect(reduceBoard(board, duplicate(["x-1", "x-2", "x-3", "x-4"]))).toBe(
        board,
      );
    });

    it("refuses __proto__ as a copy id", () => {
      const board = freshBoard();
      expect(reduceBoard(board, duplicate(["x-1", "__proto__", "x-2"]))).toBe(
        board,
      );
    });

    it("copies with one fresh id per source card", () => {
      const next = reduceBoard(freshBoard(), duplicate(["x-1", "x-2", "x-3"]));
      expect(next.columns[1].cardIds).toEqual(["x-1", "x-2", "x-3"]);
      expectEachCardPlacedOnce(next);
    });
  });

  describe("DUPLICATE_CARD / ADD_CARD freshness", () => {
    it("refuses a copy over an existing card or under __proto__", () => {
      const board = freshBoard();
      for (const newCardId of ["card-3", "__proto__"]) {
        expect(
          reduceBoard(board, {
            type: "DUPLICATE_CARD",
            cardId: "card-1",
            newCardId,
          }),
          newCardId,
        ).toBe(board);
        expect(
          reduceBoard(board, {
            type: "ADD_CARD",
            columnId: "col-done",
            title: "x",
            newCardId,
          }),
          newCardId,
        ).toBe(board);
      }
    });
  });

  describe("RESTORE_* never overwrite or misplace a card (S-5)", () => {
    const snapshot = (id: string, extra: Partial<Card> = {}): Card => ({
      id,
      title: "HIJACK",
      labelIds: [],
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    });

    it("refuses a RESTORE_CARD whose id is still on the board, even as undo", () => {
      const board = freshBoard();
      for (const inverse of [false, true]) {
        expect(
          reduceBoard(board, {
            type: "RESTORE_CARD",
            card: snapshot("card-3"),
            columnId: "col-backlog",
            inverse,
          }),
        ).toBe(board);
      }
    });

    it("refuses a RESTORE_CARD whose id a column still lists", () => {
      const board = freshBoard();
      const dangling: Board = {
        ...board,
        columns: board.columns.map((column, index) =>
          index === 0
            ? { ...column, cardIds: [...column.cardIds, "lost"] }
            : column,
        ),
      };
      expect(
        reduceBoard(dangling, {
          type: "RESTORE_CARD",
          card: snapshot("lost"),
          columnId: "col-done",
        }),
      ).toBe(dangling);
    });

    it("restores a column-less card only when it is archived", () => {
      const board = freshBoard();
      expect(
        reduceBoard(board, { type: "RESTORE_CARD", card: snapshot("loose") }),
      ).toBe(board);
      const archived = reduceBoard(board, {
        type: "RESTORE_CARD",
        card: snapshot("loose", { archivedAt: 5 }),
      });
      expect(archived.cards["loose"].archivedAt).toBe(5);
      expect(layout(archived)).toEqual(layout(board));
      // …and an archived snapshot never lands in a column.
      expect(
        reduceBoard(board, {
          type: "RESTORE_CARD",
          card: snapshot("loose", { archivedAt: 5 }),
          columnId: "col-done",
        }),
      ).toBe(board);
    });

    it("refuses a RESTORE_COLUMN that lists a live card", () => {
      const board = freshBoard();
      for (const inverse of [false, true]) {
        const next = reduceBoard(board, {
          type: "RESTORE_COLUMN",
          column: {
            id: "col-x",
            title: "X",
            cardIds: ["card-3"],
            createdAt: 1,
          },
          index: 0,
          cards: [snapshot("card-3")],
          inverse,
        });
        expect(next).toBe(board);
      }
    });

    it("refuses a RESTORE_COLUMN carrying cards outside the column", () => {
      const board = freshBoard();
      expect(
        reduceBoard(board, {
          type: "RESTORE_COLUMN",
          column: { id: "col-x", title: "X", cardIds: [], createdAt: 1 },
          index: 0,
          cards: [snapshot("stray")],
        }),
      ).toBe(board);
    });

    it("refuses a RESTORE_COLUMN_CARDS that pulls in a card from another column", () => {
      const board = freshBoard();
      const next = reduceBoard(board, {
        type: "RESTORE_COLUMN_CARDS",
        columnId: "col-backlog",
        cardIds: ["card-3"],
        cards: [snapshot("card-3")],
        inverse: true,
      });
      expect(next).toBe(board);
      expect(next.cards["card-3"].title).not.toBe("HIJACK");
    });

    it("refuses a RESTORE_COLUMN_CARDS that conjures new cards", () => {
      const board = freshBoard();
      expect(
        reduceBoard(board, {
          type: "RESTORE_COLUMN_CARDS",
          columnId: "col-done",
          cardIds: ["fresh"],
          cards: [snapshot("fresh")],
          inverse: true,
        }),
      ).toBe(board);
    });

    it("never places a card from elsewhere through the order alone", () => {
      const archived = reduceBoard(freshBoard(), {
        type: "ARCHIVE_COLUMN_CARDS",
        columnId: "col-done",
      });
      // card-4 sits in col-progress and is not in the payload.
      const next = reduceBoard(archived, {
        type: "RESTORE_COLUMN_CARDS",
        columnId: "col-done",
        cardIds: ["card-4", "card-3"],
        cards: [{ ...archived.cards["card-3"], archivedAt: undefined }],
        inverse: true,
      });
      expect(next.columns[2].cardIds).toEqual(["card-3"]);
      expectEachCardPlacedOnce(next);
    });
  });

  describe("ids that name Object.prototype members", () => {
    it.each(["constructor", "hasOwnProperty", "toString", "__proto__"])(
      "treats %s as a missing card",
      (cardId) => {
        const board = freshBoard();
        for (const action of [
          { type: "UPDATE_CARD", cardId, title: "x" },
          { type: "ARCHIVE_CARD", cardId },
          { type: "DELETE_CARD", cardId },
          { type: "DUPLICATE_CARD", cardId, newCardId: "copy" },
          { type: "SET_CARD_DUE_DATE", cardId, dueDate: 1 },
          {
            type: "MOVE_CARD",
            cardId,
            fromColumnId: "col-backlog",
            toColumnId: "col-done",
            toIndex: 0,
          },
        ] as TestAction[]) {
          const next = reduceBoard(board, action);
          expect(next, action.type).toBe(board);
          expect(Object.keys(next.cards)).not.toContain(cardId);
        }
      },
    );

    it("still accepts a real card created under such an id", () => {
      const next = reduceBoard(freshBoard(), {
        type: "ADD_CARD",
        columnId: "col-done",
        title: "Named oddly",
        newCardId: "constructor",
      });
      expect(Object.hasOwn(next.cards, "constructor")).toBe(true);
      const renamed = reduceBoard(next, {
        type: "UPDATE_CARD",
        cardId: "constructor",
        title: "Renamed",
      });
      expect(renamed.cards["constructor"].title).toBe("Renamed");
    });
  });
});

describe("boardReducer — card claim (TASK-157)", () => {
  const AT = CLOCK + 10_000;

  it("claims a card with a lease and records the activity", () => {
    const board = reduceBoard(freshBoard(), {
      type: "CLAIM_CARD",
      cardId: "card-1",
      claimedBy: "agent-1",
      leaseUntil: AT + 900_000,
      at: AT,
    });
    const card = board.cards["card-1"];
    expect(card.claimedBy).toBe("agent-1");
    expect(card.leaseUntil).toBe(AT + 900_000);
    expect(card.activity?.at(-1)?.type).toBe("claimed");
  });

  it("releases a claim, dropping both fields", () => {
    const claimed = reduceBoard(freshBoard(), {
      type: "CLAIM_CARD",
      cardId: "card-1",
      claimedBy: "agent-1",
      leaseUntil: AT + 900_000,
      at: AT,
    });
    const released = reduceBoard(claimed, {
      type: "CLAIM_CARD",
      cardId: "card-1",
      claimedBy: null,
      leaseUntil: null,
      at: AT + 1000,
    });
    const card = released.cards["card-1"];
    expect(card.claimedBy).toBeUndefined();
    expect(card.leaseUntil).toBeUndefined();
    expect(card.activity?.at(-1)?.type).toBe("claim-released");
  });

  it("is a no-op when the claim does not change", () => {
    const board = freshBoard();
    const same = reduceState([board], {
      type: "CLAIM_CARD",
      cardId: "card-1",
      claimedBy: null,
      leaseUntil: null,
      at: AT,
    })[0];
    expect(same).toBe(board);
  });
});

describe("boardReducer — card task spec (TASK-157)", () => {
  const AT = CLOCK + 10_000;

  it("sets both fields and records the activity", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_CARD_TASK_SPEC",
      cardId: "card-1",
      acceptanceCriteria: ["Runs", "Passes CI"],
      definitionOfDone: ["Tests green"],
      at: AT,
    });
    const card = board.cards["card-1"];
    expect(card.acceptanceCriteria).toEqual(["Runs", "Passes CI"]);
    expect(card.definitionOfDone).toEqual(["Tests green"]);
    expect(card.activity?.at(-1)?.type).toBe("task-spec-changed");
  });

  it("trims, de-blanks, clamps and caps the items", () => {
    const long = "x".repeat(LIMITS.taskSpecItem + 50);
    const board = reduceBoard(freshBoard(), {
      type: "SET_CARD_TASK_SPEC",
      cardId: "card-1",
      acceptanceCriteria: [
        "  padded  ",
        "   ",
        long,
        ...Array.from({ length: LIMITS.taskSpecItems + 5 }, (_, i) => `i${i}`),
      ],
      at: AT,
    });
    const list = board.cards["card-1"].acceptanceCriteria ?? [];
    expect(list[0]).toBe("padded");
    expect(list).not.toContain("");
    expect(list[1]).toHaveLength(LIMITS.taskSpecItem);
    expect(list).toHaveLength(LIMITS.taskSpecItems);
  });

  it("clears a field with an empty list and leaves the other untouched", () => {
    const set = reduceBoard(freshBoard(), {
      type: "SET_CARD_TASK_SPEC",
      cardId: "card-1",
      acceptanceCriteria: ["a"],
      definitionOfDone: ["b"],
      at: AT,
    });
    const cleared = reduceBoard(set, {
      type: "SET_CARD_TASK_SPEC",
      cardId: "card-1",
      acceptanceCriteria: [],
      at: AT + 1000,
    });
    const card = cleared.cards["card-1"];
    expect(card.acceptanceCriteria).toBeUndefined();
    expect(card.definitionOfDone).toEqual(["b"]);
  });

  it("omits an absent field: only the passed one is written", () => {
    const board = reduceBoard(freshBoard(), {
      type: "SET_CARD_TASK_SPEC",
      cardId: "card-1",
      definitionOfDone: ["done"],
      at: AT,
    });
    expect(board.cards["card-1"].acceptanceCriteria).toBeUndefined();
    expect(board.cards["card-1"].definitionOfDone).toEqual(["done"]);
  });

  it("is a no-op when nothing changes", () => {
    const board = freshBoard();
    const same = reduceState([board], {
      type: "SET_CARD_TASK_SPEC",
      cardId: "card-1",
      acceptanceCriteria: [],
      definitionOfDone: [],
      at: AT,
    })[0];
    expect(same).toBe(board);
  });
});

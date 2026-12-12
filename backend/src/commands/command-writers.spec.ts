import type { Board, BoardAction } from "@janosik/shared";
import { applyCommandWrites, readLabelAssignments } from "./command-writers";

/**
 * TASK-156 (items 2/43 follow-ups): the soft-delete writers must only restamp
 * rows that are part of *this* deletion. A historically deleted row keeps its
 * own `deletedAt` — restamping it shifts its retention window and makes a
 * later admin restore resurrect it as part of this operation.
 */
describe("command writers — soft-delete hygiene (TASK-156)", () => {
  const card = {
    id: "card-1",
    title: "C",
    labelIds: [],
    createdAt: 1,
    updatedAt: 2_000,
  };

  const boardOf = (
    cards: Record<string, unknown>,
    labels: unknown[] = [],
  ): Board =>
    ({
      id: "board-1",
      title: "Board",
      columns: [],
      cards,
      labels,
      createdAt: 1,
      updatedAt: 1,
    }) as unknown as Board;

  const ctxOf = (action: BoardAction, after: Board) => ({
    boardId: "board-1",
    action,
    before: after,
    after,
    at: 1_000,
    actorId: "user-1",
  });

  it("aborts ADD_CARD if a requested label is missing at write time", async () => {
    const label = { id: "label-1", name: "Bug", color: "red" };
    const labelIds = [label.id];
    const after = boardOf({ [card.id]: { ...card, labelIds } }, [label]);
    after.columns = [
      { id: "todo", title: "Todo", createdAt: 1, cardIds: [card.id] },
    ];
    const tx = {
      attachment: { count: jest.fn().mockResolvedValue(0) },
      card: {
        findUnique: jest.fn().mockResolvedValue({ issueKey: "JC-001" }),
        upsert: jest.fn(),
      },
      cardLabel: { deleteMany: jest.fn() },
      label: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const action: BoardAction = {
      type: "ADD_CARD",
      columnId: "todo",
      title: card.title,
      newCardId: card.id,
      at: 1_000,
      labelIds,
    };
    await expect(
      applyCommandWrites(tx as never, ctxOf(action, after)),
    ).rejects.toMatchObject({
      status: 400,
      response: { field: "action.labelIds[0]" },
    });
  });

  describe("DELETE_CHECKLIST", () => {
    it("loads and stamps only the checklist's live items", async () => {
      const action = {
        type: "DELETE_CHECKLIST",
        cardId: "card-1",
        checklistId: "cl-1",
        at: 1_000,
      } as unknown as BoardAction;
      // The mock answers what the *filtered* query returns: the live item
      // only — the previously deleted `item-gone` is invisible to it.
      const tx = {
        checklistItem: {
          findMany: jest.fn().mockResolvedValue([{ id: "item-live" }]),
          updateMany: jest.fn(),
        },
        checklist: { update: jest.fn() },
        card: { update: jest.fn() },
        board: { update: jest.fn() },
      };

      const touches = await applyCommandWrites(
        tx as never,
        ctxOf(action, boardOf({ "card-1": card })),
      );

      expect(tx.checklistItem.findMany).toHaveBeenCalledWith({
        where: { checklistId: "cl-1", deletedAt: null },
        select: { id: true },
      });
      expect(tx.checklistItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["item-live"] } },
        data: { deletedAt: new Date(1_000), version: { increment: 1 } },
      });
      expect(touches).toEqual([
        "board:board-1",
        "card:card-1",
        "checklist:cl-1",
        "checklistItem:item-live",
      ]);
    });
  });

  describe("DELETE_LABEL", () => {
    it("hard-deletes the live links and stamps every affected card", async () => {
      const action = {
        type: "DELETE_LABEL",
        labelId: "label-1",
        at: 1_000,
      } as unknown as BoardAction;
      const tx = {
        cardLabel: {
          findMany: jest.fn().mockResolvedValue([{ cardId: "card-live" }]),
          deleteMany: jest.fn(),
        },
        label: { update: jest.fn() },
        card: { update: jest.fn() },
        board: { update: jest.fn() },
      };
      // The reducer's after-state carries the delete stamp on the card.
      const afterCard = { ...card, id: "card-live", updatedAt: 1_000 };

      const touches = await applyCommandWrites(
        tx as never,
        ctxOf(action, boardOf({ "card-live": afterCard })),
      );

      // The reducer removes labelIds only from cards in its state — live
      // and archived ones. A soft-deleted card is not in that state: its
      // join rows are the restore record (DELETE_CARD keeps them too), and
      // hard-deleting them here would strip the label from a revived card.
      expect(tx.cardLabel.findMany).toHaveBeenCalledWith({
        where: {
          labelId: "label-1",
          card: { deletedAt: null, column: { boardId: "board-1" } },
        },
        select: { cardId: true },
      });
      expect(tx.cardLabel.deleteMany).toHaveBeenCalledWith({
        where: {
          labelId: "label-1",
          card: { deletedAt: null, column: { boardId: "board-1" } },
        },
      });
      expect(tx.label.update).toHaveBeenCalledWith({
        where: { id: "label-1" },
        data: { deletedAt: new Date(1_000), version: { increment: 1 } },
      });
      expect(tx.card.update).toHaveBeenCalledWith({
        where: { id: "card-live" },
        data: {
          lastActorId: "user-1",
          updatedAt: new Date(1_000),
          version: { increment: 1 },
        },
      });
      expect(touches).toEqual([
        "board:board-1",
        "label:label-1",
        "card:card-live",
      ]);
    });
  });

  describe("RESTORE_LABEL", () => {
    it("writes the links and stamps each assignment's saved updatedAt", async () => {
      const label = { id: "label-1", name: "Bug", color: "red" };
      const action = {
        type: "RESTORE_LABEL",
        label,
        index: 0,
        assignments: [{ cardId: "card-live", index: 0, updatedAt: 1_234 }],
        at: 1_000,
      } as unknown as BoardAction;
      const afterCard = {
        ...card,
        id: "card-live",
        labelIds: ["label-1"],
        updatedAt: 1_234,
      };
      const tx = {
        label: {
          upsert: jest.fn(),
          findFirst: jest.fn().mockResolvedValue({ id: "label-1" }),
        },
        cardLabel: { deleteMany: jest.fn(), create: jest.fn() },
        card: { update: jest.fn() },
        board: { update: jest.fn() },
        $executeRaw: jest.fn(),
      };

      const touches = await applyCommandWrites(
        tx as never,
        ctxOf(action, boardOf({ "card-live": afterCard }, [label])),
      );

      expect(tx.label.upsert).toHaveBeenCalled();
      expect(tx.cardLabel.create).toHaveBeenCalledWith({
        data: { cardId: "card-live", labelId: "label-1", position: 0 },
      });
      // The per-assignment stamp, not the restore clock.
      expect(tx.card.update).toHaveBeenCalledWith({
        where: { id: "card-live" },
        data: {
          lastActorId: "user-1",
          updatedAt: new Date(1_234),
          version: { increment: 1 },
        },
      });
      expect(touches).toEqual([
        "board:board-1",
        "label:label-1",
        "card:card-live",
      ]);
    });
  });

  describe("readLabelAssignments", () => {
    it("returns the complete live snapshot in one ordered query", async () => {
      const tx = {
        cardLabel: {
          findMany: jest.fn().mockResolvedValue([
            {
              cardId: "card-live",
              position: 1,
              card: { updatedAt: new Date(1_234) },
            },
          ]),
        },
      };

      const rows = await readLabelAssignments(
        tx as never,
        "board-1",
        "label-1",
      );

      // Same predicate as the writer's delete: the snapshot must be exactly
      // the rows the transaction is about to remove.
      expect(tx.cardLabel.findMany).toHaveBeenCalledWith({
        where: {
          labelId: "label-1",
          card: { deletedAt: null, column: { boardId: "board-1" } },
        },
        orderBy: [{ position: "asc" }, { cardId: "asc" }],
        select: {
          cardId: true,
          position: true,
          card: { select: { updatedAt: true } },
        },
      });
      expect(rows).toEqual([
        { cardId: "card-live", index: 1, updatedAt: 1_234 },
      ]);
    });
  });
});

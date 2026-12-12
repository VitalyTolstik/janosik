import { randomUUID } from "node:crypto";
import {
  invert,
  type BoardAction,
  type Board,
  type JournalContext,
  type JournalEntityKind,
} from "@janosik/shared";

type Input<T = BoardAction> = T extends { at: number }
  ? Omit<T, "at" | "boardId">
  : never;
type Change = NonNullable<JournalContext["change"]>;

/**
 * Build a board through commands, keeping the expected related object and
 * change independent of the production journal mapper. Restore from a fresh
 * full snapshot, just as an undo request from the editor would.
 */
export async function exerciseJournalActions(
  boardId: string,
  actorId: string,
  read: () => Promise<Board>,
  send: (
    action: BoardAction,
    kind: JournalEntityKind,
    ref: string,
    change: Change,
  ) => Promise<void>,
) {
  let at = Date.now();
  function stamp(body: Input): BoardAction {
    return { ...body, boardId, at: ++at };
  }
  const apply = (
    body: Input,
    kind: JournalEntityKind,
    ref: string,
    change: Change = "updated",
  ) => send(stamp(body), kind, ref, change);
  async function restore(
    body: Input,
    kind: JournalEntityKind,
    ref: string,
    change: "deleted" | "archived" = "deleted",
  ) {
    const before = await read();
    const action = stamp(body);
    const undo = invert(before, action);
    if (!undo) throw new Error("Missing inverse for " + action.type);
    await send(action, kind, ref, change);
    await send(undo, kind, ref, "restored");
  }

  const columnId = randomUUID();
  const nextColumn = randomUUID();
  const cardId = randomUUID();
  const other = randomUUID();
  const board = (body: Input, change?: Change) =>
    apply(body, "board", boardId, change);
  const card = (body: Input, change?: Change) =>
    apply(body, "card", cardId, change);

  await board({ type: "RENAME_BOARD", title: "Survey" });
  await board({ type: "SET_BOARD_COLUMN_STYLE", columnStyle: "glow" });
  await apply(
    { type: "ADD_COLUMN", newColumnId: columnId, title: "Todo" },
    "column",
    columnId,
    "created",
  );
  await apply(
    { type: "ADD_COLUMN", newColumnId: nextColumn, title: "Done" },
    "column",
    nextColumn,
    "created",
  );
  await apply(
    { type: "RENAME_COLUMN", columnId, title: "Start" },
    "column",
    columnId,
  );
  await apply(
    {
      type: "SET_COLUMN_ACCENT",
      columnId,
      accent: { type: "color", value: "blue" },
    },
    "column",
    columnId,
  );
  await apply(
    { type: "SET_COLUMN_WIP_LIMIT", columnId, wipLimit: 8 },
    "column",
    columnId,
  );
  await apply(
    { type: "MOVE_COLUMN", columnId: nextColumn, fromIndex: 1, toIndex: 0 },
    "column",
    nextColumn,
  );

  await card(
    { type: "ADD_CARD", newCardId: cardId, columnId, title: "Zulu" },
    "created",
  );
  await apply(
    { type: "ADD_CARD", newCardId: other, columnId, title: "Alpha" },
    "card",
    other,
    "created",
  );
  await apply(
    { type: "SORT_COLUMN", columnId, sortBy: "title" },
    "column",
    columnId,
  );
  await apply(
    { type: "SET_COLUMN_CARD_ORDER", columnId, cardIds: [cardId, other] },
    "column",
    columnId,
  );
  await card({
    type: "UPDATE_CARD",
    cardId,
    title: "Examined",
    description: "private-probe",
  });
  await card({ type: "TOUCH_CARD", cardId });
  await card({ type: "SET_CARD_PRIORITY", cardId, priority: "high" });
  await card({ type: "SET_CARD_DUE_DATE", cardId, dueDate: at + 86400000 });
  await card({
    type: "SET_CARD_COVER",
    cardId,
    cover: { type: "color", value: "blue" },
  });
  await card({
    type: "SET_CARD_TASK_SPEC",
    cardId,
    acceptanceCriteria: ["private-probe"],
    definitionOfDone: ["Tested"],
  });
  await card({ type: "SET_CARD_ASSIGN", cardId, assigneeId: actorId });

  const labelId = randomUUID();
  await apply(
    { type: "ADD_LABEL", label: { id: labelId, name: "Review", color: "red" } },
    "label",
    labelId,
    "created",
  );
  await apply(
    { type: "RENAME_LABEL", labelId, name: "Updated" },
    "label",
    labelId,
  );
  await apply(
    { type: "SET_LABEL_COLOR", labelId, color: "blue" },
    "label",
    labelId,
  );
  await card({ type: "SET_CARD_LABEL", cardId, labelId, on: true });
  await restore({ type: "DELETE_LABEL", labelId }, "label", labelId);

  const epicId = randomUUID();
  await apply(
    {
      type: "ADD_EPIC",
      epic: {
        id: epicId,
        title: "Planning",
        color: "rose",
        status: "active",
        position: 0,
        createdAt: at,
        updatedAt: at,
      },
    },
    "epic",
    epicId,
    "created",
  );
  await apply(
    { type: "UPDATE_EPIC", epicId, description: "private-probe" },
    "epic",
    epicId,
  );
  await card({ type: "SET_CARD_EPIC", cardId, epicId });
  await apply(
    { type: "SET_EPIC_STATUS", epicId, status: "completed" },
    "epic",
    epicId,
  );
  await restore({ type: "DELETE_EPIC", epicId }, "epic", epicId);

  const checklistId = randomUUID();
  const itemId = randomUUID();
  await apply(
    {
      type: "ADD_CHECKLIST",
      cardId,
      newChecklistId: checklistId,
      title: "List",
    },
    "checklist",
    checklistId,
    "created",
  );
  await apply(
    { type: "RENAME_CHECKLIST", cardId, checklistId, title: "List changed" },
    "checklist",
    checklistId,
  );
  await apply(
    {
      type: "ADD_CHECKLIST_ITEM",
      cardId,
      checklistId,
      newItemId: itemId,
      text: "Item",
    },
    "item",
    itemId,
    "created",
  );
  await apply(
    {
      type: "RENAME_CHECKLIST_ITEM",
      cardId,
      checklistId,
      itemId,
      text: "Changed",
    },
    "item",
    itemId,
  );
  await apply(
    {
      type: "SET_CHECKLIST_ITEM_DONE",
      cardId,
      checklistId,
      itemId,
      done: true,
    },
    "item",
    itemId,
  );
  await restore(
    { type: "DELETE_CHECKLIST_ITEM", cardId, checklistId, itemId },
    "item",
    itemId,
  );
  await restore(
    { type: "DELETE_CHECKLIST", cardId, checklistId },
    "checklist",
    checklistId,
  );

  const linkId = randomUUID();
  const link = {
    cardId,
    linkId,
    targetCardId: other,
    linkType: "relates_to" as const,
  };
  await apply({ type: "ADD_CARD_LINK", ...link }, "link", linkId, "created");
  await apply({ type: "REMOVE_CARD_LINK", ...link }, "link", linkId, "deleted");
  await card({
    type: "MOVE_CARD",
    cardId,
    fromColumnId: columnId,
    fromIndex: 0,
    toColumnId: nextColumn,
    toIndex: 0,
  });
  await card({ type: "ARCHIVE_CARD", cardId, archivedAt: at }, "archived");
  await card(
    { type: "UNARCHIVE_CARD", cardId, columnId: nextColumn },
    "restored",
  );

  const columnCopy = randomUUID();
  const copy = randomUUID();
  await apply(
    {
      type: "DUPLICATE_COLUMN",
      columnId,
      newColumnId: columnCopy,
      newCardIds: [randomUUID()],
    },
    "column",
    columnCopy,
    "copied",
  );
  await restore(
    { type: "ARCHIVE_COLUMN_CARDS", columnId: columnCopy },
    "column",
    columnCopy,
    "archived",
  );
  await restore(
    { type: "DELETE_COLUMN", columnId: columnCopy },
    "column",
    columnCopy,
  );
  await apply(
    { type: "DUPLICATE_CARD", cardId: other, newCardId: copy },
    "card",
    copy,
    "copied",
  );
  await restore({ type: "DELETE_CARD", cardId: copy }, "card", copy);
  await card({
    type: "CLAIM_CARD",
    cardId,
    claimedBy: actorId,
    leaseUntil: at + 900000,
  });
  await board({
    type: "SET_BOARD_WORKFLOW",
    workflow: {
      schemaVersion: 1,
      enabled: true,
      doneColumnIds: [nextColumn],
      transitions: [
        {
          id: randomUUID(),
          fromColumnId: columnId,
          toColumnId: nextColumn,
          allowedRoles: ["ADMIN", "MEMBER"],
        },
      ],
    },
  });
  await board({ type: "ARCHIVE_BOARD" }, "archived");
  await board({ type: "UNARCHIVE_BOARD" }, "restored");
}

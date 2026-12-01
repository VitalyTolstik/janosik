import { NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { BoardAction } from "@janosik/shared";

type RestoreTarget = { kind: "card" | "column" | "board"; id: string };

export function restoreTargetMissing(
  kind: RestoreTarget["kind"],
): NotFoundException {
  return new NotFoundException({
    message: `This ${kind} is no longer available to restore`,
    code: "restore_target_missing",
    retryable: false,
  });
}

/** Targets written by recovery commands. Order-only card IDs are hints. */
export async function findMissingRestoreTarget(
  tx: Prisma.TransactionClient,
  boardId: string,
  action: BoardAction,
  hasPlannedRow?: (kind: "card" | "column", id: string) => boolean,
): Promise<RestoreTarget | undefined> {
  let cardIds: string[] = [];
  let columnId: string | undefined;
  switch (action.type) {
    case "RESTORE_CARD":
      cardIds = [action.card.id];
      break;
    case "UNARCHIVE_CARD":
      cardIds = [action.cardId];
      break;
    case "RESTORE_COLUMN":
      columnId = action.column.id;
      cardIds = action.cards.map((card) => card.id);
      break;
    case "RESTORE_COLUMN_CARDS":
      columnId = action.columnId;
      cardIds = action.cards.map((card) => card.id);
      break;
    case "ADD_CARD":
    case "DUPLICATE_CARD":
      if (action.redo === true) cardIds = [action.newCardId];
      break;
    case "ADD_COLUMN":
      if (action.redo === true) columnId = action.newColumnId;
      break;
    case "DUPLICATE_COLUMN":
      if (action.redo === true) {
        columnId = action.newColumnId;
        cardIds = action.newCardIds;
      }
      break;
  }
  const ids = [...new Set(cardIds)].filter(
    (id) => !hasPlannedRow?.("card", id),
  );
  if (ids.length > 0) {
    const rows = await tx.card.findMany({
      where: { id: { in: ids }, column: { boardId } },
      select: { id: true },
    });
    const found = new Set(rows.map(({ id }) => id));
    const missing = ids.find((id) => !found.has(id));
    if (missing !== undefined) return { kind: "card", id: missing };
  }
  if (
    columnId !== undefined &&
    !hasPlannedRow?.("column", columnId) &&
    !(await tx.column.findFirst({
      where: { id: columnId, boardId },
      select: { id: true },
    }))
  ) {
    return { kind: "column", id: columnId };
  }
}

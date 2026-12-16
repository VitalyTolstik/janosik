import type { ChecklistChange } from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import type { PreparedCommand } from "./command-validation";

type Counts = Map<string, number>;
type Snapshot = { card: Counts; checklist: Counts };

/** A structural change can revive retained rows absent from a partial reducer snapshot. */
export function affectsChecklists({ action }: PreparedCommand) {
  switch (action.type) {
    case "ADD_CHECKLIST":
    case "DELETE_CHECKLIST":
    case "RESTORE_CHECKLIST":
    case "ADD_CHECKLIST_ITEM":
    case "DELETE_CHECKLIST_ITEM":
    case "RESTORE_CHECKLIST_ITEM":
    case "ADD_CARD":
    case "DELETE_CARD":
    case "DUPLICATE_CARD":
    case "RESTORE_CARD":
    case "DELETE_COLUMN":
    case "DUPLICATE_COLUMN":
    case "RESTORE_COLUMN":
    case "RESTORE_COLUMN_CARDS":
      return true;
    default:
      return false;
  }
}

/** At most two snapshots per batch, both inside the board lock. */
export async function checklistUsage(
  tx: Prisma.TransactionClient,
  boardId: string,
  count: number,
): Promise<Snapshot> {
  const card: Counts = new Map();
  const checklist: Counts = new Map();
  if (count === 0) return { card, checklist };
  const rows = await tx.checklist.findMany({
    where: { deletedAt: null, card: { deletedAt: null, column: { boardId } } },
    select: {
      id: true,
      cardId: true,
      _count: { select: { items: { where: { deletedAt: null } } } },
    },
  });
  if (rows.length !== count) throw new Error("Incomplete checklist snapshot");
  for (const row of rows) {
    card.set(row.cardId, (card.get(row.cardId) ?? 0) + 1);
    checklist.set(row.id, row._count.items);
  }
  return { card, checklist };
}

export function checklistChanges(before: Snapshot, after: Snapshot) {
  const result: ChecklistChange[] = [];
  for (const scope of ["card", "checklist"] as const) {
    const ids = new Set([...before[scope].keys(), ...after[scope].keys()]);
    for (const id of ids) {
      const previous = before[scope].get(id) ?? 0;
      const current = after[scope].get(id) ?? 0;
      if (previous !== current) {
        result.push(
          Object.freeze({ scope, id, before: previous, after: current }),
        );
      }
    }
  }
  return Object.freeze(result);
}

import type { BoardAction, EntityVersions } from "@janosik/shared";

// Match the SQLite writer's precondition cap. The board guard also covers
// unloaded rows and the tail of a large restore or sort.
const MAX_VERSIONS = 100;

export function desktopHistoryVersions(
  boardId: string,
  action: BoardAction,
  versions: EntityVersions | undefined,
): EntityVersions | undefined {
  const board = `board:${boardId}`;
  if (
    !versions ||
    !Number.isSafeInteger(versions[board]) ||
    versions[board] < 0
  )
    return undefined;
  const guards = new Map([[board, versions[board]]]);
  const include = (kind: string, id?: string | null) => {
    if (!id || guards.size >= MAX_VERSIONS) return;
    const key = `${kind}:${id}`;
    if (versions[key] !== undefined) guards.set(key, versions[key]);
  };

  if ("cardId" in action) include("card", action.cardId);
  if ("newCardId" in action) include("card", action.newCardId);
  if ("targetCardId" in action) include("card", action.targetCardId);
  if ("columnId" in action) include("column", action.columnId);
  if ("newColumnId" in action) include("column", action.newColumnId);
  if ("fromColumnId" in action) include("column", action.fromColumnId);
  if ("toColumnId" in action) include("column", action.toColumnId);
  if ("epicId" in action) include("epic", action.epicId);
  if ("epic" in action) include("epic", action.epic.id);
  if ("labelId" in action) include("label", action.labelId);
  if ("label" in action) include("label", action.label.id);
  if ("checklistId" in action) include("checklist", action.checklistId);
  if ("newChecklistId" in action) include("checklist", action.newChecklistId);
  if ("checklist" in action) include("checklist", action.checklist.id);
  if ("itemId" in action) include("checklistItem", action.itemId);
  if ("newItemId" in action) include("checklistItem", action.newItemId);
  if ("item" in action) include("checklistItem", action.item.id);

  if (action.type === "RESTORE_CARD") include("card", action.card.id);
  if (action.type === "RESTORE_COLUMN") {
    include("column", action.column.id);
    for (const id of action.column.cardIds) include("card", id);
  }
  if ("cardIds" in action) for (const id of action.cardIds) include("card", id);
  if ("newCardIds" in action)
    for (const id of action.newCardIds) include("card", id);
  if (action.type === "RESTORE_LABEL")
    for (const assignment of action.assignments ?? [])
      include("card", assignment.cardId);
  return Object.fromEntries(guards);
}

/**
 * The reducer and rollback keep the complete inverse. Only the outgoing
 * request can use SQLite's compact restore format: the writer loads its
 * own saved snapshot and never trusts a card supplied by the UI.
 */
export function desktopHistoryAction(action: BoardAction): BoardAction {
  switch (action.type) {
    // Deletions invert to RESTORE_*, so these creates only occur on redo.
    case "ADD_LABEL":
    case "ADD_CHECKLIST":
    case "ADD_CHECKLIST_ITEM":
    case "ADD_EPIC":
      return { ...action, redo: true };
    case "RESTORE_LABEL": {
      if ((action.assignments?.length ?? 0) <= 1_000) return action;
      // The writer reads the assignments captured by its own DELETE_LABEL.
      const { assignments: _assignments, ...compact } = action;
      return compact;
    }
    case "RESTORE_CARD":
    case "RESTORE_COLUMN":
    case "RESTORE_COLUMN_CARDS": {
      const { type, boardId, at, commandId } = action;
      const target =
        action.type === "RESTORE_CARD"
          ? { card: { id: action.card.id } }
          : action.type === "RESTORE_COLUMN"
            ? { column: { id: action.column.id } }
            : { columnId: action.columnId, cardIds: action.cardIds };
      return { type, boardId, at, commandId, ...target } as BoardAction;
    }
    default:
      return action;
  }
}

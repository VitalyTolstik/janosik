import type { Board, Epic, EpicProgress } from "./types/kanban";
import { LIMITS } from "./types/kanban";
import { clampText } from "./utils/text";
import { workflowDoneColumnIds } from "./workflow";

export const MAX_EPIC_POSITION = 2_147_483_647;

export function formatEpicIssueKey(issueNumber: number): string {
  return `EP-${issueNumber}`;
}

/** Only canonical numeric keys are resolved; title search still accepts substrings. */
export function parseEpicIssueKey(value: string): number | undefined {
  const match = /^EP-([1-9][0-9]*)$/i.exec(value.trim());
  if (!match) return undefined;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) ? number : undefined;
}

export function epicOf(
  board: Pick<Board, "epics">,
  id: string | null | undefined,
): Epic | undefined {
  return board.epics?.find((epic) => epic.id === id);
}

/** Merge the server's allocation into a locally applied epic command. */
export function withEpicIssueNumbers(
  board: Board,
  numbers: Readonly<Record<string, number>>,
): Board {
  if (Object.keys(numbers).length === 0 || !board.epics) return board;
  let changed = false;
  const epics = board.epics.map((epic) => {
    if (!Object.hasOwn(numbers, epic.id)) return epic;
    const issueNumber = numbers[epic.id];
    if (issueNumber === epic.issueNumber) return epic;
    changed = true;
    return { ...epic, issueNumber };
  });
  return changed ? { ...board, epics } : board;
}

export function compareEpics(a: Epic, b: Epic): number {
  return (
    a.position - b.position ||
    a.createdAt - b.createdAt ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function epicDate(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= 8.64e15
    ? Math.trunc(value)
    : undefined;
}

export function normalizeEpic(value: unknown, index: number): Epic | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Partial<Epic>;
  const id = raw.id;
  if (
    typeof id !== "string" ||
    !id.trim() ||
    id === "__proto__" ||
    id.length > 128
  ) {
    return undefined;
  }
  const title =
    typeof raw.title === "string"
      ? clampText(raw.title.trim(), LIMITS.epicTitle)
      : "";
  const createdAt = epicDate(raw.createdAt);
  const updatedAt = epicDate(raw.updatedAt);
  if (!title || createdAt === undefined || updatedAt === undefined)
    return undefined;
  const status = raw.status === "completed" ? "completed" : "active";
  const epic: Epic = {
    id,
    title,
    color: "rose",
    status,
    position:
      typeof raw.position === "number" && Number.isFinite(raw.position)
        ? Math.max(0, Math.min(MAX_EPIC_POSITION, Math.trunc(raw.position)))
        : index,
    createdAt,
    updatedAt,
  };
  if (
    typeof raw.issueNumber === "number" &&
    Number.isSafeInteger(raw.issueNumber) &&
    raw.issueNumber > 0
  ) {
    epic.issueNumber = raw.issueNumber;
  }
  if (typeof raw.description === "string") {
    epic.description = clampText(raw.description, LIMITS.epicDescription);
  }
  if (
    typeof raw.ownerId === "string" &&
    raw.ownerId.trim() &&
    raw.ownerId.length <= 128 &&
    raw.ownerId !== "__proto__"
  ) {
    epic.ownerId = raw.ownerId;
  }
  const startDate = epicDate(raw.startDate);
  const dueDate = epicDate(raw.dueDate);
  const completedAt = epicDate(raw.completedAt);
  if (startDate !== undefined) epic.startDate = startDate;
  if (dueDate !== undefined) epic.dueDate = dueDate;
  if (status === "completed" && completedAt !== undefined)
    epic.completedAt = completedAt;
  return epic;
}

/** Roll up active card placements, including pre-aggregated column counts. */
export function countEpicProgress(
  board: Pick<Board, "workflow"> & { columns: readonly { id: string }[] },
  epicIds: readonly string[],
  placements: Iterable<{
    columnId: string;
    epicId?: string | null;
    count?: number;
  }>,
): Map<string, EpicProgress> {
  const progress = new Map(
    epicIds.map((id) => [id, { total: 0, done: 0, open: 0 }]),
  );
  if (progress.size === 0) return progress;
  const doneColumns = new Set(workflowDoneColumnIds(board));
  for (const { columnId, epicId, count = 1 } of placements) {
    if (epicId == null) continue;
    const epic = progress.get(epicId);
    if (!epic) continue;
    epic.total += count;
    if (doneColumns.has(columnId)) epic.done += count;
    else epic.open += count;
  }
  return progress;
}

/** Column card ids are the live placements on a local/full board. */
export function boardEpicProgress(board: Board): Map<string, EpicProgress> {
  function* placements() {
    for (const column of board.columns) {
      for (const id of column.cardIds) {
        const card = Object.hasOwn(board.cards, id)
          ? board.cards[id]
          : undefined;
        if (card?.epicId !== undefined && card.archivedAt === undefined) {
          yield { columnId: column.id, epicId: card.epicId };
        }
      }
    }
  }
  return countEpicProgress(
    board,
    (board.epics ?? []).map(({ id }) => id),
    placements(),
  );
}

import {
  compareEpics,
  formatEpicIssueKey,
  workflowDoneColumnIds,
  type Board,
  type Epic,
  type EpicProgress,
} from "@janosik/shared";

import type { CardEpicChip } from "@/components/board/EpicChip";
import {
  CARD_ROW_HEIGHT,
  COMPACT_CARD_ROW_HEIGHT,
  type WindowRow,
} from "@/hooks/use-card-window";

export interface EpicCollapseState {
  expanded: ReadonlySet<string>;
  completedOpen: boolean;
}

export interface BacklogEpic {
  epic: Epic;
  code: string;
  chip: CardEpicChip;
  dropId: number;
  childIds: string[];
  total: number;
  labelIds: string[];
  done: number;
  columns: { id: string; title: string; cardIds: string[] }[];
}

export function collectBacklogEpics(
  board: Board,
  unhydratedProgress?: ReadonlyMap<string, EpicProgress>,
): Map<string, BacklogEpic> {
  const epics = new Map<string, BacklogEpic>();
  const ordered = (board.epics ?? []).slice().sort(compareEpics);
  let codeNumber = 0;
  ordered.forEach((epic, index) => {
    codeNumber = Math.max(codeNumber + 1, epic.position + 1);
    const code = formatEpicIssueKey(epic.issueNumber ?? codeNumber);
    epics.set(epic.id, {
      epic,
      code,
      chip: {
        code,
        issueNumber: epic.issueNumber,
        title: epic.title,
        completed: epic.status === "completed",
      },
      // Card and column ids are strings, including on imported boards.
      dropId: index + 1,
      childIds: [],
      total: 0,
      labelIds: [],
      done: 0,
      columns: [],
    });
  });
  if (epics.size === 0) return epics;
  const doneColumns = new Set(workflowDoneColumnIds(board));
  const labels = new Map<BacklogEpic, Set<string>>();
  let incomplete = false;
  for (const column of board.columns) {
    const done = doneColumns.has(column.id);
    for (const id of column.cardIds) {
      const card = Object.hasOwn(board.cards, id) ? board.cards[id] : undefined;
      if (card === undefined) incomplete = true;
      if (card?.epicId === undefined || card.archivedAt !== undefined) continue;
      const entry = epics.get(card.epicId);
      if (!entry) continue;
      entry.childIds.push(id);
      entry.total++;
      if (done) entry.done++;
      let placement = entry.columns.at(-1);
      if (placement?.id !== column.id) {
        placement = { id: column.id, title: column.title, cardIds: [] };
        entry.columns.push(placement);
      }
      placement.cardIds.push(id);
      let union = labels.get(entry);
      if (!union) labels.set(entry, (union = new Set()));
      for (const label of card.labelIds) union.add(label);
    }
  }
  for (const [entry, union] of labels) entry.labelIds = [...union];
  if (incomplete && unhydratedProgress) {
    for (const [id, entry] of epics) {
      const progress = unhydratedProgress.get(id);
      if (progress) {
        entry.done += Math.max(0, progress.done);
        entry.total += Math.max(0, progress.done) + Math.max(0, progress.open);
      }
    }
  }
  return epics;
}

type BacklogRow = WindowRow &
  (
    | { kind: "epic"; entry: BacklogEpic; expanded: boolean }
    | { kind: "epic-children-heading"; count: number }
    | { kind: "child"; cardId: string; entry: BacklogEpic }
    | { kind: "epic-footer"; entry: BacklogEpic }
    | { kind: "epic-add"; entry: BacklogEpic }
    | { kind: "other"; count: number }
    | { kind: "card"; cardId: string }
    | { kind: "completed"; count: number }
  );

interface EpicGroup {
  entry: BacklogEpic;
  start: number;
  end: number;
  cardIds: string[];
}

export interface BacklogRows {
  rows: BacklogRow[];
  groups: ReadonlyMap<number, EpicGroup>;
  cardIds: string[];
  ungroupedCardIds: string[];
  epicCount: number;
  hiddenCount: number;
}

export const BACKLOG_BODY_DROP_ID = -1;
export const OTHER_CARDS_DROP_ID = 0;

export function epicChildrenId(id: string) {
  return `epic-children-${encodeURIComponent(id)}`;
}

export function buildBacklogRows(
  epics: ReadonlyMap<string, BacklogEpic>,
  cards: Board["cards"],
  ids: readonly string[],
  collapse: EpicCollapseState,
  compact: boolean,
  filteredMatches: ReadonlySet<string> | undefined,
  readOnly: boolean,
): BacklogRows {
  const filtered = filteredMatches !== undefined;
  const ordinary: string[] = [];
  const children = new Map<string, string[]>();
  for (const id of ids) {
    const card = Object.hasOwn(cards, id) ? cards[id] : undefined;
    if (!card || card.archivedAt !== undefined) continue;
    const entry =
      card.epicId === undefined ? undefined : epics.get(card.epicId);
    if (entry?.epic.status !== "active") {
      ordinary.push(id);
      continue;
    }
    const group = children.get(entry.epic.id);
    if (group) group.push(id);
    else children.set(entry.epic.id, [id]);
  }

  const rows: BacklogRow[] = [];
  const cardIds: string[] = [];
  const groups = new Map<number, EpicGroup>();
  const completed: BacklogEpic[] = [];
  const canAdd = !readOnly && !filtered;
  let epicCount = 0;
  let hiddenCount = 0;
  const cardHeight = compact ? COMPACT_CARD_ROW_HEIGHT : CARD_ROW_HEIGHT;
  for (const [id, entry] of epics) {
    if (filtered && !entry.childIds.some((child) => filteredMatches.has(child)))
      continue;
    epicCount++;
    if (entry.epic.status === "completed") {
      completed.push(entry);
      continue;
    }
    const group = children.get(id) ?? [];
    const expanded = filtered || collapse.expanded.has(id);
    const start = rows.length;
    rows.push({
      kind: "epic",
      key: `epic:${id}`,
      entry,
      expanded,
      height: compact ? 64 : CARD_ROW_HEIGHT,
    });
    if (!expanded) {
      hiddenCount += group.length;
    } else {
      if (group.length > 0)
        rows.push({
          kind: "epic-children-heading",
          key: "epic-children-heading:" + id,
          count: group.length,
          height: 26,
        });
      for (const cardId of group) {
        rows.push({
          kind: "child",
          key: `card:${cardId}`,
          cardId,
          entry,
          height: COMPACT_CARD_ROW_HEIGHT,
        });
        cardIds.push(cardId);
      }
      rows.push({
        kind: "epic-footer",
        key: `epic-footer:${id}`,
        entry,
        height: entry.childIds.length > group.length ? 32 : 8,
      });
      if (canAdd)
        rows.push({
          kind: "epic-add",
          key: `epic-add:${id}`,
          entry,
          // The composer is a 44px touch target below `lg` plus its padding
          // and border (56px total). A 52px row let it overlap the next card.
          height: 56,
        });
    }
    const section = { entry, start, end: rows.length, cardIds: group };
    for (let index = start; index < section.end; index++)
      groups.set(index, section);
  }
  if (!filtered || ordinary.length > 0) {
    rows.push({
      kind: "other",
      key: "other",
      count: ordinary.length,
      height: 36,
    });
  }
  for (const cardId of ordinary) {
    rows.push({
      kind: "card",
      key: `card:${cardId}`,
      cardId,
      height: cardHeight,
    });
    cardIds.push(cardId);
  }
  if (!filtered && completed.length > 0) {
    rows.push({
      kind: "completed",
      key: "completed",
      count: completed.length,
      height: 48,
    });
  }
  if (filtered || collapse.completedOpen) {
    for (const entry of completed) {
      rows.push({
        kind: "epic",
        key: `epic:${entry.epic.id}`,
        entry,
        expanded: false,
        height: 56,
      });
    }
  }
  return {
    rows,
    groups,
    cardIds,
    ungroupedCardIds: ordinary,
    epicCount,
    hiddenCount,
  };
}

import {
  boardEpicProgress,
  boardReducer,
  isOlderCardRead,
  sameCardStamp,
  workflowDoneColumnIds,
  type Board,
  type BoardAction,
  type BoardCardDetailDto,
  type BoardCardSummaryDto,
  type BoardReadColumnDto,
  type BoardReadSummaryDto,
  type BoardState,
  type Card,
  type EpicProgress,
} from "@janosik/shared";
import { localTransport } from "@/utils/transport-readiness";

/**
 * TASK-200.9 read-model adapters.
 *
 * The server's summary/page DTOs deliberately omit description bodies,
 * checklists and links. A summary card therefore carries a small
 * `readModel` metadata object (counts + `detailLoaded: false`) in the same
 * normalized `Card` slot the rest of the UI already understands. Opening the
 * dialog or asking for an undo preimage replaces it with the full card from
 * `GET /boards/:id/cards/:cardId`.
 */

// Track only the part of the server rollup that the UI cannot derive yet.
// The live board accounts for loaded cards, including optimistic changes.
const pendingEpicProgress = new WeakMap<
  Board,
  {
    cards: ReadonlyMap<string, boolean>;
    progress: ReadonlyMap<string, EpicProgress>;
  }
>();

export function unhydratedEpicProgress(board: Board) {
  return pendingEpicProgress.get(board)?.progress;
}

export function readModelReducer(
  state: BoardState,
  action: BoardAction,
): BoardState {
  let next = boardReducer(state, action);
  if (
    localTransport &&
    action.type === "HYDRATE_CARDS" &&
    action.atSeq !== undefined
  ) {
    const index = next.findIndex(({ id }) => id === action.boardId);
    const board = next[index];
    if (board) {
      let cards: Board["cards"] | undefined;
      for (const card of action.cards) {
        const cached = cardById(board.cards, card.id);
        if (
          !cached ||
          card.readModel?.detailLoaded !== false ||
          isOlderCardRead(cached, card.updatedAt, action.atSeq)
        )
          continue;
        const fresh = reconcileMedia(cached, card, action.atSeq);
        if (cached === fresh) continue;
        cards ??= { ...board.cards };
        cards[card.id] = fresh;
      }
      if (cards) {
        next = next.slice();
        next[index] = { ...board, cards };
      }
    }
  }
  if (next === state || !("boardId" in action)) return next;
  const index = action.boardId
    ? state.findIndex(({ id }) => id === action.boardId)
    : 0;
  const current = state[index];
  const updated = next[index];
  if (!current || !updated || current === updated || current.id !== updated.id)
    return next;

  const pending = pendingEpicProgress.get(
    action.type === "RESTORE_BOARD" ? action.board : current,
  );
  if (!pending) return next;
  if (action.type !== "HYDRATE_CARDS") {
    pendingEpicProgress.set(updated, pending);
    return next;
  }

  const cards = new Map(pending.cards);
  const progress = new Map(pending.progress);
  for (const { id } of action.cards) {
    const card = cardById(updated.cards, id);
    const done = cards.get(id);
    if (!card || done === undefined) continue;
    cards.delete(id);
    const outstanding =
      card.epicId === undefined ? undefined : progress.get(card.epicId);
    if (outstanding && card.archivedAt === undefined) {
      progress.set(card.epicId!, {
        total: outstanding.total - 1,
        done: outstanding.done - Number(done),
        open: outstanding.open - Number(!done),
      });
    }
  }
  if (cards.size > 0) pendingEpicProgress.set(updated, { cards, progress });
  return next;
}

/**
 * Merge server-assigned issue keys into a board snapshot. The optimistic
 * reducer applies a command before the server answers; the key cannot be
 * predicted on the client, so the command response (and the SSE frame for
 * other tabs) carries `issueKeys` and this helper fills them in without
 * touching any other field. Returns the same board when nothing changed.
 */
export function withCardIssueKeys(
  board: Board,
  issueKeys: Readonly<Record<string, string>>,
): Board {
  let changed = false;
  const cards: Board["cards"] = { ...board.cards };
  for (const [cardId, issueKey] of Object.entries(issueKeys)) {
    const card = cardById(board.cards, cardId);
    if (card === undefined || card.issueKey === issueKey) continue;
    cards[cardId] = { ...card, issueKey };
    changed = true;
  }
  return changed ? { ...board, cards } : board;
}

/** True when every detail field of the card is already in the store. */
export function hasCardDetail(card: Card | undefined): boolean {
  return (
    card !== undefined &&
    (card.readModel === undefined || card.readModel.detailLoaded)
  );
}

/**
 * Own-property card lookup. Card ids can arrive from `?card=` (deep links) or
 * a command payload; a bare `cards[id]` would resolve `constructor` or
 * `__proto__` to a function/object and make an unknown id look loaded.
 */
export function cardById(
  cards: Board["cards"] | undefined,
  cardId: string | null | undefined,
): Card | undefined {
  if (cards === undefined || cardId === null || cardId === undefined) {
    return undefined;
  }
  return Object.hasOwn(cards, cardId) ? cards[cardId] : undefined;
}

/**
 * Description presence for a card face. A detail-loaded card uses the real
 * body so clearing it immediately removes the badge; a summary uses the
 * server counter without downloading the text.
 */
export function cardHasDescription(card: Card): boolean {
  if (card.readModel?.detailLoaded === true) {
    return Boolean(card.description?.trim());
  }
  if (card.readModel !== undefined) return card.readModel.descriptionChars > 0;
  return Boolean(card.description?.trim());
}

/** Checklist progress for a card face/table cell. */
export function cardChecklistProgress(card: Card): {
  done: number;
  total: number;
} {
  if (card.readModel?.detailLoaded !== true && card.readModel !== undefined) {
    return {
      done: card.readModel.checklistDoneCount,
      total: card.readModel.checklistItemCount,
    };
  }
  const items = (card.checklists ?? []).flatMap((list) => list.items);
  return {
    done: items.filter((item) => item.done).length,
    total: items.length,
  };
}

/** Convert one summary/page card to the frontend model. */
export function cardFromSummary(
  dto: BoardCardSummaryDto,
  atSeq?: number,
): Card {
  return {
    id: dto.id,
    ...(dto.issueKey !== undefined ? { issueKey: dto.issueKey } : {}),
    title: dto.title,
    ...(dto.epicId !== undefined ? { epicId: dto.epicId } : {}),
    ...(dto.dueDate !== undefined ? { dueDate: dto.dueDate } : {}),
    ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
    ...(dto.assigneeId !== undefined ? { assigneeId: dto.assigneeId } : {}),
    ...(dto.claimedBy !== undefined ? { claimedBy: dto.claimedBy } : {}),
    ...(dto.claimedByTokenId !== undefined
      ? { claimedByTokenId: dto.claimedByTokenId }
      : {}),
    ...(dto.claimedBySessionId !== undefined
      ? { claimedBySessionId: dto.claimedBySessionId }
      : {}),
    ...(dto.leaseUntil !== undefined ? { leaseUntil: dto.leaseUntil } : {}),
    ...(dto.cover !== undefined ? { cover: dto.cover } : {}),
    labelIds: [...dto.labelIds],
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
    ...(dto.lastActorId !== undefined ? { lastActorId: dto.lastActorId } : {}),
    ...(dto.attachmentCount !== undefined
      ? { attachmentCount: dto.attachmentCount }
      : {}),
    ...(dto.archivedAt !== undefined
      ? {
          archivedAt: dto.archivedAt,
          ...(dto.archivedFromColumnId !== undefined
            ? { archivedFromColumnId: dto.archivedFromColumnId }
            : {}),
        }
      : {}),
    readModel: {
      descriptionChars: dto.descriptionChars,
      checklistItemCount: dto.checklistItemCount,
      checklistDoneCount: dto.checklistDoneCount,
      linkCount: dto.linkCount,
      blocked: dto.blocked,
      detailLoaded: false,
      ...(atSeq !== undefined ? { factsAtSeq: atSeq } : {}),
    },
  };
}

/** Convert a full-detail response to the frontend model. */
export function cardFromDetail(dto: BoardCardDetailDto): Card {
  const card = dto.card;
  const items = (card.checklists ?? []).flatMap((checklist) => checklist.items);
  return {
    ...card,
    ...(dto.incomingLinks !== undefined && dto.incomingLinks.length > 0
      ? { incomingLinks: dto.incomingLinks.map((link) => ({ ...link })) }
      : {}),
    readModel: {
      descriptionChars: (card.description ?? "").length,
      checklistItemCount: items.length,
      checklistDoneCount: items.filter((item) => item.done).length,
      linkCount: dto.linkCount,
      blocked: dto.blocked,
      detailLoaded: true,
      factsAtSeq: dto.atSeq,
    },
  };
}

/**
 * TASK-200.9: mark cached detail's reverse rows stale, keeping the body and
 * `detailLoaded`. Used when a newer summary/page cannot prove the incoming
 * set is unchanged (same count/blocked but a possible reverse-set swap).
 * The old rows stay on screen (no empty flash); the link index treats the
 * detail as non-authoritative and the next detail read replaces the rows.
 */
function markReverseLinksStale(existing: Card): Card {
  if (
    existing.readModel === undefined ||
    existing.readModel.detailLoaded !== true ||
    existing.readModel.reverseLinksStale === true
  ) {
    return existing;
  }
  return {
    ...existing,
    readModel: { ...existing.readModel, reverseLinksStale: true },
  };
}

/**
 * TASK-200.9: a summary carries newer link facts for a card whose cached
 * detail text is still current (links do not stamp the target's `updatedAt`).
 * Keep the body and `detailLoaded`, replace the facts, drop the now-unreliable
 * reverse rows, and mark them stale so opening the card/popover refetches
 * exactly those rows.
 */
function mergeFreshLinkFacts(
  existing: Card,
  incoming: BoardCardSummaryDto,
  atSeq: number,
): Card {
  const merged: Card = {
    ...existing,
    readModel: {
      ...existing.readModel!,
      linkCount: incoming.linkCount,
      blocked: incoming.blocked,
      reverseLinksStale: true,
      factsAtSeq: atSeq,
    },
  };
  delete merged.incomingLinks;
  return merged;
}

/**
 * Media writes can change the attachment count and remove a Markdown
 * reference on a different card without advancing the command cursor or
 * title/time stamp. Keep an open editor mounted for count-only changes.
 */
function reconcileMedia(
  cached: Card,
  incoming: Card | BoardCardSummaryDto,
  atSeq: number,
): Card {
  if (!hasCardDetail(cached) || !sameCardStamp(cached, incoming)) return cached;
  const chars =
    "descriptionChars" in incoming
      ? incoming.descriptionChars
      : incoming.readModel?.descriptionChars;
  if (cached.description?.includes("/attachments/") && chars !== undefined) {
    // SQLite length(TEXT) counts Unicode code points, not UTF-16 units.
    let length = 0;
    for (const _point of cached.description) length++;
    if (length !== chars)
      return "descriptionChars" in incoming
        ? cardFromSummary(incoming, atSeq)
        : incoming;
  }
  if ((cached.attachmentCount ?? 0) === (incoming.attachmentCount ?? 0))
    return cached;
  return { ...cached, attachmentCount: incoming.attachmentCount ?? 0 };
}

/**
 * Build the normalized board from a summary, merging detail the store
 * already has. `previous` keeps an open dialog's full card (and any other
 * loaded detail) alive across a refetch; cards missing from the summary's
 * complete id sets are dropped as deleted.
 */
export function boardFromSummary(
  summary: BoardReadSummaryDto,
  previous?: Board,
): Board {
  const meta = summary.board;
  const pageCards = new Map<string, BoardCardSummaryDto>();
  for (const column of summary.columns) {
    for (const card of column.cards) pageCards.set(card.id, card);
  }
  for (const card of summary.archivedCards) pageCards.set(card.id, card);
  const allIds = new Set<string>([
    ...summary.columns.flatMap((column) => column.cardIds),
    ...summary.archivedCardIds,
  ]);

  const cards: Board["cards"] = {};
  for (const id of allIds) {
    const incoming = pageCards.get(id);
    let existing = previous?.cards[id];
    if (incoming === undefined) {
      if (existing !== undefined) cards[id] = existing;
      continue;
    }
    if (
      existing !== undefined &&
      isOlderCardRead(existing, incoming.updatedAt, summary.atSeq)
    ) {
      cards[id] = existing;
      continue;
    }
    if (localTransport && existing)
      existing = reconcileMedia(existing, incoming, summary.atSeq);
    // Link facts live on the summary and, unlike the card's text, are not
    // stamped onto the target card's `updatedAt`: a foreign link change can
    // arrive with an identical stamp. Never let cached detail freeze them,
    // but never downgrade the open dialog either: merge the facts, keep the
    // body, and mark the reverse rows stale for the next detail read.
    const factsChanged =
      existing?.readModel !== undefined &&
      (existing.readModel.linkCount !== incoming.linkCount ||
        existing.readModel.blocked !== incoming.blocked);
    if (
      existing !== undefined &&
      hasCardDetail(existing) &&
      sameCardStamp(existing, incoming)
    ) {
      // Full-aggregate cards (create/import/legacy) have no readModel but a
      // complete body; keep it rather than returning to a loading skeleton.
      if (existing.readModel === undefined) {
        cards[id] = existing;
        continue;
      }
      if (factsChanged) {
        cards[id] = mergeFreshLinkFacts(existing, incoming, summary.atSeq);
        continue;
      }
      // Same facts at a newer revision: the summary cannot reveal a
      // same-count reverse-set swap, so refresh the rows lazily.
      if (
        existing.readModel.factsAtSeq !== undefined &&
        summary.atSeq > existing.readModel.factsAtSeq &&
        (incoming.linkCount > 0 || incoming.blocked)
      ) {
        cards[id] = markReverseLinksStale(existing);
        continue;
      }
      cards[id] = existing;
      continue;
    }
    cards[id] = cardFromSummary(incoming, summary.atSeq);
  }

  const epics = summary.epics?.length
    ? summary.epics.map(({ progress: _progress, ...epic }) => epic)
    : undefined;
  const board: Board = {
    id: meta.id,
    title: meta.title,
    ...(meta.cardKeyPrefix !== undefined
      ? { cardKeyPrefix: meta.cardKeyPrefix }
      : {}),
    columns: summary.columns.map(toColumn),
    cards,
    labels: summary.labels.map((label) => ({ ...label })),
    ...(epics ? { epics } : {}),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    ...(meta.columnStyle !== undefined
      ? { columnStyle: meta.columnStyle }
      : {}),
    ...(meta.workflow !== undefined ? { workflow: meta.workflow } : {}),
    ...(meta.workflowInvalid === true ? { workflowInvalid: true } : {}),
    ...(meta.agentPolicy !== undefined
      ? { agentPolicy: meta.agentPolicy }
      : {}),
    ...(meta.agentsPausedAt !== undefined
      ? {
          agentsPausedAt: meta.agentsPausedAt,
          ...(meta.agentsPausedBy !== undefined
            ? { agentsPausedBy: meta.agentsPausedBy }
            : {}),
          ...(meta.agentsPauseReason !== undefined
            ? { agentsPauseReason: meta.agentsPauseReason }
            : {}),
        }
      : {}),
    ...(meta.archivedAt !== undefined ? { archivedAt: meta.archivedAt } : {}),
    // Present (even empty) on every read-model board so the reducer can
    // maintain it through archive/unarchive/delete actions.
    archivedCardIds: [...summary.archivedCardIds],
  };
  if (epics) {
    const missing = new Map<string, boolean>();
    const doneColumns = new Set(workflowDoneColumnIds(board));
    for (const column of board.columns) {
      for (const id of column.cardIds) {
        if (!cardById(cards, id)) missing.set(id, doneColumns.has(column.id));
      }
    }
    if (missing.size > 0) {
      const loaded = boardEpicProgress(board);
      const progress = new Map(
        summary.epics.map(({ id, progress }) => {
          const known = loaded.get(id)!;
          return [
            id,
            {
              total: progress.total - known.total,
              done: progress.done - known.done,
              open: progress.open - known.open,
            },
          ] as const;
        }),
      );
      pendingEpicProgress.set(board, { cards: missing, progress });
    }
  }
  return board;
}

function toColumn(column: BoardReadColumnDto): Board["columns"][number] {
  return {
    id: column.id,
    title: column.title,
    cardIds: [...column.cardIds],
    ...(column.wipLimit !== null ? { wipLimit: column.wipLimit } : {}),
    ...(column.accent !== undefined ? { accent: column.accent } : {}),
    createdAt: column.createdAt,
  };
}

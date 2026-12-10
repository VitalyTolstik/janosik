import type {
  Board,
  BoardAction,
  Card,
  CardLink,
  CardLinkType,
} from "@janosik/shared";
import {
  blocksReaches,
  hasLinkedPair,
  isActiveBlocksSource,
  linkedNeighbourIds,
  linkScopeDoneColumnIds,
  workflowDoneColumnIds,
} from "@janosik/shared";

/**
 * Card-link lookups (TASK-46).
 *
 * A `CardLink` row lives on its source card and is directional — "blocks",
 * "relates to" or "duplicates" the target. Views that show the *other*
 * side of a relation ("is blocked by") would otherwise have to scan the
 * whole board per card, so this module builds one index per `board.cards`
 * snapshot and caches it on a `WeakMap`: every consumer — card fronts, the
 * filter, the dialog — shares a single scan per board change, and the
 * cached object keeps a stable identity so memoized card components only
 * re-render when the data they show actually changed.
 *
 * The rules a link must satisfy (known type, one link per pair, acyclic
 * `blocks`) are not here: they live in `@janosik/shared`'s `card-links`
 * module, shared with the reducer and the server's command guards.
 */

/** An incoming link plus the card that holds it. */
export interface IncomingLink {
  fromCardId: string;
  link: CardLink;
}

/** Everything a view needs about one card's relations. */
export interface CardLinkFacts {
  /**
   * Every row stored on the card itself, dangling ones included. The card
   * dialog has to render those: they occupy the card's row cap, so leaving
   * them out would strand a card at "50 links" with nothing on screen to
   * remove (the row renders with a "deleted" tag instead).
   */
  outgoing: CardLink[];
  /** Rows other cards hold towards this one (dangling sources skipped). */
  incoming: IncomingLink[];
  /**
   * Live relations only — outgoing rows whose target still exists, plus
   * incoming ones. This is the card-front badge's number and the `hasLinks`
   * filter's predicate: a row pointing at a deleted card is not a relation
   * the board can show.
   */
  degree: number;
  /**
   * An incoming "blocks" from a live, non-archived card — the red
   * "Blocked" badge. Archived blockers don't count: nothing can progress
   * on an archived card anyway.
   */
  blocked: boolean;
}

/** Per-card facts for the whole board, keyed by card id. */
export interface CardLinkIndex {
  factsOf(cardId: string): CardLinkFacts;
}

const EMPTY_FACTS: CardLinkFacts = {
  outgoing: [],
  incoming: [],
  degree: 0,
  blocked: false,
};

interface FactsDraft {
  outgoing: CardLink[];
  /** How many of `outgoing` still point at a card that exists. */
  liveOutgoing: number;
  incoming: IncomingLink[];
  blocked: boolean;
  /**
   * True when this card's reverse set is complete (full aggregate or a
   * detail read), so `blocked` can be derived from rows instead of seeded
   * from the server's conservative summary fact.
   */
  authoritative: boolean;
}

/** Board fields that decide which `blocks` rows are active. */
export interface CardLinkIndexScope {
  columns: readonly { id: string; cardIds: readonly string[] }[];
  workflow?: Board["workflow"];
}

interface LinkLayout {
  done: Set<string>;
  columnOf: Map<string, string>;
  key: string;
}

const layoutCache = new WeakMap<
  Board["cards"],
  {
    columns: CardLinkIndexScope["columns"] | undefined;
    workflow: Board["workflow"] | undefined;
    layout: LinkLayout;
  }
>();

/**
 * Done membership of every card for a `board.cards` snapshot. The key is
 * part of the index/signature cache so a move into or out of Done (or a
 * fallback change caused by column order) rebuilds the facts even though
 * `board.cards` itself is unchanged. Cached on the same identities so the
 * per-render ask stays O(1) until the cards or the column layout changes.
 */
function linkLayout(
  cards: Board["cards"],
  scope: CardLinkIndexScope | undefined,
): LinkLayout {
  const cached = layoutCache.get(cards);
  if (
    cached !== undefined &&
    cached.columns === scope?.columns &&
    cached.workflow === scope?.workflow
  ) {
    return cached.layout;
  }
  const done = scope
    ? linkScopeDoneColumnIds({
        columns: scope.columns,
        workflow: scope.workflow,
      })
    : new Set<string>();
  const columnOf = new Map<string, string>();
  if (scope) {
    for (const column of scope.columns) {
      for (const cardId of column.cardIds) columnOf.set(cardId, column.id);
    }
  }
  const membership: string[] = [];
  for (const id of Object.keys(cards).sort()) {
    const columnId = columnOf.get(id);
    membership.push(columnId !== undefined && done.has(columnId) ? "1" : "0");
  }
  const layout: LinkLayout = {
    done,
    columnOf,
    key: `${[...done].sort().join(",")}|${membership.join("")}`,
  };
  layoutCache.set(cards, {
    columns: scope?.columns,
    workflow: scope?.workflow,
    layout,
  });
  return layout;
}

const indexCache = new WeakMap<Board["cards"], Map<string, CardLinkIndex>>();

/**
 * The link index of one `board.cards` snapshot — one scan per version,
 * shared by every consumer (WeakMap-cached). Dangling rows stay in
 * `outgoing` (the dialog must be able to remove them) but are excluded from
 * `degree`, `incoming` and `blocked`.
 *
 * The optional scope is the board's columns/workflow. Without it the index
 * knows only about archived sources; with it a source in a Done column is
 * still stored but no longer blocks, exactly like the server read model.
 */
export function cardLinkIndex(
  cards: Board["cards"],
  scope?: CardLinkIndexScope,
): CardLinkIndex {
  const layout = linkLayout(cards, scope);
  const cached = indexCache.get(cards)?.get(layout.key);
  if (cached) return cached;

  const drafts = new Map<string, FactsDraft>();
  const draftOf = (cardId: string): FactsDraft => {
    let draft = drafts.get(cardId);
    if (!draft) {
      draft = {
        outgoing: [],
        liveOutgoing: 0,
        incoming: [],
        blocked: false,
        authoritative: false,
      };
      drafts.set(cardId, draft);
    }
    return draft;
  };
  const incomingIds = new Map<string, Set<string>>();
  const activeIncoming = new Set<string>();
  const addIncoming = (
    cardId: string,
    fromCardId: string,
    link: CardLink,
  ): void => {
    const seen = incomingIds.get(cardId) ?? new Set<string>();
    if (seen.has(link.id)) return;
    seen.add(link.id);
    incomingIds.set(cardId, seen);
    draftOf(cardId).incoming.push({ fromCardId, link });
  };

  // A source is live unless it is archived or sits in a Done column. The
  // shared helper is the same rule the reducer, MCP and server use.
  const activeScope = scope
    ? {
        cards,
        columns: scope.columns,
        workflow: scope.workflow,
        columnByCard: layout.columnOf,
      }
    : undefined;
  const sourceIsActive = (card: Card): boolean => {
    if (card.archivedAt !== undefined) return false;
    if (activeScope === undefined) return true;
    return isActiveBlocksSource(activeScope, card.id, layout.done);
  };

  // TASK-200.9 summary cards carry the server's complete relation count and
  // blocked flag instead of their link rows. Seed those, then still collect
  // every row a fully loaded card contributes — the count is not summed from
  // the partial rows.
  const readModelCards = new Set<string>();
  const hasReadModels = Object.values(cards).some(
    (card) => card.readModel !== undefined,
  );
  for (const card of Object.values(cards)) {
    const readModel = card.readModel;
    if (readModel === undefined) {
      draftOf(card.id).authoritative = !hasReadModels;
      continue;
    }
    readModelCards.add(card.id);
    const draft = draftOf(card.id);
    draft.liveOutgoing = readModel.linkCount;
    draft.blocked = readModel.blocked;
    // Reverse rows that may be stale cannot prove the absence of a blocker;
    // keep the server fact authoritative until the detail refetch lands.
    draft.authoritative =
      readModel.detailLoaded === true && readModel.reverseLinksStale !== true;
  }

  for (const card of Object.values(cards)) {
    // Detail carries its own reverse side because a summary-only board has
    // no rows on the source cards. Merge it before the outgoing scan; the
    // dedupe map keeps a fully loaded source from adding the same row twice.
    for (const incoming of card.incomingLinks ?? []) {
      addIncoming(card.id, incoming.fromCardId, {
        id: incoming.id,
        type: incoming.type,
        targetCardId: card.id,
      });
      if (incoming.type !== "blocks" || incoming.fromArchived) continue;
      const source = cards[incoming.fromCardId];
      const active =
        source !== undefined
          ? sourceIsActive(source)
          : incoming.fromDone !== true;
      if (active) activeIncoming.add(card.id);
    }
    for (const link of card.links ?? []) {
      // The outgoing side is stored on the card itself — kept whether or
      // not the target survives, so the dialog can offer to remove it.
      const draft = draftOf(card.id);
      draft.outgoing.push(link);
      const target = cards[link.targetCardId];
      if (!target || target.id === card.id) continue;
      // A summary/detail card carries the server's complete degree already;
      // its loaded rows only populate `outgoing`/`incoming` for the UI.
      if (!readModelCards.has(card.id)) draft.liveOutgoing += 1;
      addIncoming(target.id, card.id, link);
      if (link.type === "blocks" && sourceIsActive(card)) {
        activeIncoming.add(target.id);
      }
    }
  }

  const facts = new Map<string, CardLinkFacts>();
  for (const [cardId, draft] of drafts) {
    facts.set(cardId, {
      outgoing: draft.outgoing,
      incoming: draft.incoming,
      degree: readModelCards.has(cardId)
        ? draft.liveOutgoing
        : draft.liveOutgoing + draft.incoming.length,
      blocked: draft.authoritative
        ? activeIncoming.has(cardId)
        : draft.blocked || activeIncoming.has(cardId),
    });
  }

  const index: CardLinkIndex = {
    factsOf: (cardId: string) => facts.get(cardId) ?? EMPTY_FACTS,
  };
  let cache = indexCache.get(cards);
  if (cache === undefined) {
    cache = new Map();
    indexCache.set(cards, cache);
  }
  cache.set(layout.key, index);
  return index;
}

const signatureCache = new WeakMap<Board["cards"], Map<string, string>>();

/**
 * A change signature of everything the link facts derive from: each card's
 * link rows, its archived flag (an archived blocker stops counting), its
 * Done membership (a Done blocker stops counting too) and the card id set
 * (a deletion dangles rows). Ordinary edits — a title, a description, a due
 * date — leave it untouched, so callers can hold one index object stable
 * across them and memoized card fronts keep their render isolation
 * (TASK-21.4.1).
 *
 * Cached per `board.cards` snapshot keyed by the Done layout (TASK-150, C7):
 * building it sorts every id and concatenates every link row, and callers
 * ask on every render. The WeakMap makes repeat asks O(1) while a new
 * snapshot or a Done change starts a fresh entry.
 */
export function linkSignature(
  cards: Board["cards"],
  scope?: CardLinkIndexScope,
): string {
  const layout = linkLayout(cards, scope);
  const cached = signatureCache.get(cards)?.get(layout.key);
  if (cached !== undefined) return cached;

  let signature = "";
  for (const id of Object.keys(cards).sort()) {
    const card = cards[id];
    const done = layout.done.has(layout.columnOf.get(id) ?? "");
    signature += `${id}${card.archivedAt !== undefined ? "!" : ""}${done ? "@" : ""}`;
    if (card.readModel !== undefined) {
      signature += `#${card.readModel.linkCount}:${card.readModel.blocked ? 1 : 0}`;
    }
    for (const link of card.links ?? []) {
      signature += `|${link.id}:${link.type}:${link.targetCardId}`;
    }
    for (const link of card.incomingLinks ?? []) {
      signature += `^${link.id}:${link.type}:${link.fromCardId}:${link.fromArchived ? 1 : 0}:${link.fromDone ? 1 : 0}`;
    }
    signature += ";";
  }
  let cache = signatureCache.get(cards);
  if (cache === undefined) {
    cache = new Map();
    signatureCache.set(cards, cache);
  }
  cache.set(layout.key, signature);
  return signature;
}

/**
 * Can this command change which `blocks` rows are active, in a way the
 * local reducer may not be able to settle from loaded rows alone? The
 * caller refetches one board summary after the command commits so a summary
 * target (whose source rows are not loaded) gets the server's fresh
 * `blocked` fact. `board` is the state after the action.
 */
export function affectsBlockedFacts(
  board: Board,
  action: BoardAction,
): boolean {
  switch (action.type) {
    case "MOVE_CARD": {
      const done = new Set(workflowDoneColumnIds(board));
      return done.has(action.fromColumnId) !== done.has(action.toColumnId);
    }
    case "ADD_COLUMN":
    case "DELETE_COLUMN":
    case "MOVE_COLUMN":
    case "DUPLICATE_COLUMN":
    case "RESTORE_COLUMN":
    case "SET_BOARD_WORKFLOW":
    case "DELETE_CARD":
    case "ARCHIVE_CARD":
    case "UNARCHIVE_CARD":
    case "ARCHIVE_COLUMN_CARDS":
    case "RESTORE_CARD":
    case "RESTORE_COLUMN_CARDS":
      return true;
    default:
      return false;
  }
}

/**
 * Would adding a `blocks` edge `fromCardId → targetCardId` close a
 * circular dependency? Runs the reducer's own DFS (`blocksReaches`, shared),
 * so the UI can refuse with a toast instead of dispatching a silent no-op.
 */
export function wouldCreateCycle(
  cards: Board["cards"],
  fromCardId: string,
  targetCardId: string,
): boolean {
  if (fromCardId === targetCardId) return true;
  return blocksReaches(cards, targetCardId, fromCardId);
}

/** Is the unordered pair {a, b} already linked in any direction/type? */
export function isPairLinked(
  cards: Board["cards"],
  a: string,
  b: string,
): boolean {
  return hasLinkedPair(cards, a, b);
}

/**
 * Suggestions for the link autocomplete: non-archived cards whose title
 * matches the query (case-insensitive substring), self and already-linked
 * pairs excluded. Cheapest-first ordering: title match start > earlier
 * creation, so the list is stable while typing.
 *
 * The already-linked test reads a neighbour set built in **one** pass over
 * the board. Asking `isPairLinked` per candidate instead made the function
 * quadratic, and it runs in the render phase on every keystroke: measured
 * at 65 ms on a 1 000-card board and 621 ms on 3 000 for a broad query.
 */
export function suggestLinkTargets(
  cards: Board["cards"],
  cardId: string,
  query: string,
  limit = 8,
): Card[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const linked = linkedNeighbourIds(cards, cardId);
  const matches: Card[] = [];
  for (const card of Object.values(cards)) {
    if (card.id === cardId) continue;
    if (card.archivedAt !== undefined) continue;
    if (
      card.issueKey?.toLowerCase() !== needle &&
      !card.title.toLowerCase().includes(needle)
    )
      continue;
    if (linked.has(card.id)) continue;
    matches.push(card);
  }
  matches.sort((a, b) => {
    const exactKeyOrder =
      Number(b.issueKey?.toLowerCase() === needle) -
      Number(a.issueKey?.toLowerCase() === needle);
    if (exactKeyOrder !== 0) return exactKeyOrder;
    const aStarts = a.title.toLowerCase().startsWith(needle) ? 0 : 1;
    const bStarts = b.title.toLowerCase().startsWith(needle) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    return a.createdAt - b.createdAt;
  });
  return matches.slice(0, limit);
}

/**
 * How the card being edited phrases a link of `type` — and which command
 * realizes it. Jira's five options map onto three stored types: choosing
 * "is blocked by X" stores a "blocks" row on X pointing back at this card.
 */
export const LINK_TYPE_OPTIONS: {
  /** Key into the i18n catalog (`card.links.type.*`). */
  option: "blocks" | "blockedBy" | "relatesTo" | "duplicates" | "duplicatedBy";
  /** The wire type of the row this option creates. */
  linkType: CardLinkType;
  /** Whose card holds the row: the card being edited or the target's. */
  holder: "source" | "target";
}[] = [
  { option: "relatesTo", linkType: "relates_to", holder: "source" },
  { option: "blocks", linkType: "blocks", holder: "source" },
  { option: "blockedBy", linkType: "blocks", holder: "target" },
  { option: "duplicates", linkType: "duplicates", holder: "source" },
  { option: "duplicatedBy", linkType: "duplicates", holder: "target" },
];

/** One navigable linked-card row, shared by the dialog and the popover. */
export interface LinkRow {
  linkId: string;
  /** The other end of the relation — where a click navigates. */
  targetCardId: string;
  type: CardLinkType;
  /** Target title, or the localized "Deleted card" for a dangling row. */
  title: string;
  /** False for a row whose target card no longer exists. */
  live: boolean;
}

/** Row group keyed by how the relation reads from the card. */
export type LinkGroupKey =
  | "blocks"
  | "blockedBy"
  | "relatesTo"
  | "duplicates"
  | "duplicatedBy"
  | "dangling";

/** Every id the summary places on the board, even when no body is paged in. */
export function boardCardIds(
  board: Pick<Board, "columns"> & Partial<Pick<Board, "archivedCardIds">>,
): Set<string> {
  const ids = new Set<string>();
  for (const column of board.columns) {
    for (const id of column.cardIds) ids.add(id);
  }
  for (const id of board.archivedCardIds ?? []) ids.add(id);
  return ids;
}

/**
 * A card's relations grouped the way they read from *this* card (the same
 * order the card dialog lists them in). Typed groups hold only live rows;
 * rows pointing at a deleted card land in the tail `dangling` group with
 * their "Deleted card" title — they still occupy the card's link cap, so
 * every view that lists relations must render them. On a paged board a
 * target may simply not have its body loaded: `knownCardIds` keeps such a
 * row navigable and labels it "not loaded" instead of "deleted".
 */
export function linkRowGroups(
  cards: Board["cards"],
  facts: CardLinkFacts,
  deletedCardTitle: string,
  options?: {
    knownCardIds?: ReadonlySet<string>;
    notLoadedTitle?: string;
  },
): { key: LinkGroupKey; rows: LinkRow[] }[] {
  const known = options?.knownCardIds;
  const notLoadedTitle = options?.notLoadedTitle ?? deletedCardTitle;
  const exists = (id: string) => id in cards || known?.has(id) === true;
  const titleOf = (id: string) => cards[id]?.title ?? notLoadedTitle;
  const outOf = (type: CardLinkType): LinkRow[] =>
    facts.outgoing
      .filter((link) => link.type === type && exists(link.targetCardId))
      .map((link) => ({
        linkId: link.id,
        targetCardId: link.targetCardId,
        type,
        title: titleOf(link.targetCardId),
        live: true,
      }));
  const inOf = (type: CardLinkType): LinkRow[] =>
    facts.incoming
      .filter((entry) => entry.link.type === type)
      .map((entry) => ({
        linkId: entry.link.id,
        targetCardId: entry.fromCardId,
        type: entry.link.type,
        title: titleOf(entry.fromCardId),
        live: true,
      }));
  const dangling = (): LinkRow[] =>
    facts.outgoing
      .filter((link) => !exists(link.targetCardId))
      .map((link) => ({
        linkId: link.id,
        targetCardId: link.targetCardId,
        type: link.type,
        title: deletedCardTitle,
        live: false,
      }));
  const build = (key: LinkGroupKey, rows: LinkRow[]) =>
    rows.length === 0
      ? null
      : { key, rows: rows.sort((a, b) => a.title.localeCompare(b.title)) };
  return [
    build("blocks", outOf("blocks")),
    build("blockedBy", inOf("blocks")),
    build("relatesTo", [...outOf("relates_to"), ...inOf("relates_to")]),
    build("duplicates", outOf("duplicates")),
    build("duplicatedBy", inOf("duplicates")),
    build("dangling", dangling()),
  ].filter((group) => group !== null);
}

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BOARD_TEMPLATE_IDS,
  LABEL_COLORS,
  COVER_COLORS,
} from "@janosik/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { sdkFixture } from "./server-journal.fixture.js";
import {
  afterAll,
  beforeAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { DEFAULT_TOOLSETS, TOOLSETS, type Config } from "./config.js";
import { createServer } from "./server.js";

/**
 * End-to-end tool tests over an in-memory MCP transport with a stubbed Janosik
 * API: registration, the read path, a write command's wire shape, and the
 * error mapping — the same wiring a real client sees, minus the network.
 */

interface Call {
  path: string;
  method: string;
  body: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}

let calls: Call[];

function respond(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Request-Id": crypto.randomUUID(),
      ...headers,
    },
  });
}

/** Mutable fake state: the board's seq and how many 409s to answer first. */
let boardSeq: number;
let boardCardOrder: string[];
let boardRevision: number;
let aggregateEtag: string | null;
let changeRevisionOnCardPage: boolean;
let issuedCardNumber: number;
let staleWrites: number;
let rejectDueDateWrite: boolean;
let commandPayload: string;
let cardOverrides: Record<string, unknown>;
let searchFailure: number | null;
let legacySearchOnly: boolean;
let archivedBoard: boolean;
let boardWorkflow: unknown;
let boardEpics: unknown[];
let boardLabels: Array<{ id: string; name: string; color: string }>;
let extraBoardColumnIds: string[];
let todoWipLimit: number | undefined;
let approvalStatus:
  "pending" | "approved" | "rejected" | "expired" | "cancelled" | "consumed";
/** Command action type that answers 409 approval_required without a header. */
let approvalRequiredFor: string | null;
/** Older-server simulation: the ready endpoints answer 404. */
let readyEndpointMissing: boolean;
/** Pre-200.7 server simulation: card context/intent routes answer 404. */
let intentEndpointMissing: boolean;
/** Make the first move conflict also change the destination to Done. */
let doneAfterMoveConflict: boolean;
/** Transient fetch failures before the next ready request succeeds. */
let readyNetworkFailures: number;
/** 503 ready_poll_capacity answers before the next ready request succeeds. */
let readyCapacityFailures: number;
/** 429 rate_limited answers before the next list snapshot succeeds. */
let readyRateLimitFailures: number;
/** Older-server simulation: the read-model endpoints answer 404. */
let readModelMissing: boolean;

function board(cards: Record<string, unknown> = {}) {
  return {
    id: "b1",
    title: "Alpha",
    columns: [
      {
        id: "col1",
        title: "Todo",
        cardIds: boardCardOrder,
        wipLimit: todoWipLimit,
        createdAt: 1,
      },
      { id: "col2", title: "Done", cardIds: [] as string[], createdAt: 1 },
      ...extraBoardColumnIds.map((id) => ({
        id,
        title: id,
        cardIds: [] as string[],
        createdAt: 1,
      })),
    ],
    cards: {
      k1: {
        id: "k1",
        title: "First",
        description: "original",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
      k2: {
        id: "k2",
        title: "Widget task",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
        checklists: [
          {
            id: "cl1",
            title: "DoD",
            items: [
              { id: "i1", text: "run the widget migration", done: false },
            ],
          },
        ],
      },
      k3: {
        id: "k3",
        title: "Contract card",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
        checklists: [
          {
            id: "cl3",
            title: "Definition of Done",
            items: [{ id: "i3", text: "ship it", done: false }],
          },
        ],
      },
      k4: {
        id: "k4",
        title: "Done contract",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
        checklists: [
          {
            id: "cl4",
            title: "Definition of Done",
            items: [{ id: "i4", text: "ship it", done: true }],
          },
        ],
      },
      k9: {
        id: "k9",
        title: "Zebrafish",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
        archivedAt: 5,
      },
      ...cards,
    },
    labels: boardLabels,
    createdAt: 1,
    updatedAt: 1,
    ...(boardWorkflow ? { workflow: boardWorkflow } : {}),
    ...(boardEpics.length ? { epics: boardEpics } : {}),
  };
}

/** TASK-200.7 fake card context: one card, column names and done columns. */
function cardContext(cardId: string) {
  const snapshot = board(cardOverrides);
  const card = snapshot.cards[cardId as keyof typeof snapshot.cards] as
    Record<string, unknown> | undefined;
  const column =
    snapshot.columns.find((entry) => entry.cardIds.includes(cardId)) ?? null;
  const configured = (boardWorkflow as { doneColumnIds?: string[] } | null)
    ?.doneColumnIds;
  const doneColumnIds =
    configured && configured.length > 0
      ? configured
      : snapshot.columns.length > 0
        ? [snapshot.columns[snapshot.columns.length - 1]!.id]
        : [];
  return {
    boardId: "b1",
    card: card ?? null,
    columnId: column?.id ?? null,
    cardIndex: column ? column.cardIds.indexOf(cardId) : null,
    columns: snapshot.columns.map((entry) => ({
      id: entry.id,
      title: entry.title,
    })),
    doneColumnIds,
    ...(boardWorkflow ? { workflow: boardWorkflow } : {}),
    seq: boardSeq,
    versions: {
      "board:b1": 2,
      [`card:${cardId}`]: boardSeq,
      ...(column ? { [`column:${column.id}`]: 1 } : {}),
    },
  };
}

interface FakeReadyCard {
  id: string;
  title: string;
  priority?: string;
  claimedBy?: string;
  leaseUntil?: number;
  version?: number;
  description?: string;
  archivedAt?: number;
  assigneeId?: string;
  links?: Array<{ type: string; targetCardId: string }>;
}

interface FakeBoard {
  id: string;
  title: string;
  archivedAt?: number;
  columns: Array<{
    id: string;
    title: string;
    cardIds: string[];
    createdAt: number;
  }>;
  cards: Record<string, FakeReadyCard>;
  labels: unknown[];
  createdAt: number;
  updatedAt: number;
  workflow?: unknown;
}

/** The synthetic board a ready request targets, or null for an unknown id. */
function readyBoardSnapshot(boardId: string): FakeBoard | null {
  if (boardId === "b1") {
    return {
      ...(board(cardOverrides) as unknown as FakeBoard),
      ...(archivedBoard ? { archivedAt: 5 } : {}),
    };
  }
  if (boardId === "b3") {
    return {
      id: "b3",
      title: "Empty",
      columns: [{ id: "col1", title: "Backlog", cardIds: [], createdAt: 1 }],
      cards: {},
      labels: [],
      createdAt: 1,
      updatedAt: 1,
    };
  }
  return null;
}

function priorityRank(priority: unknown): number {
  return ["blocker", "highest", "high", "medium", "low", "lowest"].indexOf(
    typeof priority === "string" ? priority : "medium",
  );
}

/** A ready summary in the real endpoint's shape, for the fake API. */
function readySummary(boardId: string, limit: number) {
  const snapshot = readyBoardSnapshot(boardId)!;
  const archived = snapshot.archivedAt !== undefined;
  const cards = archived
    ? []
    : (() => {
        const initial = (boardWorkflow as { initialColumnId?: string } | null)
          ?.initialColumnId;
        const column =
          snapshot.columns.find((entry) => entry.id === initial) ??
          snapshot.columns[0];
        if (!column) return [];
        const blocked = new Set<string>();
        for (const card of Object.values(snapshot.cards)) {
          if (card.archivedAt !== undefined) continue;
          for (const link of card.links ?? []) {
            if (link.type === "blocks") blocked.add(link.targetCardId);
          }
        }
        const now = Date.now();
        return column.cardIds
          .map((id) => snapshot.cards[id])
          .filter((card): card is FakeReadyCard => card !== undefined)
          .filter((card) => {
            if (card.archivedAt !== undefined) return false;
            if (card.assigneeId !== undefined) return false;
            if (card.claimedBy !== undefined && (card.leaseUntil ?? 0) > now) {
              return false;
            }
            return !blocked.has(card.id);
          })
          .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority))
          .slice(0, limit)
          .map((card) => ({
            id: card.id,
            title: card.title,
            boardId,
            boardTitle: snapshot.title,
            columnId: column.id,
            columnTitle: column.title,
            priority: card.priority ?? "medium",
            claimedBy: card.claimedBy ?? null,
            leaseUntil: card.leaseUntil ?? null,
            version: card.version ?? 0,
            descriptionChars: card.description?.length ?? 0,
          }));
      })();
  return {
    boardId,
    boardTitle: snapshot.title,
    archived,
    seq: boardSeq,
    limit,
    cards,
  };
}

/** A 204 long-poll timeout, after a short simulated hold. */
function timeoutResponse(waitMs: number): Promise<Response> {
  return new Promise((resolve) => {
    setTimeout(
      () => resolve(new Response(null, { status: 204 })),
      Math.min(waitMs, 25),
    );
  });
}

interface FakeReadCard {
  issueKey?: string;
  id: string;
  title: string;
  epicId?: string;
  labelIds?: string[];
  priority?: string;
  assigneeId?: string;
  claimedBy?: string;
  leaseUntil?: number;
  dueDate?: number;
  description?: string;
  checklists?: Array<{ items: Array<{ done: boolean; text?: string }> }>;
  links?: Array<{ type: string }>;
  archivedAt?: number;
  archivedFromColumnId?: string;
  createdAt?: number;
  updatedAt?: number;
}

interface FakeReadBoard {
  id: string;
  title: string;
  columns: Array<{
    id: string;
    title: string;
    cardIds: string[];
    wipLimit?: number | null;
    createdAt: number;
  }>;
  cards: Record<string, FakeReadCard>;
  labels: unknown[];
  epics?: unknown[];
  createdAt: number;
  updatedAt: number;
  workflow?: unknown;
}

/** The synthetic board behind the read-model endpoints, or null. */
function readModelBoard(boardId: string): FakeReadBoard | null {
  if (boardId === "b1") {
    return board(cardOverrides) as unknown as FakeReadBoard;
  }
  if (boardId === "b2") {
    const cards: Record<string, FakeReadCard> = {};
    for (let i = 0; i < 200; i += 1) {
      cards[`c${i}`] = {
        id: `c${i}`,
        title: "x".repeat(150),
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      };
    }
    return {
      id: "b2",
      title: "Big",
      columns: [
        {
          id: "col1",
          title: "Todo",
          cardIds: Object.keys(cards),
          createdAt: 1,
        },
      ],
      cards,
      labels: [],
      createdAt: 1,
      updatedAt: 1,
    };
  }
  if (boardId === "b3") {
    return {
      id: "b3",
      title: "Empty",
      columns: [{ id: "col1", title: "Backlog", cardIds: [], createdAt: 1 }],
      cards: {},
      labels: [],
      createdAt: 1,
      updatedAt: 1,
    };
  }
  if (boardId === "b4") {
    // Heavy cards: a full page of them exceeds the 25k budget, so the reader
    // must halve the page and still traverse every card exactly once.
    const cards: Record<string, FakeReadCard> = {};
    for (let i = 0; i < 60; i += 1) {
      cards[`h${i}`] = {
        id: `h${i}`,
        title: `Heavy card ${i}`,
        labelIds: [],
        description: "d".repeat(1100),
        createdAt: 1,
        updatedAt: 1,
      };
    }
    return {
      id: "b4",
      title: "Heavy",
      columns: [
        {
          id: "col1",
          title: "Todo",
          cardIds: Object.keys(cards),
          createdAt: 1,
        },
      ],
      cards,
      labels: [],
      createdAt: 1,
      updatedAt: 1,
    };
  }
  return null;
}

/** One list-facing card in the read model's shape. */
function readModelCard(card: FakeReadCard, columnId: string) {
  let done = 0;
  let total = 0;
  for (const list of card.checklists ?? []) {
    for (const item of list.items) {
      total += 1;
      if (item.done) done += 1;
    }
  }
  return {
    id: card.id,
    title: card.title,
    ...(card.issueKey !== undefined ? { issueKey: card.issueKey } : {}),
    columnId,
    position: 0,
    version: 1,
    descriptionChars: card.description?.length ?? 0,
    checklistItemCount: total,
    checklistDoneCount: done,
    linkCount: card.links?.length ?? 0,
    blocked: false,
    labelIds: card.labelIds ?? [],
    ...(card.epicId !== undefined ? { epicId: card.epicId } : {}),
    ...(card.priority !== undefined ? { priority: card.priority } : {}),
    ...(card.assigneeId !== undefined ? { assigneeId: card.assigneeId } : {}),
    ...(card.claimedBy !== undefined ? { claimedBy: card.claimedBy } : {}),
    ...(card.leaseUntil !== undefined ? { leaseUntil: card.leaseUntil } : {}),
    ...(card.dueDate !== undefined ? { dueDate: card.dueDate } : {}),
    ...(card.archivedAt !== undefined
      ? {
          archivedAt: card.archivedAt,
          archivedFromColumnId: card.archivedFromColumnId ?? columnId,
        }
      : {}),
    createdAt: card.createdAt ?? 1,
    updatedAt: card.updatedAt ?? 1,
  };
}

/** A bounded page over a complete id list; the cursor is a plain offset. */
function readModelSlice(ids: string[], searchParams: URLSearchParams) {
  const raw = searchParams.get("cursor");
  const offset =
    raw === null ? 0 : Number(/^off:(\d+)$/.exec(raw)?.[1] ?? Number.NaN);
  const limit = Math.min(
    Math.max(Number(searchParams.get("limit") ?? 50), 1),
    100,
  );
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  const page = ids.slice(offset, offset + limit);
  const next =
    offset + page.length < ids.length ? `off:${offset + page.length}` : null;
  return { page, next, total: ids.length, limit };
}

/** `GET /boards/:id/summary?limit=` in the server read model's shape. */
function readModelSummary(snapshot: FakeReadBoard, limit: number) {
  const cards = Object.values(snapshot.cards);
  const archivedIds = cards
    .filter((card) => card.archivedAt !== undefined)
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
    .map((card) => card.id);
  const archivedByColumn = new Map<string, number>();
  for (const card of cards) {
    if (card.archivedAt === undefined) continue;
    const columnId = card.archivedFromColumnId ?? snapshot.columns[0]?.id ?? "";
    archivedByColumn.set(columnId, (archivedByColumn.get(columnId) ?? 0) + 1);
  }
  const columns = snapshot.columns.map((column) => {
    const active = column.cardIds.filter(
      (id) => snapshot.cards[id]?.archivedAt === undefined,
    );
    const page = active.slice(0, limit);
    const next = active.length > page.length ? `off:${page.length}` : null;
    return {
      id: column.id,
      title: column.title,
      count: active.length,
      archivedCount: archivedByColumn.get(column.id) ?? 0,
      wipLimit: column.wipLimit ?? null,
      createdAt: column.createdAt,
      cardIds: active,
      cards: page.map((id) => readModelCard(snapshot.cards[id]!, column.id)),
      nextCursor: next,
      hasMore: next !== null,
    };
  });
  const archivedPage = archivedIds.slice(0, limit);
  return {
    board: {
      id: snapshot.id,
      title: snapshot.title,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt,
      role: "ADMIN",
      ...(snapshot.workflow !== undefined
        ? { workflow: snapshot.workflow }
        : {}),
    },
    columns,
    labels: snapshot.labels,
    epics: snapshot.epics ?? [],
    limits: { cardsPerColumn: 2000, columns: 20 },
    archivedCardIds: archivedIds,
    archivedCards: archivedPage.map((id) =>
      readModelCard(snapshot.cards[id]!, ""),
    ),
    archivedNextCursor:
      archivedPage.length < archivedIds.length
        ? `off:${archivedPage.length}`
        : null,
    firstPageLimit: limit,
    seq: boardSeq,
    atSeq: boardSeq,
    aggregateRevision: boardRevision,
    readModel: 1,
  };
}

/** `GET /boards/:id/cards?…` — a column/archive page or a detail batch. */
function readModelPage(snapshot: FakeReadBoard, searchParams: URLSearchParams) {
  const ids = searchParams.get("ids");
  if (ids !== null) {
    const byId = new Map(Object.values(snapshot.cards).map((c) => [c.id, c]));
    const columnOf = new Map<string, string>();
    for (const column of snapshot.columns) {
      for (const id of column.cardIds) columnOf.set(id, column.id);
    }
    const cards = ids.split(",").flatMap((id) => {
      const card = byId.get(id);
      if (card === undefined) return [];
      const columnId = card.archivedFromColumnId ?? columnOf.get(id) ?? "";
      return [
        {
          boardId: snapshot.id,
          columnId,
          card: {
            ...card,
            labelIds: card.labelIds ?? [],
            createdAt: card.createdAt ?? 1,
            updatedAt: card.updatedAt ?? 1,
          },
          version: 1,
          linkCount: card.links?.length ?? 0,
          blocked: false,
          incomingLinks: [],
          seq: boardSeq,
          atSeq: boardSeq,
          aggregateRevision: boardRevision,
        },
      ];
    });
    return {
      boardId: snapshot.id,
      cards,
      seq: boardSeq,
      atSeq: boardSeq,
      aggregateRevision: boardRevision,
    };
  }

  const archived = searchParams.get("archived") === "1";
  if (!archived && searchParams.get("columnId") === null) return null;
  const columnId = searchParams.get("columnId");
  let scope: FakeReadCard[];
  const scopeColumn = columnId;
  if (archived) {
    scope = Object.values(snapshot.cards)
      .filter((card) => card.archivedAt !== undefined)
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
  } else {
    const column = snapshot.columns.find((entry) => entry.id === columnId);
    if (column === undefined) return null;
    scope = column.cardIds.flatMap((id) => {
      const card = snapshot.cards[id];
      return card === undefined || card.archivedAt !== undefined ? [] : [card];
    });
  }
  const slice = readModelSlice(
    scope.map((card) => card.id),
    searchParams,
  );
  if (slice === null) return null;
  return {
    boardId: snapshot.id,
    columnId: scopeColumn ?? null,
    archived,
    cards: slice.page.map((id) =>
      readModelCard(
        snapshot.cards[id]!,
        archived
          ? (snapshot.cards[id]!.archivedFromColumnId ?? "")
          : (scopeColumn ?? ""),
      ),
    ),
    nextCursor: slice.next,
    hasMore: slice.next !== null,
    total: slice.total,
    seq: boardSeq,
    atSeq: boardSeq,
    aggregateRevision: boardRevision,
  };
}

async function fakeApi(
  path: string,
  method: string,
  body: unknown,
  searchParams: URLSearchParams,
  headers: Record<string, string>,
): Promise<Response> {
  if (path === "/agent-diagnostics/logs") {
    return respond({
      records: [
        {
          time: 1,
          source: "mcp",
          event: "upstream_response",
          status: 200,
          requestId: "own-code",
        },
      ],
      ...(!searchParams.has("cursor") ? { nextCursor: "a".repeat(66) } : {}),
    });
  }
  const readyMatch = /^\/boards\/([^/]+)\/ready$/.exec(path);
  if (readyMatch && method === "GET") {
    if (readyEndpointMissing) return respond({ message: "not found" }, 404);
    if (readyCapacityFailures > 0) {
      readyCapacityFailures -= 1;
      return respond(
        {
          message: "Too many held ready polls; retry shortly",
          code: "ready_poll_capacity",
          retryable: true,
          retryAfter: 0,
        },
        503,
        { "Retry-After": "0" },
      );
    }
    if (readyRateLimitFailures > 0) {
      readyRateLimitFailures -= 1;
      return respond(
        {
          message: "Too many requests",
          code: "rate_limited",
          retryable: true,
          retryAfter: 0,
        },
        429,
        { "Retry-After": "0" },
      );
    }
    const boardId = readyMatch[1]!;
    if (boardId !== "b1" && boardId !== "b3") {
      return respond({ message: "not found" }, 404);
    }
    const limit = Number(searchParams.get("limit") ?? 30);
    const wait = Number(searchParams.get("wait") ?? 0);
    const since = searchParams.get("since");
    const summary = readySummary(boardId, limit);
    if (
      wait > 0 &&
      summary.cards.length === 0 &&
      !summary.archived &&
      (since === null || Number(since) === boardSeq)
    ) {
      return timeoutResponse(wait);
    }
    return respond(summary);
  }
  if (path === "/boards/ready" && method === "GET") {
    if (readyEndpointMissing) return respond({ message: "not found" }, 404);
    if (readyCapacityFailures > 0) {
      readyCapacityFailures -= 1;
      return respond(
        {
          message: "Too many held ready polls; retry shortly",
          code: "ready_poll_capacity",
          retryable: true,
          retryAfter: 0,
        },
        503,
        { "Retry-After": "0" },
      );
    }
    if (readyRateLimitFailures > 0) {
      readyRateLimitFailures -= 1;
      return respond(
        {
          message: "Too many requests",
          code: "rate_limited",
          retryable: true,
          retryAfter: 0,
        },
        429,
        { "Retry-After": "0" },
      );
    }
    const limit = Number(searchParams.get("limit") ?? 30);
    const summary = readySummary("b1", limit);
    return respond({
      boards: [
        {
          id: "b1",
          title: "Alpha",
          archived: summary.archived,
          seq: boardSeq,
        },
      ],
      limit,
      cards: summary.cards,
    });
  }
  if (path === "/boards" && method === "GET") {
    return respond([
      {
        id: "b1",
        title: "Alpha",
        counters: { cards: 1, columns: 2 },
        role: "ADMIN",
      },
    ]);
  }
  if (path === "/boards" && method === "POST") {
    const title = (body as { title?: string } | undefined)?.title ?? "New";
    return respond(
      {
        id: "b-new",
        title,
        columns: [],
        cards: {},
        labels: [],
        createdAt: 1,
        updatedAt: 1,
      },
      201,
    );
  }
  if (path === "/boards/import" && method === "POST") {
    return respond(
      [
        {
          id: "b-import",
          title: "Imported",
          columns: [],
          cards: {},
          labels: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      201,
    );
  }
  if (path === "/boards/b1/shares/snapshot-1/refresh" && method === "POST") {
    if (headers["X-Approval-Id"] !== "apr-1") {
      return respond(
        {
          code: "approval_required",
          approvalId: "apr-1",
          action: "share.update",
        },
        409,
      );
    }
    if (approvalStatus === "consumed") {
      return respond({ code: "approval_consumed" }, 409);
    }
    approvalStatus = "consumed";
    return respond({ id: "snapshot-1", mode: "snapshot" }, 201);
  }
  if (path === "/boards/b1/shares" && method === "POST") {
    return respond(
      {
        id: "share-1",
        token: "share-token",
        boardId: "b1",
        boardTitle: "Alpha",
        mode: "live",
        title: null,
        includeComments: true,
        includeAttachments: false,
        expiresAt: null,
        revokedAt: null,
        views: 0,
        lastViewedAt: null,
        createdAt: 1,
        createdBy: "u1",
      },
      201,
    );
  }
  if (path === "/boards/b1" && method === "GET") {
    const snapshot = board(cardOverrides);
    return respond(
      { ...snapshot, ...(archivedBoard ? { archivedAt: 5 } : {}) },
      200,
      {
        "X-Board-Seq": String(boardSeq),
        ...(aggregateEtag ? { ETag: aggregateEtag } : {}),
      },
    );
  }
  if (path === "/boards/b1/export" && method === "GET") {
    return respond({ formatVersion: 1, boards: [board()] });
  }
  const summaryMatch = /^\/boards\/([^/]+)\/summary$/.exec(path);
  if (summaryMatch && method === "GET") {
    if (summaryMatch[1] === "denied")
      return respond({ code: "forbidden" }, 403);
    if (readModelMissing)
      return respond({ message: `Cannot GET /api/v1${path}` }, 404);
    const snapshot = readModelBoard(summaryMatch[1]!);
    if (snapshot === null) return respond({ message: "not found" }, 404);
    return respond(
      readModelSummary(
        snapshot,
        Math.min(Math.max(Number(searchParams.get("limit") ?? 50), 1), 100),
      ),
    );
  }
  const cardsPageMatch = /^\/boards\/([^/]+)\/cards$/.exec(path);
  if (cardsPageMatch && method === "GET") {
    if (changeRevisionOnCardPage) boardRevision += 1;
    if (readModelMissing) return respond({ message: "not found" }, 404);
    const snapshot = readModelBoard(cardsPageMatch[1]!);
    if (snapshot === null) return respond({ message: "not found" }, 404);
    const page = readModelPage(snapshot, searchParams);
    if (page === null) {
      return respond({ message: "bad page request", code: "not_found" }, 404);
    }
    return respond(page);
  }
  const detailMatch = /^\/boards\/([^/]+)\/cards\/([^/]+)$/.exec(path);
  if (detailMatch && method === "GET") {
    const snapshot = readModelBoard(detailMatch[1]!);
    if (!snapshot) return respond({ code: "not_found" }, 404);
    const page = readModelPage(
      snapshot,
      new URLSearchParams({ ids: detailMatch[2]! }),
    );
    const detail = page?.cards[0];
    return detail
      ? respond(detail)
      : respond({ code: "not_found", message: "Card not found" }, 404);
  }
  const contextMatch = /^\/boards\/b1\/cards\/([^/]+)\/context$/.exec(path);
  if (contextMatch && method === "GET") {
    if (intentEndpointMissing) return respond({ message: "not found" }, 404);
    const context = cardContext(contextMatch[1]!);
    if (context.card === null) {
      return respond({ message: "Card not found", code: "not_found" }, 404, {
        "X-Janosik-Intent-API": "1",
      });
    }
    return respond(context);
  }
  const intentMatch = /^\/boards\/b1\/cards\/([^/]+)(?:\/(claim|move))?$/.exec(
    path,
  );
  if (
    intentMatch &&
    (method === "POST" || method === "PATCH") &&
    intentEndpointMissing
  ) {
    return respond({ message: "not found" }, 404);
  }
  if (intentMatch && (method === "POST" || method === "PATCH")) {
    const [, cardId, intent] = intentMatch;
    const request = body as {
      ifMatch?: number;
      ifMatchVersions?: Record<string, number>;
      release?: boolean;
      leaseMs?: number;
      toColumnId?: string;
      position?: number;
      title?: string;
      description?: string;
    };
    if (request.ifMatch !== undefined && request.ifMatch !== boardSeq) {
      return respond(
        {
          conflict: "version",
          currentVersion: boardSeq,
          versions: { [`card:${cardId}`]: boardSeq },
        },
        409,
      );
    }
    const pinned = request.ifMatchVersions?.[`card:${cardId}`];
    if (pinned !== undefined) {
      if (staleWrites > 0) {
        staleWrites -= 1;
        boardSeq += 1;
        if (doneAfterMoveConflict && intent === "move") {
          boardWorkflow = {
            schemaVersion: 1,
            enabled: false,
            doneColumnIds: ["col2"],
            transitions: [],
          };
        }
        return respond(
          {
            conflict: "version",
            currentVersion: boardSeq,
            versions: { [`card:${cardId}`]: boardSeq },
          },
          409,
        );
      }
      if (pinned !== boardSeq) {
        return respond(
          {
            conflict: "version",
            currentVersion: boardSeq,
            versions: { [`card:${cardId}`]: boardSeq },
          },
          409,
        );
      }
    }
    const current = cardContext(cardId);
    const seq = ++boardSeq;
    const versions = {
      "board:b1": 2,
      [`card:${cardId}`]: seq,
      [`column:${current.columnId ?? "col1"}`]: 1,
    };
    if (intent === "claim") {
      const release = request.release === true;
      return respond({
        seq,
        versions,
        card: {
          ...current.card,
          ...(release
            ? {}
            : {
                claimedBy: "u1",
                leaseUntil: Date.now() + (request.leaseMs ?? 900_000),
              }),
        },
        columnId: current.columnId,
        claimedBy: release ? null : "u1",
        leaseUntil: release ? null : Date.now() + (request.leaseMs ?? 900_000),
        results: [{ seq, versions }],
      });
    }
    if (intent === "move") {
      const target =
        request.toColumnId ??
        current.columnId ??
        current.columns[0]?.id ??
        "col1";
      const targetTitle =
        current.columns.find((column) => column.id === target)?.title ?? "Todo";
      return respond({
        seq,
        versions,
        card: current.card,
        columnId: target,
        fromColumnId: current.columnId ?? "col1",
        toColumnId: target,
        toIndex: request.position ?? 0,
        columnTitle: targetTitle,
        results: [{ seq, versions }],
      });
    }
    return respond({
      seq,
      versions,
      card: {
        ...current.card,
        ...(request.title !== undefined ? { title: request.title } : {}),
        ...(request.description !== undefined
          ? { description: request.description }
          : {}),
      },
      columnId: current.columnId,
      results: [{ seq, versions }],
    });
  }
  if (path === "/boards/b2" && method === "GET") {
    // A board too large for one JSON response.
    const cards = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        `c${i}`,
        { id: `c${i}`, title: "x".repeat(150), labelIds: [], createdAt: 1 },
      ]),
    );
    const big = board(cards);
    big.columns[0]!.cardIds = Object.keys(cards);
    return respond({ ...big, id: "b2" }, 200, { "X-Board-Seq": "1" });
  }
  if (path === "/boards/b3" && method === "GET") {
    // An empty Backlog: nothing is ready to work.
    return respond(
      {
        id: "b3",
        title: "Empty",
        columns: [{ id: "col1", title: "Backlog", cardIds: [], createdAt: 1 }],
        cards: {},
        labels: [],
        createdAt: 1,
        updatedAt: 1,
      },
      200,
      { "X-Board-Seq": "1" },
    );
  }
  if (path === "/boards/b1/members" && method === "GET") {
    return respond([{ userId: "u1", role: "ADMIN" }]);
  }
  if (path === "/auth/me" && method === "GET") {
    return respond({
      id: "u1",
      email: "user@example.com",
      displayName: "Test user",
      avatarColor: "teal",
      avatarPath: null,
      emailVerifiedAt: 123,
      impersonatedBy: null,
      createdAt: 1,
      token: { id: "tok1", name: "CI", scopePreset: "worker" },
      session: null,
      server: { version: "0.2.0", apiVersion: "1" },
    });
  }
  const planMatch = /^\/boards\/([^/]+)\/plans(\/apply)?$/.exec(path);
  if (planMatch && method === "POST") {
    const [, planBoard, action] = planMatch;
    const request = body as {
      commands: Array<{ commandId: string; action: { type: string } }>;
      planHash?: string;
    };
    if (action === "/apply") {
      return respond({
        runId: "run-plan-1",
        planHash: request.planHash ?? "b".repeat(64),
        results: request.commands.map((_command, index) => ({
          seq: boardSeq + index + 1,
          versions: { [`board:${planBoard}`]: 2 },
          runId: "run-plan-1",
        })),
      });
    }
    return respond({
      dryRun: true,
      schemaVersion: 1,
      boardId: planBoard,
      planHash: "b".repeat(64),
      plan: {
        schemaVersion: 1,
        boardId: planBoard,
        commands: request.commands.map((command) => ({
          commandId: command.commandId,
          action: command.action,
        })),
      },
      commandCount: request.commands.length,
      cardCreates: request.commands.filter(
        (command) => command.action.type === "ADD_CARD",
      ).length,
      limits: { commands: 100, cards: 50 },
      requirement: {
        kind: "custom",
        requiresApproval: false,
        requiredScope: "worker",
        action: "batch",
        risk: "low",
        summary: `Apply ${request.commands.length} commands`,
      },
      diff: [
        {
          touch: "card:k1",
          kind: "update",
          before: { title: "First" },
          after: { title: "Second" },
          fields: ["title"],
        },
      ],
      warnings: [],
      conflicts: [],
      canApply: true,
    });
  }

  const runMatch =
    /^\/boards\/([^/]+)\/runs(?:\/([^/]+)(\/revert\/preview)?)?$/.exec(path);
  if (runMatch) {
    const [, runBoard, runId, action] = runMatch;
    const runDto = {
      id: runId ?? "run-1",
      boardId: runBoard,
      apiTokenId: "tok1",
      agentSessionId: null,
      actorId: "u1",
      kind: "batch",
      status: "applied",
      clientRunId: null,
      planHash: null,
      approvalId: null,
      commandCount: 1,
      firstSeq: 4,
      lastSeq: 4,
      revertsRunId: null,
      createdAt: 1,
      appliedAt: 1,
      revertedAt: null,
    };
    if (action === "/revert/preview" && method === "POST") {
      return respond({
        dryRun: true,
        run: runDto,
        conflicts: [],
        canRevert: true,
      });
    }
    if (runId === undefined && method === "GET") {
      return respond([runDto]);
    }
    if (runId !== undefined && method === "GET") {
      return respond({
        run: runDto,
        commands: [
          {
            seq: 4,
            action: { type: "UPDATE_CARD", boardId: runBoard, cardId: "k1" },
            actorId: "u1",
            commandId: "cmd-1",
            touches: ["card:k1"],
            runId: runDto.id,
          },
        ],
        preimages: {},
      });
    }
  }

  const approval =
    /^\/boards\/([^/]+)\/approvals(?:\/([^/]+)(\/cancel|\/decision)?)?$/.exec(
      path,
    );
  if (approval) {
    const [, approvalBoard, approvalId, action] = approval;
    const request = body as
      { kind?: string; cardId?: string; plan?: unknown } | undefined;
    const dto = {
      id: approvalId ?? "apr-1",
      boardId: approvalBoard,
      cardId: request?.cardId ?? null,
      requestedBy: "u1",
      requestedByTokenId: "tok1",
      agentSessionId: null,
      kind: request?.kind ?? "destructive",
      actionType: "DELETE_CARD",
      summary: "Apply DELETE_CARD (1 command)",
      risk: "medium",
      planHash: "a".repeat(64),
      status:
        action === "/cancel"
          ? "cancelled"
          : action === "/decision"
            ? "approved"
            : approvalStatus,
      expiresAt: Date.now() + 3_600_000,
      decidedBy: action === "/decision" ? "u1" : null,
      decidedAt: action === "/decision" ? Date.now() : null,
      decisionComment: null,
      runId: approvalStatus === "consumed" ? "run-1" : null,
      consumedAt: approvalStatus === "consumed" ? Date.now() : null,
      createdAt: Date.now(),
      plan: request?.plan ?? {
        schemaVersion: 1,
        boardId: approvalBoard,
        commands: [],
      },
    };
    if (method === "POST" && approvalId === undefined) {
      return respond(dto, 201);
    }
    if (method === "GET" && approvalId === undefined) {
      return respond([dto]);
    }
    if (method === "GET" || method === "POST") {
      return respond(dto);
    }
  }

  const agentSession =
    /^\/boards\/([^/]+)\/agent-sessions(?:\/([^/]+)\/(heartbeat|end))?$/.exec(
      path,
    );
  if (agentSession && method === "POST") {
    const [, boardId, sessionId, action] = agentSession;
    return respond(
      {
        id: sessionId ?? `sess-${boardId}`,
        userId: "u1",
        apiTokenId: "tok1",
        boardId,
        name: (body as { name?: string } | undefined)?.name ?? null,
        clientName: null,
        model: null,
        status: action === "end" ? "completed" : "active",
        currentCardId: null,
        currentRunId: null,
        startedAt: 1,
        lastHeartbeatAt: 2,
        stale: false,
        paused: false,
        pausedAt: null,
        pausedBy: null,
        pausedReason: null,
        pauseScope: null,
        endedAt: action === "end" ? 3 : null,
        endReason: action === "end" ? "completed" : null,
        summary: null,
      },
      action === undefined && sessionId === undefined ? 201 : 200,
    );
  }
  if (path === "/boards/b1/commands" && method === "POST") {
    const request = body as {
      ifMatch?: number;
      action: { type: string; dueDate?: number };
    };
    commandPayload = commandPayload || JSON.stringify(request);
    if (
      approvalRequiredFor === request.action.type &&
      headers["X-Approval-Id"] === undefined
    ) {
      return respond(
        {
          message: "Human approval is required for this destructive action",
          code: "approval_required",
          approvalId: "apr-1",
          planHash: "a".repeat(64),
          expiresAt: Date.now() + 3_600_000,
          retryable: false,
        },
        409,
      );
    }
    if (request.ifMatch !== undefined) {
      if (staleWrites > 0) {
        staleWrites -= 1;
        boardSeq += 1;
        return respond({ conflict: "version", currentVersion: boardSeq }, 409);
      }
      if (request.ifMatch !== boardSeq) {
        return respond({ conflict: "version", currentVersion: boardSeq }, 409);
      }
    }
    switch (request.action.type) {
      case "RENAME_BOARD":
        return respond({ conflict: "wip" }, 409);
      case "SET_CHECKLIST_ITEM_DONE":
        // The reducer found nothing to change: no versions.
        return respond({ seq: ++boardSeq, versions: {} });
      default:
        return respond({ seq: ++boardSeq, versions: { "board:b1": 2 } });
    }
  }
  const batchMatch = /^\/boards\/([^/]+)\/commands\/batch$/.exec(path);
  if (batchMatch && method === "POST") {
    // TASK-160: apply every command in order, one result each. A failing
    // member fails the whole batch (the real server rolls it back).
    const boardId = batchMatch[1];
    const request = body as {
      commands: Array<{
        ifMatch?: number;
        action: {
          type: string;
          dueDate?: number;
          newCardId?: string;
          newCardIds?: string[];
        };
      }>;
    };
    commandPayload = commandPayload || JSON.stringify(request);
    const results: Array<{
      seq: number;
      versions: Record<string, number>;
      issueKeys?: Record<string, string>;
    }> = [];
    for (const command of request.commands) {
      if (command.ifMatch !== undefined) {
        if (staleWrites > 0) {
          staleWrites -= 1;
          boardSeq += 1;
          return respond(
            { conflict: "version", currentVersion: boardSeq },
            409,
          );
        }
        if (command.ifMatch !== boardSeq) {
          return respond(
            { conflict: "version", currentVersion: boardSeq },
            409,
          );
        }
      }
      if (rejectDueDateWrite && command.action.type === "SET_CARD_DUE_DATE") {
        return respond({ message: "boom" }, 500);
      }
      switch (command.action.type) {
        case "RENAME_BOARD":
          return respond({ conflict: "wip" }, 409);
        case "SET_CHECKLIST_ITEM_DONE":
          results.push({ seq: ++boardSeq, versions: {} });
          break;
        default: {
          const createdIds = [
            ...(command.action.newCardId !== undefined
              ? [command.action.newCardId]
              : []),
            ...(command.action.newCardIds ?? []),
          ];
          const issueKeys =
            createdIds.length > 0
              ? Object.fromEntries(
                  createdIds.map((id) => [
                    id,
                    `MCP-${String(++issuedCardNumber).padStart(3, "0")}`,
                  ]),
                )
              : undefined;
          results.push({
            seq: ++boardSeq,
            versions: { [`board:${boardId}`]: 2 },
            ...(issueKeys !== undefined ? { issueKeys } : {}),
          });
        }
      }
    }
    return respond({ results, runId: "batch-run" });
  }
  const commentMatch = /^\/cards\/([^/]+)\/comments$/.exec(path);
  if (commentMatch && method === "GET") {
    // No seeded comments: the DoD gate finds no evidence.
    return respond({ items: [], nextCursor: null });
  }
  if (commentMatch && method === "POST") {
    const request = body as { text: string; kind?: string };
    return respond(
      {
        id: "cm1",
        cardId: commentMatch[1],
        authorId: "u1",
        text: request.text,
        kind: request.kind ?? "note",
        createdAt: 1,
      },
      201,
    );
  }
  const lookup = /^\/boards\/([^/]+)\/search\/cards$/.exec(path);
  if (lookup && method === "GET") {
    if (legacySearchOnly)
      return respond({ message: `Cannot GET /api/v1${path}` }, 404);
    if (searchFailure !== null)
      return respond({ message: "search failed" }, searchFailure);
    const boardId = lookup[1]!;
    if (boardId === "denied") return respond({ code: "forbidden" }, 403);
    const snapshot = readModelBoard(boardId);
    if (!snapshot) return respond({ code: "not_found" }, 404);
    const query = searchParams.get("q")?.toLowerCase();
    const cardId = searchParams.get("cardId");
    const key = searchParams.get("issueKey")?.toLowerCase();
    const label = searchParams.get("labelId");
    const priority = searchParams.get("priority");
    const assignee = searchParams.get("assigneeId");
    const includeArchived = searchParams.get("includeArchived") === "1";
    const includeDescription = searchParams.get("includeDescription") === "1";
    const limit = Number(searchParams.get("limit"));
    const exact = (card: FakeReadCard) =>
      query !== undefined &&
      (card.id === query || card.issueKey?.toLowerCase() === query);
    const cards = Object.values(snapshot.cards)
      .filter(
        (card) =>
          (includeArchived || card.archivedAt === undefined) &&
          (label === null || card.labelIds?.includes(label)) &&
          (priority === null || (card.priority ?? "medium") === priority) &&
          (assignee === null || card.assigneeId === assignee) &&
          (cardId === null || card.id === cardId) &&
          (key === undefined || card.issueKey?.toLowerCase() === key) &&
          (query === undefined ||
            exact(card) ||
            card.title.toLowerCase().includes(query) ||
            card.description?.toLowerCase().includes(query) ||
            card.checklists?.some((checklist) =>
              checklist.items.some((item) =>
                item.text?.toLowerCase().includes(query),
              ),
            ) ||
            (query === "incomment" && card.id === "k1")),
      )
      .sort((a, b) => Number(exact(b)) - Number(exact(a)));
    return respond({
      results: cards.slice(0, limit).map((card) => ({
        id: card.id,
        ...(card.issueKey ? { issueKey: card.issueKey } : {}),
        title: card.title,
        boardId,
        boardTitle: snapshot.title,
        column:
          card.archivedAt !== undefined
            ? "(archived)"
            : snapshot.columns.find((entry) => entry.cardIds.includes(card.id))
                ?.title,
        priority: card.priority ?? "medium",
        assigneeId: card.assigneeId ?? null,
        dueDate: card.dueDate ?? null,
        archived: card.archivedAt !== undefined,
        ...(includeDescription
          ? {
              description: card.description?.slice(0, 280) ?? null,
              descriptionChars: card.description?.length ?? 0,
            }
          : {}),
      })),
    });
  }
  const searchMatch = /^\/boards\/([^/]+)\/search$/.exec(path);
  if (searchMatch && method === "GET") {
    if (searchFailure !== null)
      return respond({ message: "search failed" }, searchFailure);
    // Only a comment-only match is modelled; everything else falls through
    // to the client-side title/description/checklist match.
    const q = searchParams.get("q") ?? "";
    return respond({ cardIds: q === "incomment" ? ["k1"] : [] });
  }
  return respond({ message: "not found" }, 404);
}

/** The first text block of a tool result, without depending on its shape. */
function firstText(result: unknown): string {
  const blocks =
    (result as { content?: Array<{ text?: string }> }).content ?? [];
  return blocks[0]?.text ?? "";
}

let diagnostics: Awaited<ReturnType<typeof sdkFixture>>;
beforeAll(async () => {
  diagnostics = await sdkFixture();
});
afterAll(async () => {
  await diagnostics?.finish();
});

async function connect(overrides: Partial<Config> = {}) {
  const server = createServer(
    {
      url: "http://api.test",
      token: "jnk_test",
      appBase: "",
      allowFs: false,
      fsRoot: null,
      toolsets: new Set(TOOLSETS),
      readOnly: false,
      ...overrides,
    },
    { logger: diagnostics.logger },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return diagnostics.watch(client);
}

beforeEach(() => {
  calls = [];
  boardSeq = 3;
  boardCardOrder = ["k1", "k2", "k3", "k4"];
  boardRevision = 1;
  aggregateEtag = null;
  changeRevisionOnCardPage = false;
  issuedCardNumber = 0;
  staleWrites = 0;
  rejectDueDateWrite = false;
  commandPayload = "";
  cardOverrides = {};
  searchFailure = null;
  legacySearchOnly = false;
  archivedBoard = false;
  boardWorkflow = null;
  boardEpics = [];
  boardLabels = [];
  extraBoardColumnIds = [];
  todoWipLimit = undefined;
  approvalStatus = "pending";
  approvalRequiredFor = null;
  readyEndpointMissing = false;
  intentEndpointMissing = false;
  doneAfterMoveConflict = false;
  readyNetworkFailures = 0;
  readyCapacityFailures = 0;
  readyRateLimitFailures = 0;
  readModelMissing = false;
  vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (readyNetworkFailures > 0) {
      readyNetworkFailures -= 1;
      calls.push({
        path: url.pathname.replace("/api/v1", ""),
        method,
        body: undefined,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return Promise.reject(new TypeError("fetch failed"));
    }
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      path: url.pathname.replace("/api/v1", ""),
      method,
      body,
      headers,
      query: Object.fromEntries(url.searchParams),
    });
    return Promise.resolve(
      fakeApi(
        url.pathname.replace("/api/v1", ""),
        method,
        body,
        url.searchParams,
        headers,
      ),
    );
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await diagnostics.verify();
});

describe("janosik MCP server", () => {
  it("preserves board-wide progress and WIP when reading one epic", async () => {
    todoWipLimit = 4;
    boardEpics = [
      {
        id: "epic-1",
        title: "Launch",
        description: "Full notes",
        color: "rose",
        status: "active",
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const before = board();
    cardOverrides = {
      k1: { ...before.cards.k1, epicId: "epic-1" },
      k2: {
        ...before.cards.k2,
        links: [{ id: "link-1", type: "blocks", targetCardId: "k1" }],
      },
    };
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_board",
      arguments: {
        boardId: "b1",
        columnId: "col1",
        detail: "summary",
        response_format: "json",
      },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      board: {
        epics: [{ id: "epic-1", progress: { total: 1, done: 0, open: 1 } }],
        cards: { k1: { epicId: "epic-1", blocked: true } },
      },
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      "Full notes",
    );

    const epic = await client.callTool({
      name: "janosik_get_board",
      arguments: {
        boardId: "b1",
        epicId: "epic-1",
        detail: "summary",
        response_format: "json",
      },
    });
    expect(epic.isError).toBeFalsy();
    expect(epic.structuredContent).toMatchObject({
      columnWip: { col1: { current: 4, limit: 4 } },
      board: {
        epics: [{ id: "epic-1", progress: { total: 1, done: 0, open: 1 } }],
        cards: { k1: { epicId: "epic-1" } },
      },
    });
    const scoped = epic.structuredContent as {
      board: {
        cards: Record<string, unknown>;
        columns: { cardIds: string[] }[];
      };
    };
    expect(Object.keys(scoped.board.cards)).toEqual(["k1"]);
    expect(scoped.board.columns.flatMap((column) => column.cardIds)).toEqual([
      "k1",
    ]);
    const markdown = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", epicId: "epic-1", columnId: "col1" },
    });
    expect(firstText(markdown)).toContain("Todo — WIP 4/4");
    expect(firstText(markdown)).not.toContain("Widget task");
    const missing = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", epicId: "epic-missing" },
    });
    expect(missing.isError).toBe(true);
    expect(firstText(missing)).toContain("epic epic-missing is not on board");
    const card = await client.callTool({
      name: "janosik_get_card",
      arguments: { boardId: "b1", cardId: "k1" },
    });
    expect(firstText(card)).toContain("- epic: Launch (`epic-1`)");
    await client.close();
  });

  it("reads a card over targeted routes without downloading a heavy board", async () => {
    const client = await connect();
    const card = await client.callTool({
      name: "janosik_get_card",
      arguments: { boardId: "b4", cardId: "h5", response_format: "json" },
    });
    expect(card.isError).toBeFalsy();
    const archived = await client.callTool({
      name: "janosik_get_card",
      arguments: { boardId: "b1", cardId: "k9", response_format: "json" },
    });
    expect(archived.structuredContent).toMatchObject({
      card: { id: "k9", archivedAt: expect.any(Number) },
      columnId: null,
      columnTitle: null,
    });
    expect(calls.map((entry) => entry.path)).toEqual([
      "/boards/b4/summary",
      "/boards/b4/cards/h5",
      "/boards/b1/summary",
      "/boards/b1/cards/k9",
    ]);
    await client.close();
  });

  it("falls back only for a missing read route and preserves the card key and path", async () => {
    const client = await connect({ appBase: "/app" });
    cardOverrides.k1 = { ...board().cards.k1, issueKey: "JC-007" };
    const tool = "janosik_get_card";
    const args = { boardId: "b1", cardId: "k1" };
    const targeted = await client.callTool({ name: tool, arguments: args });
    expect(targeted.structuredContent).toMatchObject({
      card: { issueKey: "JC-007" },
      columnId: "col1",
      columnTitle: "Todo",
      cardPath: "/app/board/b1?cardKey=JC-007",
    });
    expect(firstText(targeted)).toContain("JC-007");
    const denied = await client.callTool({
      name: tool,
      arguments: { ...args, boardId: "denied" },
    });
    expect(denied.structuredContent).toMatchObject({ status: 403 });
    const missing = await client.callTool({
      name: tool,
      arguments: { ...args, cardId: "missing" },
    });
    expect(missing.structuredContent).toMatchObject({ code: "not_found" });
    expect(
      calls.some(
        (entry) =>
          entry.path === "/boards/b1" || entry.path === "/boards/denied",
      ),
    ).toBe(false);

    readModelMissing = true;
    const fallback = await client.callTool({ name: tool, arguments: args });
    expect(fallback.structuredContent).toEqual(targeted.structuredContent);
    expect(calls.slice(-2).map((entry) => entry.path)).toEqual([
      "/boards/b1/summary",
      "/boards/b1",
    ]);
    await client.close();
  });

  it("writes epic CRUD and card membership over the command transport", async () => {
    const client = await connect();
    const created = await client.callTool({
      name: "janosik_create_epic",
      arguments: {
        boardId: "b1",
        epicId: "epic-1",
        title: "Launch",
        dueDate: "2026-12-01",
      },
    });
    expect(created.isError).toBeFalsy();
    expect(calls.at(-1)?.body).toMatchObject({
      action: {
        type: "ADD_EPIC",
        epic: { id: "epic-1", title: "Launch", dueDate: Date.UTC(2026, 11, 1) },
      },
    });
    const updated = await client.callTool({
      name: "janosik_update_epic",
      arguments: {
        boardId: "b1",
        epicId: "epic-1",
        description: null,
        status: "completed",
      },
    });
    expect(updated.isError).toBeFalsy();
    expect(calls.at(-1)?.body).toMatchObject({
      commands: [
        {
          action: { type: "UPDATE_EPIC", epicId: "epic-1", description: null },
        },
        {
          action: {
            type: "SET_EPIC_STATUS",
            epicId: "epic-1",
            status: "completed",
          },
        },
      ],
    });
    await client.callTool({
      name: "janosik_create_card",
      arguments: {
        boardId: "b1",
        columnId: "col1",
        title: "Subtask",
        epicId: "epic-1",
      },
    });
    expect(calls.at(-1)?.body).toMatchObject({
      commands: [{ action: { type: "ADD_CARD", epicId: "epic-1" } }],
    });
    await client.callTool({
      name: "janosik_update_card",
      arguments: {
        boardId: "b1",
        cardId: "k1",
        title: "Retitled",
        epicId: null,
      },
    });
    expect(calls.at(-1)?.body).toMatchObject({
      commands: [
        { action: { type: "UPDATE_CARD", title: "Retitled" } },
        { action: { type: "SET_CARD_EPIC", cardId: "k1", epicId: null } },
      ],
    });
    approvalRequiredFor = "DELETE_EPIC";
    const deleteArgs = {
      boardId: "b1",
      epicId: "epic-1",
      commandId: "delete-epic-1",
    };
    const pending = await client.callTool({
      name: "janosik_delete_epic",
      arguments: deleteArgs,
    });
    expect(pending.isError).toBe(true);
    const approved = await client.callTool({
      name: "janosik_delete_epic",
      arguments: { ...deleteArgs, approvalId: "approval-epic" },
    });
    expect(approved.isError).toBeFalsy();
    expect(calls.at(-1)?.body).toMatchObject({
      commandId: "delete-epic-1",
      action: { type: "DELETE_EPIC", epicId: "epic-1" },
    });
    expect(calls.at(-1)?.headers?.["X-Approval-Id"]).toBe("approval-epic");
    await client.close();
  });

  it("registers the full tool catalog with every toolset", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    // Pinned exactly so a dropped or renamed tool fails loudly. TASK-166
    // removed the invitation and profile tools (session-only routes);
    // TASK-166.7 added three read-only run tools; TASK-166.8 added the
    // plan/apply pair.
    expect(names.length).toBe(94);
    expect(names).toContain("janosik_find_own_logs");
    expect(names).toContain("janosik_list_boards");
    expect(names).toContain("janosik_create_card");
    expect(names).toEqual(
      expect.arrayContaining([
        "janosik_get_board",
        "janosik_create_epic",
        "janosik_update_epic",
        "janosik_delete_epic",
      ]),
    );
    expect(
      tools.find((tool) => tool.name === "janosik_delete_epic")?.annotations
        ?.destructiveHint,
    ).toBe(true);
    expect(names).toContain("janosik_request_approval");
    expect(names).toContain("janosik_get_approval");
    expect(names).toContain("janosik_wait_for_decision");
    expect(names).toContain("janosik_cancel_approval");
    expect(names).toContain("janosik_plan_changes");
    expect(names).toContain("janosik_apply_plan");
    expect(names).toContain("janosik_list_runs");
    expect(names).toContain("janosik_get_run");
    expect(names).toContain("janosik_preview_run_revert");
    // Rollback itself is human-only (ADR D17): no MCP apply tool.
    expect(names).not.toContain("janosik_revert_run");
    expect(names).not.toContain("janosik_apply_run_revert");
    // Decision is session-only: an agent must not approve its own plan.
    expect(names).not.toContain("janosik_decide_approval");
    expect(names).toContain("janosik_set_column_accent");
    expect(names).toContain("janosik_claim_card");
    expect(names).toContain("janosik_release_card");
    expect(names).toContain("janosik_set_card_task_spec");
    expect(names).toContain("janosik_create_share");
    expect(names).toContain("janosik_upload_attachment");
    // TASK-166: removing a link is a reversible relationship edit, not a
    // destructive action (ADR §7.1/§13.4.6).
    const removeLink = tools.find(
      (tool) => tool.name === "janosik_remove_card_link",
    );
    expect(removeLink?.annotations?.destructiveHint).toBe(false);
    // Every tool is prefixed for coexistence with other servers.
    expect(names.every((name) => name.startsWith("janosik_"))).toBe(true);
    await client.close();
  });

  it("lists boards as markdown by default", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_list_boards",
      arguments: {},
    });
    expect(firstText(result)).toContain("Alpha");
    expect(result.structuredContent).toMatchObject({
      boards: [{ id: "b1" }],
    });
    await client.close();
  });

  it("delivers an actionable quota refusal to the tool caller after one write", async () => {
    const client = await connect();
    const quota = {
      version: 1,
      metric: "board_creations",
      scope: "account",
      unit: "boards/owner",
      used: 2,
      limit: 2,
      remaining: 0,
    };
    const send = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            code: "window_full",
            retryable: true,
            requestId: "req-window",
            details: {
              quota: { ...quota, ownerId: "private" },
              unrelated: "private",
            },
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "45",
            },
          },
        ),
    );
    vi.stubGlobal("fetch", send);
    try {
      const result = await client.callTool({
        name: "janosik_create_board",
        arguments: { title: "New board", idempotencyKey: "create-once" },
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        status: 429,
        code: "window_full",
        requestId: "req-window",
        retryable: true,
        retryAfter: 45,
        details: { quota },
      });
      expect(firstText(result)).toContain("Wait at least 45s");
      expect(JSON.stringify(result)).not.toMatch(
        /private|retried automatically/,
      );
    } finally {
      await client.close();
    }
  });

  it("returns structured mutation results and forwards an idempotency key", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_create_board",
      arguments: { title: "New board", idempotencyKey: "create-board-key" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      resourceId: "b-new",
      board: { id: "b-new", title: "New board" },
    });
    const call = calls.find(
      (entry) => entry.path === "/boards" && entry.method === "POST",
    );
    expect(call?.headers?.["Idempotency-Key"]).toBe("create-board-key");
    await client.close();
  });

  it("uses the shipped template IDs, calendar, locale and stable create key", async () => {
    const client = await connect();
    for (const template of [...BOARD_TEMPLATE_IDS, "starter"]) {
      const args = {
        title: "From example",
        template,
        templateLocale: "ru",
        templateDate: "2024-02-29",
        templateUtcOffsetMinutes: 840,
        idempotencyKey: "create-from-template",
      };
      const result = await client.callTool({
        name: "janosik_create_board",
        arguments: args,
      });
      expect(result.structuredContent).toMatchObject({ resourceId: "b-new" });
      expect(calls.at(-1)).toMatchObject({
        body: {
          title: args.title,
          template,
          templateLocale: "ru",
          templateDate: "2024-02-29",
          templateUtcOffsetMinutes: 840,
        },
        headers: { "Idempotency-Key": args.idempotencyKey },
      });
    }
    const before = calls.length;
    for (const invalid of [
      { template: "unknown" },
      { template: "sprint", templateDate: "2026-02-29" },
      { template: "sprint", templateUtcOffsetMinutes: 841 },
      { templateLocale: "ru" },
    ]) {
      const result = await client.callTool({
        name: "janosik_create_board",
        arguments: { title: "Bad example", ...invalid },
      });
      expect(result.isError).toBe(true);
    }
    expect(calls).toHaveLength(before);
    await client.close();
  });

  it("reads a bounded recently-deleted list in read-only mode", async () => {
    const item = {
      type: "cards",
      id: "deleted-1",
      title: "Lost card",
      deletedAt: 1,
      purgeAt: 2,
      columnTitle: "Todo",
    };
    const fetch = vi.fn((raw: string) =>
      Promise.resolve(
        new URL(raw).pathname.includes("/denied/")
          ? respond({ code: "forbidden" }, 403)
          : respond({
              items: [item, { ...item, id: "deleted-2" }],
              limit: 100,
              retentionDays: 30,
              truncated: false,
            }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connect({ readOnly: true });
    const name = "janosik_list_deleted_board_items";
    const result = await client.callTool({
      name,
      arguments: { boardId: "b1", limit: 1 },
    });
    expect(result.structuredContent).toMatchObject({
      items: [item],
      count: 1,
      retentionDays: 30,
      truncated: true,
      boardPath: "/board/b1",
    });
    const denied = await client.callTool({
      name,
      arguments: { boardId: "denied" },
    });
    expect(denied.structuredContent).toMatchObject({ status: 403 });
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/api/v1/boards/b1/deleted",
      "/api/v1/boards/denied/deleted",
    ]);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain(
      "janosik_restore_deleted_board_item",
    );
    await client.close();
  });

  it("replays import_board with the same key and returns structured ids", async () => {
    const client = await connect();
    const args = {
      envelope: { app: "janosik", schemaVersion: 3, boards: [] },
      idempotencyKey: "import-key-1",
    };
    const first = await client.callTool({
      name: "janosik_import_board",
      arguments: args,
    });
    const second = await client.callTool({
      name: "janosik_import_board",
      arguments: args,
    });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({
      ok: true,
      resourceId: "b-import",
      boards: [{ id: "b-import" }],
    });
    expect(second.structuredContent).toMatchObject({
      resourceId: "b-import",
    });
    const imports = calls.filter(
      (call) => call.path === "/boards/import" && call.method === "POST",
    );
    expect(imports).toHaveLength(2);
    expect(imports.map((call) => call.headers?.["Idempotency-Key"])).toEqual([
      "import-key-1",
      "import-key-1",
    ]);
    await client.close();
  });

  it.each(["json", "markdown"])(
    "acknowledges a large import in %s without losing board IDs",
    async (response_format) => {
      vi.stubGlobal("fetch", () =>
        Promise.resolve(
          respond(
            [
              {
                id: "import-one",
                title: "One",
                cards: { first: { description: "x".repeat(26_000) } },
              },
              { id: "import-two", title: "Two", cards: {} },
            ],
            201,
          ),
        ),
      );
      const client = await connect();
      const result = await client.callTool({
        name: "janosik_import_board",
        arguments: { envelope: {}, response_format },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        ok: true,
        resourceId: "import-one",
        count: 2,
        boardIds: ["import-one", "import-two"],
        truncated: true,
        readTool: "janosik_get_board",
      });
      expect(firstText(result)).toContain("import-two");
      expect(firstText(result)).toContain("janosik_get_board");
      await client.close();
    },
  );

  it("returns a bounded receipt even when the import ID list exceeds the limit", async () => {
    const boards = Array.from({ length: 1_500 }, (_, index) => ({
      id: `board-${index}-${"x".repeat(20)}`,
      title: "Imported",
    }));
    vi.stubGlobal("fetch", () => Promise.resolve(respond(boards, 201)));
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_import_board",
      arguments: { envelope: {}, response_format: "json" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      resourceId: boards[0]?.id,
      count: boards.length,
      truncated: true,
    });
    expect(firstText(result).length).toBeLessThanOrEqual(25_000);
    await client.close();
  });

  it("returns public share links while sending all requests to the internal API", async () => {
    const seen: string[] = [];
    const share = {
      id: "share-1",
      token: "share-token",
      boardId: "b1",
      mode: "live",
      views: 0,
      revokedAt: null,
    };
    vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
      seen.push(String(input));
      return Promise.resolve(
        init.method === "POST" ? respond(share, 201) : respond([share]),
      );
    });
    const client = await connect({
      url: "http://app:3000",
      publicOrigin: "https://boards.example.org:8443",
      appBase: "/app",
    });
    try {
      const results = [
        await client.callTool({
          name: "janosik_create_share",
          arguments: { boardId: "b1", mode: "live" },
        }),
        await client.callTool({
          name: "janosik_list_shares",
          arguments: { boardId: "b1", response_format: "json" },
        }),
        await client.callTool({
          name: "janosik_list_shares",
          arguments: { boardId: "b1", response_format: "markdown" },
        }),
      ];
      for (const result of results) {
        expect(result.isError).toBeFalsy();
        expect(firstText(result)).toContain(
          "https://boards.example.org:8443/app/s/share-token",
        );
        expect(firstText(result)).not.toContain("http://app:3000");
      }
      expect(seen).toEqual(
        Array(3).fill("http://app:3000/api/v1/boards/b1/shares"),
      );
    } finally {
      await client.close();
    }
  });

  it("forwards an idempotency key when creating a share", async () => {
    const client = await connect();
    const args = {
      boardId: "b1",
      mode: "live",
      expiresInHours: 24,
      idempotencyKey: "share-key-1",
    };
    const result = await client.callTool({
      name: "janosik_create_share",
      arguments: args,
    });
    const retry = await client.callTool({
      name: "janosik_create_share",
      arguments: { ...args, expiresInHours: 25 },
    });
    expect(result.isError).toBeFalsy();
    expect(firstText(result)).toContain("http://api.test/s/share-token");
    expect(result.structuredContent).toMatchObject({
      ok: true,
      resourceId: "share-1",
    });
    expect(retry.structuredContent).toMatchObject({
      ok: true,
      resourceId: "share-1",
    });
    const shareCalls = calls.filter(
      (entry) => entry.path === "/boards/b1/shares" && entry.method === "POST",
    );
    expect(shareCalls.map((call) => call.headers?.["Idempotency-Key"])).toEqual(
      ["share-key-1", "share-key-1"],
    );
    expect(shareCalls.map((call) => call.body)).toEqual([
      expect.objectContaining({
        expiresInHours: 24,
        expiresAt: expect.any(String),
      }),
      expect.objectContaining({
        expiresInHours: 25,
        expiresAt: expect.any(String),
      }),
    ]);
    await client.close();
  });

  it("passes the approval id when repeating a snapshot refresh", async () => {
    const client = await connect();
    const name = "janosik_refresh_share";
    const args = { boardId: "b1", shareId: "snapshot-1" };
    const first = await client.callTool({ name, arguments: args });
    expect(first.isError).toBe(true);
    expect(firstText(first)).toContain("apr-1");

    approvalStatus = "approved";
    const approvedArgs = { ...args, approvalId: "apr-1" };
    const applied = await client.callTool({ name, arguments: approvedArgs });
    expect(applied.isError).toBeFalsy();
    expect(firstText(applied)).toContain("Refreshed snapshot share snapshot-1");

    const replay = await client.callTool({ name, arguments: approvedArgs });
    expect(replay.isError).toBe(true);
    expect(firstText(replay)).toMatch(/consumed|already applied/i);
    const refreshCalls = calls.filter((entry) =>
      entry.path.endsWith("/snapshot-1/refresh"),
    );
    expect(
      refreshCalls.map((entry) => entry.headers?.["X-Approval-Id"]),
    ).toEqual([undefined, "apr-1", "apr-1"]);
    await client.close();
  });

  it.each([
    "2026-02-30",
    "2025-02-29",
    "2026-02-30T12:00:00Z",
    "2026-03-03T09:00:00",
    "03/03/2026",
    "2026-03-03T09:00:00+02:60",
  ])(
    "rejects the invalid due date %s before either card write",
    async (dueDate) => {
      const client = await connect();
      const create = await client.callTool({
        name: "janosik_create_card",
        arguments: { boardId: "b1", columnId: "col1", title: "Test", dueDate },
      });
      const set = await client.callTool({
        name: "janosik_set_card_due_date",
        arguments: { boardId: "b1", cardId: "k1", dueDate },
      });
      for (const result of [create, set]) {
        expect(result.isError).toBe(true);
        expect(firstText(result)).toMatch(/invalid due date/i);
      }
      expect(calls).toEqual([]);
      await client.close();
    },
  );

  it("uses UTC for date-only values, honours offsets, and clears with null", async () => {
    const client = await connect();
    const create = await client.callTool({
      name: "janosik_create_card",
      arguments: {
        boardId: "b1",
        columnId: "col1",
        title: "Test",
        dueDate: "2024-02-29",
      },
    });
    expect(create.isError, firstText(create)).toBeFalsy();
    const set = await client.callTool({
      name: "janosik_set_card_due_date",
      arguments: {
        boardId: "b1",
        cardId: "k1",
        dueDate: "2024-02-29T02:30+02:30",
      },
    });
    expect(set.isError).toBeFalsy();
    const clear = await client.callTool({
      name: "janosik_set_card_due_date",
      arguments: { boardId: "b1", cardId: "k1", dueDate: null },
    });
    expect(clear.isError).toBeFalsy();
    const midnight = Date.UTC(2024, 1, 29);
    const writes = calls.filter((entry) => entry.method === "POST");
    expect(writes).toHaveLength(3);
    expect(writes[0]?.body).toMatchObject({
      commands: expect.arrayContaining([
        expect.objectContaining({
          action: expect.objectContaining({ dueDate: midnight }),
        }),
      ]),
    });
    expect(writes[1]?.body).toMatchObject({
      action: { type: "SET_CARD_DUE_DATE", dueDate: midnight },
    });
    expect((writes[2]?.body as { action: object }).action).not.toHaveProperty(
      "dueDate",
    );
    await client.close();
  });

  it("keeps duplicate_card args stable across a keyed retry", async () => {
    const client = await connect();
    const args = {
      boardId: "b1",
      cardId: "k1",
      idempotencyKey: "duplicate-key-1",
    };
    await client.callTool({ name: "janosik_duplicate_card", arguments: args });
    await client.callTool({ name: "janosik_duplicate_card", arguments: args });
    const writes = calls.filter(
      (call) => call.path === "/boards/b1/commands" && call.method === "POST",
    );
    expect(writes).toHaveLength(2);
    const bodies = writes.map((call) => call.body as Record<string, unknown>);
    const commands = bodies.map(
      (body) => (body as { commandId: string }).commandId,
    );
    expect(commands[0]).toBe(commands[1]);
    expect((bodies[0]!.action as { newCardId: string }).newCardId).toBe(
      (bodies[1]!.action as { newCardId: string }).newCardId,
    );
    expect(writes.map((call) => call.headers?.["Idempotency-Key"])).toEqual([
      "duplicate-key-1",
      "duplicate-key-1",
    ]);
    await client.close();
  });

  it("rejects a blank duplicate title before sending a command", async () => {
    const client = await connect();
    const before = calls.filter(
      (call) => call.path === "/boards/b1/commands" && call.method === "POST",
    ).length;
    const result = await client.callTool({
      name: "janosik_duplicate_card",
      arguments: { boardId: "b1", cardId: "k1", title: "   " },
    });
    expect(result.isError).toBe(true);
    expect(
      calls.filter(
        (call) => call.path === "/boards/b1/commands" && call.method === "POST",
      ),
    ).toHaveLength(before);
    await client.close();
  });

  it("rejects a blank duplicate column title before sending a command", async () => {
    const client = await connect();
    const before = calls.filter(
      (call) => call.path === "/boards/b1/commands" && call.method === "POST",
    ).length;
    const result = await client.callTool({
      name: "janosik_duplicate_column",
      arguments: { boardId: "b1", columnId: "col1", title: "   " },
    });
    expect(result.isError).toBe(true);
    expect(
      calls.filter(
        (call) => call.path === "/boards/b1/commands" && call.method === "POST",
      ),
    ).toHaveLength(before);
    await client.close();
  });

  it("passes the priority criterion to SORT_COLUMN", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_sort_column",
      arguments: {
        boardId: "b1",
        columnId: "col1",
        sortBy: "priority",
      },
    });
    expect(result.isError).toBeFalsy();
    expect(calls.at(-1)?.body).toMatchObject({
      action: {
        type: "SORT_COLUMN",
        columnId: "col1",
        sortBy: "priority",
      },
    });
    expect(firstText(result)).toContain("by priority");
    await client.close();
  });

  it("reads the workflow and validates a card's moves", async () => {
    boardWorkflow = {
      schemaVersion: 1,
      enabled: true,
      initialColumnId: "col1",
      doneColumnIds: ["col2"],
      transitions: [
        {
          id: "todo-done",
          fromColumnId: "col1",
          toColumnId: "col2",
          allowedRoles: ["ADMIN", "MEMBER"],
        },
      ],
    };
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_workflow",
      arguments: { boardId: "b1", cardId: "k1" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      enabled: true,
      initialColumnId: "col1",
      doneColumnIds: ["col2"],
      transitions: [
        {
          id: "todo-done",
          fromTitle: "Todo",
          toTitle: "Done",
          roles: ["ADMIN", "MEMBER"],
        },
      ],
      card: {
        id: "k1",
        columnId: "col1",
        allowedToColumnIds: ["col2"],
      },
    });
    expect(firstText(result)).toContain("Todo → Done");
    expect(calls.map((entry) => entry.path)).toEqual([
      "/boards/b1/summary",
      "/boards/b1/cards/k1",
    ]);
    const overview = await client.callTool({
      name: "janosik_get_workflow",
      arguments: { boardId: "b1" },
    });
    expect(overview.structuredContent).toMatchObject({
      enabled: true,
      card: null,
    });
    expect(calls.at(-1)?.path).toBe("/boards/b1/summary");
    readModelMissing = true;
    const fallback = await client.callTool({
      name: "janosik_get_workflow",
      arguments: { boardId: "b1", cardId: "k1" },
    });
    expect(fallback.structuredContent).toEqual(result.structuredContent);
    await client.close();
  });

  it("creates a card as a stamped ADD_CARD command", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_create_card",
      arguments: { boardId: "b1", columnId: "col1", title: "New task" },
    });
    const call = calls.find((c) => c.path === "/boards/b1/commands/batch");
    const action = (
      call?.body as { commands: Array<{ action: Record<string, unknown> }> }
    ).commands[0]!.action;
    expect(action).toMatchObject({
      type: "ADD_CARD",
      boardId: "b1",
      columnId: "col1",
      title: "New task",
    });
    expect(action.newCardId).toMatch(/^[0-9a-f-]{36}$/);
    expect(firstText(result)).toContain("New task");
    expect(result.structuredContent).toMatchObject({
      ok: true,
      resourceId: action.newCardId,
      issueKey: "MCP-001",
      seq: boardSeq,
      runId: "batch-run",
    });
    await client.close();
  });

  it("advertises a 64-character commandId and enforces it before calling the API", async () => {
    const client = await connect();
    const name = "janosik_create_card";
    const { tools } = await client.listTools();
    const tool = tools.find((entry) => entry.name === name);
    expect(tool?.inputSchema.properties?.commandId).toMatchObject({
      minLength: 1,
      maxLength: 64,
      description: expect.stringContaining("64"),
    });
    const args = { boardId: "b1", columnId: "col1", title: "T" };
    for (const length of [65, 128]) {
      const result = await client.callTool({
        name,
        arguments: { ...args, commandId: "x".repeat(length) },
      });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toMatch(/commandId must be at most 64/);
    }
    expect(calls).toHaveLength(0);

    const move = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "c1", commandId: "move.1" },
    });
    expect(move.isError).toBe(true);
    expect(firstText(move)).toContain("commandId must use only");
    expect(calls).toHaveLength(0);

    const commandId = "create.1".padEnd(64, "x");
    const result = await client.callTool({
      name,
      arguments: { ...args, commandId },
    });
    expect(result.structuredContent).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({ commands: [{ commandId }] });
    await client.close();
  });

  it("rejects duplicate labelIds before any create_card requests", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_create_card",
      arguments: {
        boardId: "b1",
        columnId: "col1",
        title: "T",
        assigneeId: "user-1",
        labelIds: ["label-1", "label-1"],
      },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/label ids must be unique/i);
    expect(calls).toHaveLength(0);
    await client.close();
  });

  it("surfaces the label rejected by the atomic create batch", async () => {
    const client = await connect();
    const failure = {
      field: "action.labelIds[1]",
      message: "Label is unavailable on this board. Choose an existing label",
    };
    const api = vi.fn(async () => respond(failure, 400));
    vi.stubGlobal("fetch", api);
    const result = await client.callTool({
      name: "janosik_create_card",
      arguments: {
        boardId: "b1",
        columnId: "col1",
        title: "T",
        labelIds: ["live", "deleted"],
        description: "Follow-up edit",
      },
    });
    expect(api).toHaveBeenCalledOnce();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      status: 400,
      ...failure,
    });
    expect(firstText(result)).toContain(failure.field);
    expect(firstText(result)).toContain(failure.message);
    await client.close();
  });

  it("maps a WIP conflict to an actionable error result", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_rename_board",
      arguments: { boardId: "b1", title: "X" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/limit/i);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      status: 409,
      conflict: "wip",
    });
    await client.close();
  });

  it("reports a missing card as an error, not a success", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_card",
      arguments: { boardId: "b1", cardId: "missing" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("not on board");
    await client.close();
  });

  it("does not register account-only tools", async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const removed of [
      "janosik_update_profile",
      "janosik_list_invitations",
      "janosik_accept_invitation",
      "janosik_decline_invitation",
    ]) {
      expect(names).not.toContain(removed);
    }
    await client.close();
  });

  it("refuses attachment upload unless filesystem access is enabled", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_upload_attachment",
      arguments: { cardId: "c1", filePath: "/tmp/anything" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/JANOSIK_MCP_ALLOW_FS/);
    await client.close();
  });

  it("continues an own diagnostic lookup across JSON and markdown pages", async () => {
    const client = await connect();
    const name = "janosik_find_own_logs",
      requestId = "own-code";
    const first = await client.callTool({
      name,
      arguments: { requestId, response_format: "markdown" },
    });
    expect(firstText(first)).toContain("nextCursor: " + "a".repeat(66));
    const cursor = "a".repeat(66);
    const second = await client.callTool({
      name,
      arguments: { requestId, response_format: "json", cursor },
    });
    expect(second.structuredContent).toEqual({
      records: [expect.objectContaining({ requestId })],
    });
    expect(calls.at(-1)?.query).toEqual({ requestId, cursor });
    const count = calls.length;
    expect(
      (
        await client.callTool({
          name,
          arguments: { requestId, cursor: "7:4321" },
        })
      ).isError,
    ).toBe(true);
    expect(calls).toHaveLength(count);
    await client.close();
  });

  // Successful writes complement the existing conflict, no-change and
  // validation probes. Keep the action (or the REST verb and resource) pinned
  // separately from the SDK and logging registrations.
  const b = { boardId: "b1" },
    col = { ...b, columnId: "col1" },
    card = { ...b, cardId: "k2" };
  const list = { ...card, checklistId: "cl1" },
    item = { ...list, itemId: "i1" };
  const label = { ...b, labelId: "label1" },
    link = { ...card, targetCardId: "k1", linkType: "blocks" };
  const member = { ...b, userId: "u2" },
    share = { ...b, shareId: "share-1" };
  const title = "private-probe",
    text = title,
    color = LABEL_COLORS[0];

  it.each<[string, Record<string, unknown>, string]>([
    ["rename_board", { ...b, title }, "RENAME_BOARD"],
    ["archive_board", b, "ARCHIVE_BOARD"],
    ["unarchive_board", b, "UNARCHIVE_BOARD"],
    ["archive_card", card, "ARCHIVE_CARD"],
    ["add_card_link", link, "ADD_CARD_LINK"],
    ["remove_card_link", link, "REMOVE_CARD_LINK"],
    ["add_checklist", { ...card, title }, "ADD_CHECKLIST"],
    ["add_checklist_item", { ...list, text }, "ADD_CHECKLIST_ITEM"],
    ["rename_checklist", { ...list, title }, "RENAME_CHECKLIST"],
    ["rename_checklist_item", { ...item, text }, "RENAME_CHECKLIST_ITEM"],
    [
      "set_checklist_item_done",
      { ...item, done: true },
      "SET_CHECKLIST_ITEM_DONE",
    ],
    ["create_column", { ...b, title }, "ADD_COLUMN"],
    ["rename_column", { ...col, title }, "RENAME_COLUMN"],
    ["duplicate_column", col, "DUPLICATE_COLUMN"],
    ["move_column", { ...col, position: 1 }, "MOVE_COLUMN"],
    [
      "set_column_accent",
      { ...col, accent: { type: "color", value: COVER_COLORS[0] } },
      "SET_COLUMN_ACCENT",
    ],
    ["set_column_wip_limit", { ...col, wipLimit: 4 }, "SET_COLUMN_WIP_LIMIT"],
    ["create_label", { ...b, name: title, color }, "ADD_LABEL"],
    ["rename_label", { ...label, name: title }, "RENAME_LABEL"],
    ["set_label_color", { ...label, color }, "SET_LABEL_COLOR"],
    ["set_card_label", { ...card, ...label, on: true }, "SET_CARD_LABEL"],
    ["set_card_assignee", { ...card, assigneeId: "u1" }, "SET_CARD_ASSIGN"],
    [
      "set_card_cover",
      { ...card, cover: { type: "color", value: COVER_COLORS[0] } },
      "SET_CARD_COVER",
    ],
    [
      "delete_attachment",
      { attachmentId: "att-1" },
      "DELETE /attachments/att-1",
    ],
    ["delete_comment", { commentId: "comment1" }, "DELETE /comments/comment1"],
    ["delete_board", b, "DELETE /boards/b1"],
    [
      "get_approval",
      { ...b, approvalId: "apr-1" },
      "GET /boards/b1/approvals/apr-1",
    ],
    [
      "invite_member",
      { ...b, email: "private-probe@example.test", role: "MEMBER" },
      "POST /boards/b1/members",
    ],
    [
      "update_member",
      { ...member, role: "VIEWER" },
      "PATCH /boards/b1/members/u2",
    ],
    ["remove_member", member, "DELETE /boards/b1/members/u2"],
    ["list_members", b, "GET /boards/b1/members"],
    ["list_labels", b, "GET /boards/b1"],
    ["list_shares", b, "GET /boards/b1/shares"],
    ["list_attachments", { cardId: "k2" }, "GET /cards/k2/attachments"],
    ["update_share", { ...share, title }, "PATCH /boards/b1/shares/share-1"],
    ["revoke_share", share, "DELETE /boards/b1/shares/share-1"],
  ])(
    "completes janosik_%s against its API route",
    async (tool, args, expected) => {
      if (tool === "remove_card_link")
        cardOverrides = {
          k2: {
            ...board().cards.k2,
            links: [{ id: "link1", targetCardId: "k1", type: "blocks" }],
          },
        };
      const api = globalThis.fetch;
      const observed: string[] = [];
      vi.stubGlobal("fetch", async (raw: string, init: RequestInit) => {
        const route =
          (init.method ?? "GET") +
          " " +
          new URL(raw).pathname.slice("/api/v1".length);
        if (route === "POST /boards/b1/commands") {
          observed.push(JSON.parse(String(init.body)).action.type);
          return respond({ seq: ++boardSeq, versions: { "board:b1": 2 } });
        }
        observed.push(route);
        if (
          route === "GET /boards/b1" ||
          route.includes("/approvals/") ||
          route === "GET /boards/b1/members"
        )
          return api(raw, init);
        if (
          route === "GET /boards/b1/shares" ||
          route === "GET /cards/k2/attachments"
        )
          return respond([]);
        if (
          route === "PATCH /boards/b1/members/u2" ||
          route === "POST /boards/b1/members"
        )
          return respond({
            userId: "u2",
            role: route.startsWith("PATCH") ? "VIEWER" : "MEMBER",
          });
        if (route === expected) return respond({ status: "ok" });
        return respond({}, 404);
      });
      const client = await connect();
      try {
        const result = await client.callTool({
          name: "janosik_" + tool,
          arguments: args,
        });
        expect(result.isError, firstText(result)).toBeFalsy();
        expect(observed.at(-1)).toBe(expected);
      } finally {
        await client.close();
      }
    },
  );

  it("uploads a fixture from an enabled local filesystem without logging its contents or path", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "private-probe-"));
    const filePath = path.join(root, "private-probe.png");
    const client = await connect({ allowFs: true });
    try {
      const bytes = Buffer.from("private-probe");
      await writeFile(filePath, bytes);
      let uploaded: FormData | undefined;
      vi.stubGlobal("fetch", async (raw: string, init: RequestInit) => {
        if (
          new URL(raw).pathname !== "/api/v1/cards/k2/attachments" ||
          init.method !== "POST"
        )
          return respond({}, 404);
        uploaded = init.body as FormData;
        return respond({ id: "attached", sizeBytes: bytes.length }, 201);
      });
      const result = await client.callTool({
        name: "janosik_upload_attachment",
        arguments: { cardId: "k2", filePath },
      });
      expect(result.isError, firstText(result)).toBeFalsy();
      expect(await (uploaded?.get("file") as Blob).text()).toBe(
        "private-probe",
      );
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns whoami as { user, token, session, server }", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_whoami",
      arguments: { response_format: "json" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      user: {
        id: "u1",
        email: "user@example.com",
        displayName: "Test user",
        avatarColor: "teal",
        emailVerifiedAt: 123,
        createdAt: 1,
      },
      token: { id: "tok1", name: "CI" },
      session: null,
      server: { version: "0.2.0", apiVersion: "1" },
    });
    expect(
      (result.structuredContent as { user: Record<string, unknown> }).user,
    ).not.toHaveProperty("token");
    await client.close();
  });

  it("starts a session and attaches X-Agent-Session to later writes", async () => {
    const client = await connect();
    const started = await client.callTool({
      name: "janosik_start_session",
      arguments: { boardId: "b1", name: "run-1", response_format: "json" },
    });
    expect(started.isError).toBeFalsy();
    expect(started.structuredContent).toMatchObject({
      session: { id: "sess-b1", boardId: "b1", status: "active" },
    });

    await client.callTool({
      name: "janosik_create_card",
      arguments: { boardId: "b1", columnId: "col1", title: "Attributed" },
    });
    const write = calls.find(
      (call) => call.path === "/boards/b1/commands/batch",
    );
    expect(write?.headers?.["X-Agent-Session"]).toBe("sess-b1");

    const heartbeat = await client.callTool({
      name: "janosik_heartbeat",
      arguments: { boardId: "b1", sessionId: "sess-b1", status: "idle" },
    });
    expect(heartbeat.isError).toBeFalsy();

    const ended = await client.callTool({
      name: "janosik_end_session",
      arguments: { boardId: "b1", sessionId: "sess-b1" },
    });
    expect(ended.isError).toBeFalsy();

    calls.length = 0;
    await client.callTool({
      name: "janosik_create_card",
      arguments: { boardId: "b1", columnId: "col1", title: "Unattributed" },
    });
    const after = calls.find(
      (call) => call.path === "/boards/b1/commands/batch",
    );
    expect(after?.headers?.["X-Agent-Session"]).toBeUndefined();
    await client.close();
  });

  it("reattaches the original session after reconnect and does not adopt a paused or foreign session", async () => {
    const name = "janosik_reattach_session";
    const original = await connect();
    const started = await original.callTool({
      name: "janosik_start_session",
      arguments: { boardId: "b1", idempotencyKey: "original-session-key" },
    });
    expect(started.structuredContent).toMatchObject({ resourceId: "sess-b1" });
    await original.close();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const current = new URL(input).pathname;
      if (current.endsWith("/foreign/heartbeat"))
        return respond({ code: "agent_session_invalid" }, 403);
      const response = await originalFetch(input, init);
      if (!current.endsWith("/paused/heartbeat")) return response;
      return respond({
        ...((await response.json()) as Record<string, unknown>),
        paused: true,
        pauseScope: "session",
      });
    });
    const client = await connect();
    const restored = await client.callTool({
      name,
      arguments: { boardId: "b1", sessionId: "sess-b1" },
    });
    expect(restored.structuredContent).toMatchObject({ resourceId: "sess-b1" });
    const paused = await client.callTool({
      name,
      arguments: { boardId: "b1", sessionId: "paused" },
    });
    expect(paused.structuredContent).toMatchObject({ code: "agent_paused" });
    const foreign = await client.callTool({
      name,
      arguments: { boardId: "b1", sessionId: "foreign" },
    });
    expect(foreign.structuredContent).toMatchObject({
      code: "agent_session_invalid",
    });
    const update = await client.callTool({
      name: "janosik_create_card",
      arguments: { boardId: "b1", columnId: "col1", title: "Work continues" },
    });
    expect(update.isError).toBeFalsy();
    const writes = calls.filter(
      (entry) => entry.path === "/boards/b1/commands/batch",
    );
    expect(writes[0]?.headers?.["X-Agent-Session"]).toBe("sess-b1");
    expect(
      calls.filter((entry) => entry.path === "/boards/b1/agent-sessions"),
    ).toHaveLength(1);
    expect(
      calls.find((entry) => entry.path.endsWith("/paused/heartbeat"))
        ?.headers?.["X-Agent-Session"],
    ).toBeUndefined();
    await client.close();
  });

  it("reads a scoped epic by ID or short link and reports ambiguous keys across boards", async () => {
    const originalFetch = globalThis.fetch;
    boardEpics = [
      {
        id: "epic-1",
        title: "Release",
        description: "Full epic description",
        issueNumber: 8,
        status: "active",
        color: "rose",
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === "/api/v1/boards/search") {
        expect(url.searchParams.get("references")).toBe("1");
        return respond({
          referenceMatches: [
            {
              kind: "epic",
              id: "epic-1",
              issueNumber: 8,
              title: "Release",
              boardId: "b1",
              boardTitle: "Alpha",
            },
            {
              kind: "epic",
              id: "epic-2",
              issueNumber: 8,
              title: "Other",
              boardId: "b2",
              boardTitle: "Beta",
            },
          ],
        });
      }
      if (url.pathname === "/api/v1/boards/b1/epics/epic-1") {
        return respond({
          boardId: "b1",
          epic: boardEpics[0],
          progress: { total: 3, open: 1, done: 2 },
          seq: 12,
          atSeq: 12,
          aggregateRevision: 15,
        });
      }
      return originalFetch(input, init);
    });
    const client = await connect({ appBase: "/app" });
    const name = "janosik_get_epic";
    for (const arguments_ of [
      { boardId: "b1", epicId: "epic-1" },
      { boardId: "b1", epicKey: "ep-8" },
      { link: "https://janosik.example/app/board/b1?epicKey=EP-8" },
      { link: "/app/board/b1?epic=epic-1" },
    ]) {
      const result = await client.callTool({ name, arguments: arguments_ });
      expect(result.structuredContent).toMatchObject({
        boardId: "b1",
        epic: { id: "epic-1", description: "Full epic description" },
        progress: { total: 3, done: 2 },
        seq: 12,
        aggregateRevision: 15,
        issueKey: "EP-8",
        epicPath: "/app/board/b1?epicKey=EP-8",
      });
    }
    const ambiguous = await client.callTool({
      name,
      arguments: { epicKey: "EP-8" },
    });
    expect(ambiguous.structuredContent).toMatchObject({
      code: "ambiguous_epic_key",
      matches: [{ boardId: "b1" }, { boardId: "b2" }],
    });
    expect(calls.every((entry) => entry.path !== "/boards/b1")).toBe(true);
    await client.close();
  });

  it("observes sessions in read-only mode without attaching them", async () => {
    const requested: URL[] = [];
    vi.stubGlobal("fetch", (raw: string, init?: RequestInit) => {
      const url = new URL(raw);
      requested.push(url);
      expect(init?.method).toBe("GET");
      expect(
        (init?.headers as Record<string, string>)["X-Agent-Session"],
      ).toBeUndefined();
      const session = {
        id: "observe-1",
        userId: "u2",
        apiTokenId: "token-record-id",
        boardId: "b1",
        name: "Observer sample",
        status: "waiting_approval",
        stale: true,
        paused: true,
        pauseScope: "board",
        lastHeartbeatAt: 1,
        startedAt: 1,
        currentCardId: "k1",
        cardTitle: "First",
        cardIssueKey: "JC-010",
      };
      return Promise.resolve(
        respond(
          url.pathname.endsWith("/observe-1")
            ? session
            : [session, { ...session, id: "observe-2" }],
        ),
      );
    });
    const client = await connect({
      appBase: "/app",
      readOnly: true,
      toolsets: new Set(["sessions"]),
    });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "janosik_get_agent_session",
      "janosik_list_agent_sessions",
    ]);
    const list = await client.callTool({
      name: "janosik_list_agent_sessions",
      arguments: { boardId: "b1", limit: 1, activeOnly: true },
    });
    expect(list.structuredContent).toMatchObject({
      sessions: [
        {
          id: "observe-1",
          stale: true,
          paused: true,
          status: "waiting_approval",
        },
      ],
      count: 1,
      has_more: true,
    });
    expect(requested[0]?.searchParams.get("limit")).toBe("2");
    expect(requested[0]?.searchParams.get("active")).toBe("1");
    const detail = await client.callTool({
      name: "janosik_get_agent_session",
      arguments: { boardId: "b1", sessionId: "observe-1" },
    });
    expect(detail.structuredContent).toMatchObject({
      session: { id: "observe-1", currentCardId: "k1" },
      cardPath: "/app/board/b1?cardKey=JC-010",
    });
    await client.close();
  });

  it("reads comment revisions through the scoped route and retains its cursor and history markers", async () => {
    const urls: URL[] = [];
    vi.stubGlobal("fetch", (raw: string) => {
      const url = new URL(raw);
      urls.push(url);
      if (url.pathname.includes("/wrong-card/"))
        return Promise.resolve(respond({ code: "not_found" }, 404));
      const first = !url.searchParams.has("cursor");
      return Promise.resolve(
        respond({
          items: [
            {
              id: first ? "rev-2" : "rev-1",
              revisionNumber: first ? 2 : 1,
              createdAt: 20,
              cause: "edit",
              actorType: "human",
              editorName: "Owner",
              beforeText: "before",
              afterText: "after",
            },
          ],
          nextCursor: first ? "next-revision" : null,
          historyIncomplete: true,
          historyIncompleteReason: "legacy_cutover",
        }),
      );
    });
    const client = await connect({
      readOnly: true,
      toolsets: new Set(["comments"]),
    });
    const name = "janosik_list_comment_revisions";
    const args = { cardId: "k1", commentId: "comment-1", limit: 1 };
    const first = await client.callTool({ name, arguments: args });
    expect(first.structuredContent).toMatchObject({
      revisions: [
        {
          id: "rev-2",
          beforeText: "before",
          afterText: "after",
          cause: "edit",
        },
      ],
      next_cursor: "next-revision",
      historyIncomplete: true,
      historyIncompleteReason: "legacy_cutover",
    });
    expect(firstText(first)).toContain("Owner");
    expect(urls[0]?.pathname).toBe(
      "/api/v1/cards/k1/comments/comment-1/revisions",
    );
    const last = await client.callTool({
      name,
      arguments: { ...args, cursor: "next-revision" },
    });
    expect(last.structuredContent).toMatchObject({
      revisions: [{ id: "rev-1" }],
      next_cursor: null,
    });
    const denied = await client.callTool({
      name,
      arguments: { ...args, cardId: "wrong-card" },
    });
    expect(denied.structuredContent).toMatchObject({ status: 404 });
    expect(urls).toHaveLength(3);
    await client.close();
  });

  it("scopes X-Agent-Session to the board that owns it", async () => {
    const client = await connect();
    const a = await client.callTool({
      name: "janosik_start_session",
      arguments: { boardId: "b1", response_format: "json" },
    });
    expect(a.structuredContent).toMatchObject({
      session: { id: "sess-b1" },
    });

    calls.length = 0;
    await client.callTool({
      name: "janosik_create_card",
      arguments: { boardId: "b2", columnId: "col1", title: "Elsewhere" },
    });
    const writeB = calls.find(
      (call) => call.path === "/boards/b2/commands/batch",
    );
    expect(writeB?.headers?.["X-Agent-Session"]).toBeUndefined();

    const b = await client.callTool({
      name: "janosik_start_session",
      arguments: { boardId: "b2", response_format: "json" },
    });
    expect(b.structuredContent).toMatchObject({
      session: { id: "sess-b2" },
    });

    calls.length = 0;
    await client.callTool({
      name: "janosik_create_card",
      arguments: { boardId: "b1", columnId: "col1", title: "Back on A" },
    });
    const writeA = calls.find(
      (call) => call.path === "/boards/b1/commands/batch",
    );
    expect(writeA?.headers?.["X-Agent-Session"]).toBe("sess-b1");
    await client.close();
  });

  it("leaves the account-level groups out by default", async () => {
    const client = await connect({ toolsets: new Set(DEFAULT_TOOLSETS) });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("janosik_create_card");
    for (const optIn of [
      "janosik_whoami",
      "janosik_invite_member",
      "janosik_create_share",
    ]) {
      expect(names).not.toContain(optIn);
    }
    await client.close();
  });

  it("checks attachment write permission before contacting the API", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_download_attachment",
      arguments: { attachmentId: "file-1", outputPath: "out.bin" },
    });
    expect(result.structuredContent).toMatchObject({
      code: "filesystem_error",
    });
    expect(firstText(result)).toMatch(/JANOSIK_MCP_ALLOW_FS/);
    expect(calls).toEqual([]);
    await client.close();
  });

  const attachmentWriteModes = [false];
  if (process.platform === "linux" && ["x64", "arm64"].includes(process.arch)) {
    attachmentWriteModes.push(true);
  }

  it.each(attachmentWriteModes)(
    "fetches the attachment only for a new file (confined: %s)",
    async (confined) => {
      const root = await mkdtemp(path.join(tmpdir(), "janosik-attachment-"));
      const fetch = vi.fn(() =>
        Promise.resolve(new Response("test attachment")),
      );
      vi.stubGlobal("fetch", fetch);
      const client = await connect({
        allowFs: true,
        fsRoot: confined ? root : null,
      });
      try {
        const name = "out.txt";
        const outputPath = confined ? name : path.join(root, name);
        const args = { attachmentId: "file-1", outputPath };
        const tool = "janosik_download_attachment";
        const written = await client.callTool({ name: tool, arguments: args });
        expect(written.isError).toBeFalsy();
        expect(await readFile(path.join(root, name), "utf8")).toBe(
          "test attachment",
        );

        const sameTarget = await client.callTool({
          name: tool,
          arguments: args,
        });
        expect(firstText(sameTarget)).toMatch(/already exists/);
        if (confined) {
          const outside = await client.callTool({
            name: tool,
            arguments: { ...args, outputPath: "../outside.txt" },
          });
          expect(firstText(outside)).toMatch(/outside the allowed root/);
        }
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        await client.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("registers only read-only tools in read-only mode", async () => {
    const client = await connect({ readOnly: true });
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint)).toBe(true);
    expect(tools.map((tool) => tool.name)).toContain("janosik_export_board");
    const exportResult = await client.callTool({
      name: "janosik_export_board",
      arguments: { boardId: "b1", response_format: "json" },
    });
    expect(exportResult.isError).toBeFalsy();
    const fileResult = await client.callTool({
      name: "janosik_export_board",
      arguments: { boardId: "b1", outputPath: "/tmp/export.json" },
    });
    expect(fileResult.isError).toBe(true);
    expect(firstText(fileResult)).toMatch(/read-only mode/);
    expect(tools.map((tool) => tool.name)).not.toContain(
      "janosik_download_attachment",
    );
    await client.close();
  });

  it.each([
    {
      allowFs: false,
      readOnly: false,
      message: /Filesystem access is disabled/,
    },
    { allowFs: true, readOnly: true, message: /read-only mode/ },
  ])(
    "keeps card reads available but refuses file output with $message",
    async ({ message, ...config }) => {
      const client = await connect(config);
      const { tools } = await client.listTools();
      for (const name of [
        "janosik_get_card",
        "janosik_get_run",
        "janosik_get_approval",
      ]) {
        const tool = tools.find((entry) => entry.name === name);
        expect(tool?.inputSchema.properties).toHaveProperty("outputPath");
        expect(tool?.annotations?.readOnlyHint).toBe(true);
      }

      const args = { boardId: "b1", cardId: "k1" };
      const inline = await client.callTool({
        name: "janosik_get_card",
        arguments: args,
      });
      expect(inline.structuredContent).toMatchObject({ card: { id: "k1" } });
      const file = await client.callTool({
        name: "janosik_get_card",
        arguments: { ...args, outputPath: "refused.json" },
      });
      expect(file.isError).toBe(true);
      expect(firstText(file)).toMatch(message);
      await client.close();
    },
  );

  it("marks optional document output as writable when local writes are enabled", async () => {
    const client = await connect({ allowFs: true, readOnly: false });
    const { tools } = await client.listTools();
    for (const name of [
      "janosik_get_card",
      "janosik_get_run",
      "janosik_get_approval",
    ]) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool?.inputSchema.properties).toHaveProperty("outputPath");
      expect(tool?.annotations?.readOnlyHint).toBe(false);
    }
    await client.close();
  });

  it("reports a command that changed nothing as an error", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_set_checklist_item_done",
      arguments: {
        boardId: "b1",
        cardId: "k1",
        checklistId: "nope",
        itemId: "nope",
        done: true,
      },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/nothing changed/i);
    await client.close();
  });

  it("refuses an id that would re-target the request path", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_delete_comment",
      arguments: { commentId: "../boards/b1?" },
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
    await client.close();
  });

  it("validates create_card fields before the card exists", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_create_card",
      arguments: {
        boardId: "b1",
        columnId: "col1",
        title: "T",
        dueDate: "next friday",
      },
    });
    expect(result.isError).toBe(true);
    expect(
      calls.some((call) => call.path.startsWith("/boards/b1/commands")),
    ).toBe(false);
    await client.close();
  });

  it("reports a failed batch without claiming the card exists", async () => {
    rejectDueDateWrite = true;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_create_card",
      arguments: {
        boardId: "b1",
        columnId: "col1",
        title: "T",
        dueDate: "2026-11-01T09:00:00Z",
      },
    });
    expect(result.isError).toBe(true);
    // The batch is atomic: the card was not created, so a plain retry is
    // safe — the error must not tell the agent a card now exists.
    expect(firstText(result)).toMatch(/500|boom/i);
    expect(firstText(result)).not.toMatch(/was created/);
    await client.close();
  });

  it("moves a card through the targeted intent and retries only that card", async () => {
    staleWrites = 1;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "k1", position: 2 },
    });
    expect(result.isError).toBeFalsy();
    const writes = calls.filter(
      (call) => call.path === "/boards/b1/cards/k1/move",
    );
    expect(writes).toHaveLength(2);
    const last = writes[1]!.body as {
      ifMatch?: number;
      ifMatchVersions: Record<string, number>;
      commandId: string;
    };
    expect(last.ifMatch).toBeUndefined();
    expect(last.ifMatchVersions).toHaveProperty("card:k1");
    // No full board read: only the one-card context.
    expect(calls.some((call) => call.path === "/boards/b1")).toBe(false);
    expect(
      calls.filter((call) => call.path === "/boards/b1/cards/k1/context"),
    ).toHaveLength(2);
    // The retry reuses the idempotency key; the first intent never applied.
    expect((writes[0]!.body as { commandId: string }).commandId).toBe(
      last.commandId,
    );
    await client.close();
  });

  it("keeps expectedVersion as the explicit full-board CAS mode", async () => {
    const client = await connect();
    const expected = boardSeq;
    const result = await client.callTool({
      name: "janosik_move_card",
      arguments: {
        boardId: "b1",
        cardId: "k1",
        position: 2,
        expectedVersion: expected,
      },
    });
    expect(result.isError).toBeFalsy();
    const write = calls.find((call) => call.path === "/boards/b1/commands");
    expect(write?.body).toMatchObject({ ifMatch: expected });
    expect(calls.some((call) => call.path === "/boards/b1/cards/k1/move")).toBe(
      false,
    );
    await client.close();
  });

  it("updates a card through the targeted PATCH without reading the board", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_update_card",
      arguments: { boardId: "b1", cardId: "k1", description: "mine" },
    });
    expect(result.isError).toBeFalsy();
    expect(calls.some((call) => call.path === "/boards/b1")).toBe(false);
    const patch = calls.find(
      (call) => call.path === "/boards/b1/cards/k1" && call.method === "PATCH",
    );
    expect(patch?.body).toMatchObject({
      description: "mine",
      ifMatchVersions: { "card:k1": expect.any(Number) },
    });
    expect((patch?.body as { ifMatch?: number }).ifMatch).toBeUndefined();
    await client.close();
  });

  it("retries a patch version conflict on the same card only", async () => {
    staleWrites = 1;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_update_card",
      arguments: { boardId: "b1", cardId: "k1", title: "Renamed" },
    });
    expect(result.isError).toBeFalsy();
    const writes = calls.filter(
      (call) => call.path === "/boards/b1/cards/k1" && call.method === "PATCH",
    );
    expect(writes).toHaveLength(2);
    expect(calls.some((call) => call.path === "/boards/b1")).toBe(false);
    expect((writes[0]!.body as { commandId: string }).commandId).toBe(
      (writes[1]!.body as { commandId: string }).commandId,
    );
    await client.close();
  });

  it("claims a card through the targeted intent without reading the board", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_claim_card",
      arguments: { boardId: "b1", cardId: "k1", leaseMs: 60_000 },
    });
    expect(result.isError).toBeFalsy();
    expect(calls.some((call) => call.path === "/boards/b1")).toBe(false);
    const claim = calls.find(
      (call) => call.path === "/boards/b1/cards/k1/claim",
    );
    expect(claim?.body).toMatchObject({
      leaseMs: 60_000,
      ifMatchVersions: { "card:k1": expect.any(Number) },
    });
    expect((claim?.body as { ifMatch?: number }).ifMatch).toBeUndefined();
    await client.close();
  });

  it("falls back to the command API on a pre-200.7 server", async () => {
    intentEndpointMissing = true;
    const client = await connect();
    for (const [name, arguments_] of [
      ["janosik_claim_card", { cardId: "k1", leaseMs: 60_000 }],
      ["janosik_move_card", { cardId: "k1", position: 1 }],
      ["janosik_update_card", { cardId: "k1", title: "Legacy" }],
      [
        "janosik_update_card",
        {
          cardId: "k1",
          description: "Legacy text",
          expectedDescription: "original",
        },
      ],
      ["janosik_release_card", { cardId: "k1" }],
    ] as const) {
      const result = await client.callTool({
        name,
        arguments: { boardId: "b1", ...arguments_ },
      });
      expect(result.isError).toBeFalsy();
    }
    expect(
      calls.filter(
        (call) => call.path === "/boards/b1/commands" && call.method === "POST",
      ).length,
    ).toBeGreaterThanOrEqual(5);
    await client.close();
  });

  it("reports a genuine missing card on an intent-capable server", async () => {
    const client = await connect();
    for (const [name, extra] of [
      ["janosik_move_card", { position: 1 }],
      ["janosik_update_card", { title: "X" }],
      ["janosik_claim_card", { leaseMs: 60_000 }],
      ["janosik_release_card", {}],
    ] as const) {
      const result = await client.callTool({
        name,
        arguments: { boardId: "b1", cardId: "missing", ...extra },
      });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain("not on board");
    }
    expect(
      calls.some(
        (call) => call.path === "/boards/b1/commands" && call.method === "POST",
      ),
    ).toBe(false);
    await client.close();
  });

  it("refuses a compare-and-set update when the description changed", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_update_card",
      arguments: {
        boardId: "b1",
        cardId: "k1",
        description: "mine",
        expectedDescription: "what I read earlier",
      },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/changed since you read it/);
    expect(calls.some((call) => call.path === "/boards/b1/commands")).toBe(
      false,
    );
    await client.close();
  });

  it("finds archived cards when include_archived is set", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_search_cards",
      arguments: { boardId: "b1", query: "zebra", include_archived: true },
    });
    expect(result.structuredContent).toMatchObject({
      results: [{ id: "k9", archived: true }],
    });
    await client.close();
  });

  it("refuses an oversized JSON board instead of truncating it", async () => {
    const client = await connect();
    const whole = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b2", response_format: "json" },
    });
    expect(whole.isError).toBe(true);
    expect(firstText(whole)).toMatch(/columnId/);

    const slice = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", columnId: "col2", response_format: "json" },
    });
    const board = (slice.structuredContent as { board: { columns: unknown[] } })
      .board;
    expect(board.columns).toHaveLength(1);
    await client.close();
  });

  it("projects a board in summary mode without the descriptions", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", detail: "summary", response_format: "json" },
    });
    expect(result.isError).toBeFalsy();
    const summary = (
      result.structuredContent as {
        board: { cards: Record<string, Record<string, unknown>> };
      }
    ).board;
    const k1 = summary.cards.k1!;
    expect(k1).not.toHaveProperty("description");
    expect(k1.descriptionChars).toBe("original".length);
    expect(k1.columnId).toBe("col1");
    // The markdown form flags that it is a summary (the JSON is the payload).
    const markdown = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", detail: "summary" },
    });
    expect(firstText(markdown)).toMatch(/summary/i);
    await client.close();
  });

  it("projects a Done source as no longer blocking", async () => {
    cardOverrides = {
      k2: {
        id: "k2",
        title: "Widget task",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
        links: [{ id: "lk", type: "blocks", targetCardId: "k1" }],
      },
    };
    boardWorkflow = {
      schemaVersion: 1,
      enabled: false,
      initialColumnId: "col1",
      doneColumnIds: ["col1"],
      transitions: [],
    };
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", detail: "summary", response_format: "json" },
    });
    expect(result.isError).toBeFalsy();
    const summary = (
      result.structuredContent as {
        board: { cards: Record<string, { blocked: boolean }> };
      }
    ).board;
    // k2 sits in the configured Done column, so its stored row no longer
    // lights k1's blocked flag.
    expect(summary.cards.k1!.blocked).toBe(false);
    await client.close();
  });

  it("adds a description snippet in full search mode", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_search_cards",
      arguments: { boardId: "b1", query: "first", detail: "full" },
    });
    expect(result.structuredContent).toMatchObject({
      results: [{ id: "k1", description: "original" }],
    });
    await client.close();
  });

  it("omits the description in the default search mode", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_search_cards",
      arguments: { boardId: "b1", query: "first" },
    });
    const results = (result.structuredContent as { results: unknown[] })
      .results;
    expect(results).toHaveLength(1);
    expect(results[0]).not.toHaveProperty("description");
    await client.close();
  });

  it("posts a typed comment and forwards its idempotency key", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_add_comment",
      arguments: {
        cardId: "k1",
        text: "stuck",
        kind: "blocker",
        idempotencyKey: "comment-key-1",
      },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      resourceId: "cm1",
    });
    const call = calls.find(
      (entry) => entry.path === "/cards/k1/comments" && entry.method === "POST",
    );
    expect(call?.body).toMatchObject({ text: "stuck", kind: "blocker" });
    expect(call?.headers?.["Idempotency-Key"]).toBe("comment-key-1");
    expect(calls.some((entry) => entry.path === "/boards/b1")).toBe(false);
    expect(firstText(result)).toMatch(/blocker/);
    await client.close();
  });

  it.each([undefined, "original-comment-key"])(
    "reports a lost comment response and exposes the original replay key (%s)",
    async (idempotencyKey) => {
      const byKey = new Map<string, { id: string; text: string }>();
      const keys: string[] = [];
      let loseResponse = true;
      const fetch = vi.fn((_input: string, init?: RequestInit) => {
        if (init?.method !== "POST") {
          return Promise.resolve(
            respond({
              items: [...byKey.values()],
              nextCursor: null,
            }),
          );
        }
        const key = (init.headers as Record<string, string>)[
          "Idempotency-Key"
        ]!;
        keys.push(key);
        if (!byKey.has(key)) {
          byKey.set(key, { id: "comment-1", text: "Result saved" });
        }
        if (loseResponse) return Promise.reject(new TypeError("fetch failed"));
        return Promise.resolve(respond(byKey.get(key), 201));
      });
      vi.stubGlobal("fetch", fetch);
      const original = await connect();
      const name = "janosik_add_comment";
      const comment = { cardId: "k1", text: "Result saved" };
      const lost = await original.callTool({
        name,
        arguments: {
          ...comment,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
      });
      await original.close();
      expect(lost.isError).toBe(true);
      expect(lost.structuredContent).toMatchObject({
        code: "unknown_write_outcome",
        retryable: false,
        idempotencyKey: keys[0],
      });
      expect(keys).toEqual([keys[0], keys[0]]);
      expect(firstText(lost)).toMatch(/read back/i);
      expect(byKey.size).toBe(1);

      loseResponse = false;
      const reconnected = await connect();
      const observed = await reconnected.callTool({
        name: "janosik_list_comments",
        arguments: { cardId: "k1", response_format: "json" },
      });
      expect(observed.structuredContent).toMatchObject({
        comments: [{ id: "comment-1", text: "Result saved" }],
      });
      const replay = await reconnected.callTool({
        name,
        arguments: { ...comment, idempotencyKey: keys[0] },
      });
      expect(replay.structuredContent).toMatchObject({
        ok: true,
        resourceId: "comment-1",
      });
      expect(keys).toEqual([keys[0], keys[0], keys[0]]);
      expect(byKey.size).toBe(1);
      await reconnected.close();
    },
  );

  it("retains the write key after a gateway timeout and leaves read errors retryable", async () => {
    const fetch = vi.fn((_input: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Promise.resolve(respond({ message: "Gateway timeout" }, 504))
        : Promise.reject(new TypeError("fetch failed")),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const write = await client.callTool({
      name: "janosik_create_board",
      arguments: { title: "Test", idempotencyKey: "create-board-key" },
    });
    expect(write.structuredContent).toMatchObject({
      code: "unknown_write_outcome",
      status: 504,
      retryable: false,
      idempotencyKey: "create-board-key",
    });
    const read = await client.callTool({
      name: "janosik_list_boards",
      arguments: {},
    });
    expect(read.structuredContent).toMatchObject({
      code: "network_error",
      retryable: true,
    });
    expect(fetch).toHaveBeenCalledTimes(4);
    await client.close();
  });

  it.each([
    {
      tool: "janosik_list_comments",
      scope: { cardId: "k1", kind: "evidence" },
      field: "comments",
      format: "markdown",
    },
    {
      tool: "janosik_list_comments",
      scope: { cardId: "k1", kind: "evidence" },
      field: "comments",
      format: "json",
    },
    {
      tool: "janosik_card_activity",
      scope: { cardId: "k1" },
      field: "activity",
      format: "markdown",
    },
    {
      tool: "janosik_board_activity",
      scope: { boardId: "b1" },
      field: "activity",
      format: "json",
    },
  ])(
    "returns whole items and the continuation for $tool ($format)",
    async ({ tool, scope, field, format }) => {
      const rows = Array.from({ length: 5 }, (_, index) => {
        const id = `item-${index}`;
        const text = "text ".repeat(1_990);
        return field === "comments"
          ? {
              id,
              createdAt: 20 - index,
              authorId: "u1",
              kind: "evidence",
              text,
            }
          : {
              id,
              at: 20 - index,
              actorId: "u1",
              type: "UPDATE_CARD",
              detail: text,
            };
      });
      const requested: URL[] = [];
      vi.stubGlobal("fetch", (raw: string) => {
        const url = new URL(raw);
        requested.push(url);
        const offset = Number(url.searchParams.get("cursor") ?? 0);
        const length = Number(url.searchParams.get("limit") ?? 20);
        const items = rows.slice(offset, offset + length);
        const next = offset + items.length;
        return Promise.resolve(
          respond({
            items,
            nextCursor: next < rows.length ? String(next) : null,
          }),
        );
      });
      const client = await connect();
      let cursor: string | null = null;
      const retrieved: unknown[] = [];
      do {
        const page = await client.callTool({
          name: tool,
          arguments: {
            ...scope,
            limit: 5,
            ...(cursor ? { cursor } : {}),
            response_format: format,
          },
        });
        expect(page.isError).toBeFalsy();
        expect(firstText(page).length).toBeLessThanOrEqual(25_000);
        const result = page.structuredContent as Record<string, unknown> & {
          next_cursor: string | null;
        };
        retrieved.push(...(result[field] as unknown[]));
        cursor = result.next_cursor;
        if (cursor && format === "markdown")
          expect(firstText(page)).toContain("next_cursor");
      } while (cursor && retrieved.length < rows.length);
      expect(retrieved).toEqual(rows);
      expect(cursor).toBeNull();
      if (field === "comments") {
        expect(
          requested.every((url) => url.searchParams.get("kind") === "evidence"),
        ).toBe(true);
      }
      await client.close();
    },
  );

  it("preserves the position and full export of one oversized activity entry", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "janosik-activity-"));
    const outputPath = path.join(root, "activity.json");
    const text = "value ".repeat(5_000);
    const entry = {
      id: "oversized",
      at: 13,
      actorId: "u1",
      type: "UPDATE_CARD",
      changes: [{ field: "description", from: "", to: text }],
    };
    vi.stubGlobal("fetch", () =>
      Promise.resolve(respond({ items: [entry], nextCursor: "server-cursor" })),
    );
    const client = await connect({ allowFs: true });
    const name = "janosik_card_activity";
    const args = { cardId: "k1", limit: 1 };
    try {
      const page = await client.callTool({ name, arguments: args });
      expect(page.structuredContent).toEqual({
        activity: [{ id: "oversized" }],
        next_cursor: "server-cursor",
        omitted_item_id: "oversized",
        truncated: true,
      });
      expect(firstText(page)).toContain("server-cursor");
      const saved = await client.callTool({
        name,
        arguments: { ...args, outputPath },
      });
      expect(saved.structuredContent).toMatchObject({ ok: true, outputPath });
      expect(JSON.parse(await readFile(outputPath, "utf8"))).toEqual({
        activity: [entry],
        next_cursor: "server-cursor",
      });
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds a card by a checklist item", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_search_cards",
      arguments: { boardId: "b1", query: "widget migration" },
    });
    expect(result.structuredContent).toMatchObject({ results: [{ id: "k2" }] });
    await client.close();
  });

  it("includes cards whose comments match the query", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_search_cards",
      arguments: { boardId: "b1", query: "incomment" },
    });
    expect(result.structuredContent).toMatchObject({ results: [{ id: "k1" }] });
    await client.close();
  });

  it("searches one board with a server-side limit and puts the exact key first", async () => {
    const current = board();
    cardOverrides.k1 = { ...current.cards.k1, title: "Text contains JC-313" };
    cardOverrides.k2 = {
      ...current.cards.k2,
      issueKey: "JC-313",
      labelIds: ["label-1"],
      assigneeId: "u2",
      priority: "low",
    };
    const client = await connect();
    const name = "janosik_search_cards";
    const result = await client.callTool({
      name,
      arguments: {
        boardId: "b1",
        query: "jc-313",
        limit: 1,
        labelId: "label-1",
        assigneeId: "u2",
        priority: "low",
      },
    });
    expect(result.structuredContent).toMatchObject({
      results: [
        { id: "k2", issueKey: "JC-313", cardPath: "/board/b1?cardKey=JC-313" },
      ],
    });
    expect(calls).toMatchObject([
      {
        path: "/boards/b1/search/cards",
        query: {
          q: "jc-313",
          limit: "1",
          labelId: "label-1",
          assigneeId: "u2",
          priority: "low",
        },
      },
    ]);
    await client.close();
  });

  it("resolves card links by ID or key on the named board, including archived cards", async () => {
    cardOverrides.k9 = { ...board().cards.k9, issueKey: "JC-009" };
    const client = await connect();
    const name = "janosik_search_cards";
    for (const reference of ["cardKey=jc-009", "card=k9"]) {
      const result = await client.callTool({
        name,
        arguments: {
          query: `https://janosik.example/app/board/b1?${reference}`,
        },
      });
      expect(result.structuredContent).toMatchObject({
        results: [{ id: "k9", boardId: "b1", archived: true }],
      });
    }
    const inaccessible = await client.callTool({
      name,
      arguments: { query: "/app/board/denied?card=k9" },
    });
    expect(inaccessible.structuredContent).toMatchObject({ status: 403 });
    const conflict = await client.callTool({
      name,
      arguments: { boardId: "b2", query: "/app/board/b1?card=k9" },
    });
    expect(conflict.isError).toBe(true);
    expect(calls.map((entry) => entry.path)).toEqual([
      "/boards/b1/search/cards",
      "/boards/b1/search/cards",
      "/boards/denied/search/cards",
    ]);
    await client.close();
  });

  it("combines bounded search across boards and uses IDs-only on an older API", async () => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const response = await originalFetch(input, init);
      if (new URL(input).pathname !== "/api/v1/boards") return response;
      const boards = (await response.json()) as Array<{ id: string }>;
      return respond([...boards, { id: "b2" }]);
    });
    const client = await connect();
    const name = "janosik_search_cards";
    const across = await client.callTool({
      name,
      arguments: { query: "incomment", limit: 1 },
    });
    expect(across.structuredContent).toMatchObject({ results: [{ id: "k1" }] });
    expect(
      calls.some((entry) => entry.path === "/boards/b2/search/cards"),
    ).toBe(true);
    expect(
      calls.every(
        (entry) =>
          entry.path === "/boards" || entry.path.endsWith("/search/cards"),
      ),
    ).toBe(true);
    calls.length = 0;
    legacySearchOnly = true;
    const fallback = await client.callTool({
      name,
      arguments: { boardId: "b1", query: "incomment" },
    });
    expect(fallback.structuredContent).toMatchObject({
      results: [{ id: "k1" }],
    });
    expect(calls.at(-1)).toMatchObject({
      path: "/boards/b1/search",
      query: { q: "incomment", includeMatches: "0" },
    });
    await client.close();
  });

  it("reports search API failures instead of silently omitting comment matches", async () => {
    searchFailure = 429;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_search_cards",
      arguments: { boardId: "b1", query: "incomment" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/rate limit/i);
    await client.close();
  });

  it("returns the board version so a write can pin it", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", response_format: "json" },
    });
    expect(result.structuredContent).toMatchObject({ seq: boardSeq });
    await client.close();
  });

  it("pins a write to expectedVersion as an ifMatch precondition", async () => {
    const client = await connect();
    // The fake advances `boardSeq` as it applies, so capture it first.
    const version = boardSeq;
    await client.callTool({
      name: "janosik_set_card_priority",
      arguments: {
        boardId: "b1",
        cardId: "k1",
        priority: "high",
        expectedVersion: version,
      },
    });
    const write = calls.find((call) => call.path === "/boards/b1/commands");
    expect((write?.body as { ifMatch?: number }).ifMatch).toBe(version);
    await client.close();
  });

  it("refuses a write pinned to a stale version", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_set_card_priority",
      arguments: {
        boardId: "b1",
        cardId: "k1",
        priority: "high",
        expectedVersion: boardSeq - 1,
      },
    });
    expect(result.isError).toBe(true);
    await client.close();
  });

  it("reuses a client id as the idempotency key on a create retry", async () => {
    const client = await connect();
    const args = {
      boardId: "b1",
      columnId: "col1",
      cardId: "my-card",
      title: "Stable",
    };
    await client.callTool({ name: "janosik_create_card", arguments: args });
    await client.callTool({ name: "janosik_create_card", arguments: args });
    const writes = calls.filter(
      (call) => call.path === "/boards/b1/commands/batch",
    );
    expect(writes).toHaveLength(2);
    expect(
      writes.map(
        (call) =>
          (call.body as { commands: Array<{ commandId: string }> }).commands[0]!
            .commandId,
      ),
    ).toEqual(["my-card", "my-card"]);
    expect(
      writes.map(
        (call) =>
          (
            call.body as {
              commands: Array<{ action: { newCardId: string } }>;
            }
          ).commands[0]!.action.newCardId,
      ),
    ).toEqual(["my-card", "my-card"]);
    await client.close();
  });

  it("reuses field command keys when a create-card call is retried", async () => {
    const client = await connect();
    const args = {
      boardId: "b1",
      columnId: "col1",
      cardId: "stable-card",
      title: "Stable",
      description: "Details",
      priority: "high",
    };
    await client.callTool({ name: "janosik_create_card", arguments: args });
    await client.callTool({ name: "janosik_create_card", arguments: args });
    const batches = calls.filter(
      (call) => call.path === "/boards/b1/commands/batch",
    );
    const keys = batches.map((call) =>
      (call.body as { commands: Array<{ commandId: string }> }).commands.map(
        (command) => command.commandId,
      ),
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual(keys[1]);
    expect(new Set(keys[0]).size).toBe(3);
    expect(keys[0]?.every((key) => key.length <= 64)).toBe(true);
    await client.close();
  });

  it("keeps a long client entity id within the command-id limit", async () => {
    const client = await connect();
    const cardId = "x".repeat(128);
    await client.callTool({
      name: "janosik_create_card",
      arguments: { boardId: "b1", columnId: "col1", cardId, title: "Long id" },
    });
    const batch = calls.find(
      (call) => call.path === "/boards/b1/commands/batch",
    );
    const command = (
      batch?.body as {
        commands: Array<{ commandId: string; action: { newCardId: string } }>;
      }
    ).commands[0]!;
    expect(command.action.newCardId).toBe(cardId);
    expect(command.commandId.length).toBeLessThanOrEqual(64);
    await client.close();
  });

  it("refuses to move a card into Done with an unticked Definition of Done", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "k3", toColumnId: "col2" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/Definition of Done/i);
    expect(calls.some((call) => call.path === "/boards/b1/commands")).toBe(
      false,
    );
    await client.close();
  });

  it("refuses to move a card into Done without an evidence comment", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "k4", toColumnId: "col2" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/evidence/i);
    await client.close();
  });

  it("rechecks the current task contract after a human edit (TASK-177.4)", async () => {
    const client = await connect();
    // The agent sets a contract.
    const set = await client.callTool({
      name: "janosik_set_card_task_spec",
      arguments: {
        boardId: "b1",
        cardId: "k1",
        definitionOfDone: ["agent item"],
      },
    });
    expect(set.isError).toBeFalsy();

    // A human replaces the contract through the card dialog; the next tool
    // call must read that saved version, not the one the agent remembered.
    cardOverrides = {
      k1: {
        id: "k1",
        title: "First",
        labelIds: [],
        definitionOfDone: ["human-edited item"],
        createdAt: 1,
        updatedAt: 2,
      },
    };
    // The MCP read shows the human's item, not the agent's original one.
    const read = await client.callTool({
      name: "janosik_get_card",
      arguments: { boardId: "b1", cardId: "k1" },
    });
    expect(firstText(read)).toContain("human-edited item");
    expect(firstText(read)).not.toContain("agent item");

    const blocked = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "k1", toColumnId: "col2" },
    });
    expect(blocked.isError).toBe(true);
    expect(firstText(blocked)).toMatch(/evidence/i);
    expect(
      calls.some(
        (call) =>
          call.path === "/boards/b1/commands" &&
          (call.body as { action?: { type?: string } }).action?.type ===
            "MOVE_CARD",
      ),
    ).toBe(false);

    // The human clears it: with no contract the DoD gate no longer binds and
    // the move goes through against the fresh board.
    cardOverrides = {
      k1: {
        id: "k1",
        title: "First",
        labelIds: [],
        createdAt: 1,
        updatedAt: 3,
      },
    };
    const moved = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "k1", toColumnId: "col2" },
    });
    expect(moved.isError).toBeFalsy();
    expect(firstText(moved)).toMatch(/Moved card k1/i);
    await client.close();
  });

  it("rechecks Done from the fresh card context before moving", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "k3", toColumnId: "col2" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/Definition of Done/i);
    expect(calls.some((call) => call.path === "/boards/b1/cards/k3/move")).toBe(
      false,
    );
    expect(calls.some((call) => call.path === "/boards/b1")).toBe(false);
    await client.close();
  });

  it("rechecks Done after the destination becomes done on the retry", async () => {
    boardWorkflow = {
      schemaVersion: 1,
      enabled: false,
      doneColumnIds: ["col1"],
      transitions: [],
    };
    staleWrites = 1;
    doneAfterMoveConflict = true;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "k3", toColumnId: "col2" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/Definition of Done/i);
    // One intent was refused; the retry was blocked by the fresh context and
    // never became a second move or a command.
    expect(
      calls.filter((call) => call.path === "/boards/b1/cards/k3/move"),
    ).toHaveLength(1);
    expect(calls.some((call) => call.path === "/boards/b1")).toBe(false);
    await client.close();
  });

  it("refuses to release another user's live card claim", async () => {
    cardOverrides = {
      k1: {
        id: "k1",
        title: "First",
        labelIds: [],
        claimedBy: "u2",
        leaseUntil: Date.now() + 60_000,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_release_card",
      arguments: { boardId: "b1", cardId: "k1" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/live claim held by another user/i);
    expect(calls.some((call) => call.path === "/boards/b1/commands")).toBe(
      false,
    );
    await client.close();
  });

  it("moves a card without a task contract into Done", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_move_card",
      arguments: { boardId: "b1", cardId: "k1", toColumnId: "col2" },
    });
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  it("lists the cards ready to work", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_list_ready_cards",
      arguments: { boardId: "b1" },
    });
    const results = (
      result.structuredContent as { results: Array<{ id: string }> }
    ).results;
    expect(results.map((entry) => entry.id)).toContain("k1");
    await client.close();
  });

  it("does not offer work from an archived board", async () => {
    archivedBoard = true;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_list_ready_cards",
      arguments: { boardId: "b1", response_format: "json" },
    });
    expect(result.structuredContent).toMatchObject({ results: [] });
    await client.close();
  });

  it("waits for work and returns a ready card", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b1", timeoutMs: 1000 },
    });
    expect(result.structuredContent).toMatchObject({ card: { id: "k1" } });
    await client.close();
  });

  it("times out when no card is ready", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b3", timeoutMs: 0 },
    });
    expect(result.structuredContent).toMatchObject({ card: null });
    await client.close();
  });

  it("long-polls the ready endpoint instead of reading the board", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b1", timeoutMs: 1000 },
    });
    expect(result.structuredContent).toMatchObject({
      card: { id: "k1", column: "Todo" },
    });
    expect(
      calls.some(
        (call) => call.path === "/boards/b1/ready" && call.method === "GET",
      ),
    ).toBe(true);
    expect(
      calls.some((call) => call.path === "/boards/b1" && call.method === "GET"),
    ).toBe(false);
    await client.close();
  });

  it("long-polls a board with no ready card and returns null on timeout", async () => {
    const client = await connect();
    const started = Date.now();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b3", timeoutMs: 80 },
    });
    expect(result.structuredContent).toMatchObject({ card: null });
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
    expect(
      calls.filter((call) => call.path === "/boards/b3/ready").length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      calls.filter((call) => call.path === "/boards/b3/ready").length,
    ).toBeLessThanOrEqual(2);
    expect(
      calls.some((call) => call.path === "/boards/b3" && call.method === "GET"),
    ).toBe(false);
    await client.close();
  });

  it("uses the cross-board ready snapshot when boardId is omitted", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { timeoutMs: 1000 },
    });
    expect(result.structuredContent).toMatchObject({ card: { id: "k1" } });
    expect(
      calls.some(
        (call) => call.path === "/boards/ready" && call.method === "GET",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.path.startsWith("/boards/") &&
          call.path !== "/boards/ready" &&
          call.method === "GET",
      ),
    ).toBe(false);
    await client.close();
  });

  it("falls back to a full board read on a server without the ready endpoint", async () => {
    readyEndpointMissing = true;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b1", timeoutMs: 1000 },
    });
    expect(result.structuredContent).toMatchObject({ card: { id: "k1" } });
    expect(
      calls.some(
        (call) => call.path === "/boards/b1/ready" && call.method === "GET",
      ),
    ).toBe(true);
    expect(
      calls.some((call) => call.path === "/boards/b1" && call.method === "GET"),
    ).toBe(true);
    await client.close();
  });

  it("lists ready cards from the summary endpoint", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_list_ready_cards",
      arguments: { boardId: "b1" },
    });
    expect(result.structuredContent).toBeDefined();
    const results = (
      result.structuredContent as {
        results: Array<{ id: string; descriptionChars: number }>;
      }
    ).results;
    expect(
      results.some(
        (entry) =>
          entry.id === "k1" && entry.descriptionChars === "original".length,
      ),
    ).toBe(true);
    expect(
      calls.some(
        (call) => call.path === "/boards/b1/ready" && call.method === "GET",
      ),
    ).toBe(true);
    expect(
      calls.some((call) => call.path === "/boards/b1" && call.method === "GET"),
    ).toBe(false);
    await client.close();
  });

  it("retries list_ready_cards network and 429 failures for a board", async () => {
    readyNetworkFailures = 1;
    readyRateLimitFailures = 1;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_list_ready_cards",
      arguments: { boardId: "b1", response_format: "json" },
    });
    const results = (
      result.structuredContent as { results: Array<{ id: string }> }
    ).results;
    expect(results.map((entry) => entry.id)).toContain("k1");
    expect(
      calls.filter((call) => call.path === "/boards/b1/ready").length,
    ).toBeGreaterThanOrEqual(3);
    await client.close();
  });

  it("does not retry wait_for_work network failures past a zero deadline", async () => {
    readyNetworkFailures = 1;
    const client = await connect();
    const started = Date.now();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b1", timeoutMs: 0 },
    });
    expect(result.isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(
      calls.filter((call) => call.path === "/boards/b1/ready").length,
    ).toBe(1);
    await client.close();
  });

  it("does not retry wait_for_work 429s past a short deadline", async () => {
    readyRateLimitFailures = 1;
    const client = await connect();
    const started = Date.now();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b1", timeoutMs: 50 },
    });
    expect(result.isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(
      calls.filter((call) => call.path === "/boards/b1/ready").length,
    ).toBe(1);
    await client.close();
  });

  it("snapshots a ready board even when timeoutMs is 0", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b1", timeoutMs: 0 },
    });
    expect(result.structuredContent).toMatchObject({ card: { id: "k1" } });
    expect(
      calls.some(
        (call) => call.path === "/boards/b1/ready" && call.method === "GET",
      ),
    ).toBe(true);
    await client.close();
  });

  it("snapshots the cross-board ready set even when timeoutMs is 0", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { timeoutMs: 0 },
    });
    expect(result.structuredContent).toMatchObject({ card: { id: "k1" } });
    expect(
      calls.some(
        (call) => call.path === "/boards/ready" && call.method === "GET",
      ),
    ).toBe(true);
    await client.close();
  });

  it("retries a transient network failure inside the long-poll deadline", async () => {
    readyNetworkFailures = 1;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b1", timeoutMs: 1000 },
    });
    expect(result.structuredContent).toMatchObject({ card: { id: "k1" } });
    expect(
      calls.filter((call) => call.path === "/boards/b1/ready").length,
    ).toBeGreaterThanOrEqual(2);
    await client.close();
  });

  it("retries ready_poll_capacity inside the deadline", async () => {
    readyCapacityFailures = 1;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { boardId: "b1", timeoutMs: 1000 },
    });
    expect(result.structuredContent).toMatchObject({ card: { id: "k1" } });
    expect(
      calls.filter((call) => call.path === "/boards/b1/ready").length,
    ).toBeGreaterThanOrEqual(2);
    await client.close();
  });

  it("retries cross-board network and capacity failures inside the deadline", async () => {
    readyNetworkFailures = 1;
    readyCapacityFailures = 1;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_work",
      arguments: { timeoutMs: 1000 },
    });
    expect(result.structuredContent).toMatchObject({ card: { id: "k1" } });
    expect(
      calls.filter((call) => call.path === "/boards/ready").length,
    ).toBeGreaterThanOrEqual(3);
    await client.close();
  });

  it("falls back to a full board read when list_ready_cards gets a 404", async () => {
    readyEndpointMissing = true;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_list_ready_cards",
      arguments: { boardId: "b1", response_format: "json" },
    });
    const results = (
      result.structuredContent as { results: Array<{ id: string }> }
    ).results;
    expect(results.map((entry) => entry.id)).toContain("k1");
    expect(
      calls.some((call) => call.path === "/boards/b1" && call.method === "GET"),
    ).toBe(true);
    await client.close();
  });

  it("requests an approval for an exact command plan", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_request_approval",
      arguments: {
        boardId: "b1",
        kind: "destructive",
        cardId: "k1",
        ttlMinutes: 30,
        plan: {
          schemaVersion: 1,
          boardId: "b1",
          commands: [
            {
              commandId: "cmd-1",
              action: { type: "DELETE_CARD", cardId: "k1" },
            },
          ],
        },
        response_format: "json",
      },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      approval: {
        id: "apr-1",
        status: "pending",
        kind: "destructive",
        planHash: "a".repeat(64),
      },
    });
    const call = calls.find(
      (entry) =>
        entry.path === "/boards/b1/approvals" && entry.method === "POST",
    );
    expect(call?.body).toMatchObject({
      kind: "destructive",
      cardId: "k1",
      ttlMinutes: 30,
      plan: { schemaVersion: 1, boardId: "b1" },
    });
    await client.close();
  });

  it("lists, reads and waits for an approval decision", async () => {
    const client = await connect();
    const list = await client.callTool({
      name: "janosik_list_approvals",
      arguments: { boardId: "b1", status: "pending", response_format: "json" },
    });
    expect(list.structuredContent).toMatchObject({
      count: 1,
      approvals: [{ id: "apr-1" }],
    });

    approvalStatus = "approved";
    const waited = await client.callTool({
      name: "janosik_wait_for_decision",
      arguments: { boardId: "b1", approvalId: "apr-1", timeoutSeconds: 1 },
    });
    expect(waited.isError).toBeFalsy();
    expect(waited.structuredContent).toMatchObject({
      approval: { id: "apr-1", status: "approved" },
      waited: true,
    });
    const getCall = calls.find(
      (entry) => entry.path === "/boards/b1/approvals/apr-1",
    );
    expect(getCall?.method).toBe("GET");
    await client.close();
  });

  it("returns known pending status at the one-second approval deadline", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_wait_for_decision",
      arguments: { boardId: "b1", approvalId: "apr-1", timeoutSeconds: 1 },
    });
    expect(result.structuredContent).toMatchObject({
      approval: { id: "apr-1", status: "pending" },
      waited: false,
    });
    expect(calls.map((entry) => entry.path)).toEqual([
      "/boards/b1/approvals/apr-1",
    ]);
    await client.close();
  });

  it("does not poll twice when the last approval sleep wakes before the wall clock advances", async () => {
    const client = await connect();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const fetch = vi.fn(async () =>
      respond({
        id: "apr-1",
        boardId: "b1",
        status: "pending",
        expiresAt: start + 20,
      }),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      const result = await client.callTool({
        name: "janosik_wait_for_decision",
        arguments: { boardId: "b1", approvalId: "apr-1", timeoutSeconds: 1 },
      });
      expect(result.structuredContent).toMatchObject({
        approval: { id: "apr-1", status: "pending" },
        waited: false,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
      await client.close();
    }
  });

  it.each(["markdown", "json"])(
    "preserves a terminal decision for an oversized plan in %s",
    async (response_format) => {
      vi.stubGlobal("fetch", () =>
        Promise.resolve(
          respond({
            id: "apr-1",
            boardId: "b1",
            status: "approved",
            summary: "Apply the plan",
            planHash: "a".repeat(64),
            plan: {
              commands: [
                {
                  commandId: "cmd-1",
                  action: {
                    type: "UPDATE_CARD",
                    description: "x".repeat(26_000),
                  },
                },
              ],
            },
          }),
        ),
      );
      const client = await connect();
      const result = await client.callTool({
        name: "janosik_wait_for_decision",
        arguments: { boardId: "b1", approvalId: "apr-1", response_format },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        approval: { id: "apr-1", status: "approved", planHash: "a".repeat(64) },
        waited: true,
        truncated: true,
      });
      expect(firstText(result)).toContain("apr-1");
      expect(firstText(result)).toContain("approved");
      expect(firstText(result)).toContain("a".repeat(64));
      expect(firstText(result).length).toBeLessThan(25_000);
      await client.close();
    },
  );

  it.each([{ boardId: "b1" }, {}])(
    "aborts a slow work snapshot at the tool deadline (%j)",
    async (scope) => {
      const fetch = vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason),
            );
          }),
      );
      vi.stubGlobal("fetch", fetch);
      const client = await connect();
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const timeout = AbortSignal.timeout;
      const timer = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementationOnce((ms) => {
          // Simulate time passing while starting the snapshot. A second timer
          // based on this clock would expire before the tool's deadline timer.
          clock.mockReturnValue(start + 49);
          return timeout.call(AbortSignal, ms);
        });
      try {
        const result = await client.callTool({
          name: "janosik_wait_for_work",
          arguments: { ...scope, timeoutMs: 50 },
        });
        expect(result.structuredContent).toEqual({ card: null });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      } finally {
        timer.mockRestore();
        clock.mockRestore();
        await client.close();
      }
    },
  );

  it("stops a slow approval request on MCP client cancellation", async () => {
    let upstreamAborted = false;
    const fetch = vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            upstreamAborted = true;
            reject(init.signal?.reason);
          });
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const cancellation = new AbortController();
    const pending = client.callTool(
      {
        name: "janosik_wait_for_decision",
        arguments: { boardId: "b1", approvalId: "apr-1" },
      },
      undefined,
      { signal: cancellation.signal },
    );
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    cancellation.abort();
    await rejected;
    await vi.waitFor(() => expect(upstreamAborted).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(1);
    await client.close();
  });

  it.each([
    {
      tool: "janosik_request_approval",
      response_format: "json",
      status: "pending",
    },
    {
      tool: "janosik_request_approval",
      response_format: "markdown",
      status: "pending",
    },
    {
      tool: "janosik_cancel_approval",
      response_format: "json",
      status: "cancelled",
    },
    {
      tool: "janosik_cancel_approval",
      response_format: "markdown",
      status: "cancelled",
    },
  ])(
    "returns a compact $status approval receipt in $response_format",
    async ({ tool, response_format, status }) => {
      const plan = {
        schemaVersion: 1,
        boardId: "b1",
        commands: [
          {
            commandId: "cmd-1",
            action: { type: "UPDATE_CARD", description: "x".repeat(26_000) },
          },
        ],
      };
      vi.stubGlobal("fetch", () =>
        Promise.resolve(
          respond(
            {
              id: "apr-1",
              boardId: "b1",
              status,
              summary: "Apply the plan",
              planHash: "a".repeat(64),
              plan,
            },
            status === "pending" ? 201 : 200,
          ),
        ),
      );
      const client = await connect();
      const result = await client.callTool({
        name: tool,
        arguments: {
          boardId: "b1",
          response_format,
          ...(status === "pending"
            ? { kind: "custom", plan }
            : { approvalId: "apr-1" }),
        },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        ok: true,
        resourceId: "apr-1",
        approvalId: "apr-1",
        approval: { id: "apr-1", status, planHash: "a".repeat(64) },
        truncated: true,
        readTool: "janosik_get_approval",
      });
      expect(firstText(result).length).toBeLessThanOrEqual(25_000);
      await client.close();
    },
  );

  it("cancels a pending approval", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_cancel_approval",
      arguments: { boardId: "b1", approvalId: "apr-1" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      approval: { id: "apr-1", status: "cancelled" },
    });
    const call = calls.find(
      (entry) =>
        entry.path === "/boards/b1/approvals/apr-1/cancel" &&
        entry.method === "POST",
    );
    expect(call).toBeDefined();
    await client.close();
  });

  it("passes an approved id as X-Approval-Id on a destructive tool", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_delete_card",
      arguments: { boardId: "b1", cardId: "k1", approvalId: "apr-1" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      seq: boardSeq,
      runId: null,
    });
    const call = calls.find(
      (entry) =>
        entry.path === "/boards/b1/commands" && entry.method === "POST",
    );
    expect(call?.headers?.["X-Approval-Id"]).toBe("apr-1");
    await client.close();
  });

  it.each<[string, Record<string, unknown>]>([
    ["janosik_delete_card", { cardId: "k1" }],
    ["janosik_unarchive_card", { cardId: "k9" }],
    ["janosik_move_card", { cardId: "k1", toColumnId: "col1", position: 0 }],
    ["janosik_duplicate_card", { cardId: "k1", newCardId: "copy-1" }],
    ["janosik_clear_column", { columnId: "col1" }],
    ["janosik_delete_column", { columnId: "col1" }],
    ["janosik_delete_label", { labelId: "label-1" }],
    ["janosik_delete_checklist", { cardId: "k1", checklistId: "checklist-1" }],
    [
      "janosik_delete_checklist_item",
      { cardId: "k1", checklistId: "checklist-1", itemId: "item-1" },
    ],
  ])("%s uses a fresh commandId for each invocation", async (name, extra) => {
    const client = await connect();
    const args = { boardId: "b1", ...extra };
    await client.callTool({ name, arguments: args });
    await client.callTool({ name, arguments: args });
    const writes = calls.filter(
      (entry) =>
        (entry.path === "/boards/b1/commands" ||
          entry.path === "/boards/b1/commands/batch" ||
          /^\/boards\/b1\/cards\/[^/]+\/(claim|move)$/.test(entry.path)) &&
        entry.method === "POST",
    );
    expect(writes).toHaveLength(2);
    const ids = writes.map((entry) => {
      const body = entry.body as {
        commandId?: string;
        commands?: Array<{ commandId?: string }>;
      };
      return body.commandId ?? body.commands?.[0]?.commandId;
    });
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toEqual(expect.any(String));
    expect(ids[1]).not.toBe(ids[0]);
    await client.close();
  });

  it("creates a card with a stable commandId seeded plan", async () => {
    const client = await connect();
    const args = {
      boardId: "b1",
      columnId: "col1",
      title: "Approval-created card",
      commandId: "cmd-create-approved",
    };
    await client.callTool({ name: "janosik_create_card", arguments: args });
    await client.callTool({ name: "janosik_create_card", arguments: args });
    const writes = calls.filter(
      (entry) =>
        entry.path === "/boards/b1/commands/batch" && entry.method === "POST",
    );
    expect(writes).toHaveLength(2);
    const bodies = writes.map(
      (entry) =>
        entry.body as {
          commands: Array<{
            commandId: string;
            action: { newCardId?: string };
          }>;
        },
    );
    expect(bodies[0]!.commands[0]!.commandId).toBe("cmd-create-approved");
    expect(bodies[1]!.commands[0]!.commandId).toBe("cmd-create-approved");
    expect(bodies[1]!.commands[0]!.action.newCardId).toBe(
      bodies[0]!.commands[0]!.action.newCardId,
    );
    await client.close();
  });

  it("applies a destructive MCP action after approval with the same plan command", async () => {
    approvalRequiredFor = "DELETE_LABEL";
    const client = await connect();
    const args = {
      boardId: "b1",
      labelId: "label-1",
      expectedVersion: 3,
    };
    const refused = await client.callTool({
      name: "janosik_delete_label",
      arguments: args,
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({
      ok: false,
      code: "approval_required",
      approvalId: "apr-1",
    });

    const requestedCommand = calls.find(
      (entry) =>
        entry.path === "/boards/b1/commands" && entry.method === "POST",
    )!.body as { commandId: string };
    const approved = await client.callTool({
      name: "janosik_delete_label",
      arguments: {
        ...args,
        approvalId: "apr-1",
        commandId: requestedCommand.commandId,
      },
    });
    expect(approved.isError).toBeFalsy();

    const writes = calls.filter(
      (entry) =>
        entry.path === "/boards/b1/commands" && entry.method === "POST",
    );
    expect(writes).toHaveLength(2);
    const bodies = writes.map((entry) => entry.body as { commandId: string });
    expect(bodies[1]!.commandId).toBe(bodies[0]!.commandId);
    expect(writes[0]!.headers?.["X-Approval-Id"]).toBeUndefined();
    expect(writes[1]!.headers?.["X-Approval-Id"]).toBe("apr-1");
    await client.close();
  });

  it("lists, reads and previews runs without exposing an apply tool", async () => {
    const client = await connect();
    const list = await client.callTool({
      name: "janosik_list_runs",
      arguments: { boardId: "b1", kind: "batch", response_format: "json" },
    });
    expect(list.isError).toBeFalsy();
    expect(list.structuredContent).toMatchObject({
      count: 1,
      runs: [{ id: "run-1", kind: "batch", status: "applied" }],
    });
    const listCall = calls.find(
      (entry) => entry.path === "/boards/b1/runs" && entry.method === "GET",
    );
    expect(listCall).toBeDefined();

    const detail = await client.callTool({
      name: "janosik_get_run",
      arguments: { boardId: "b1", runId: "run-1", response_format: "json" },
    });
    expect(detail.isError).toBeFalsy();
    expect(detail.structuredContent).toMatchObject({
      run: { id: "run-1" },
      commands: [{ commandId: "cmd-1" }],
      preimages: {},
    });

    const preview = await client.callTool({
      name: "janosik_preview_run_revert",
      arguments: { boardId: "b1", runId: "run-1", response_format: "json" },
    });
    expect(preview.isError).toBeFalsy();
    expect(preview.structuredContent).toMatchObject({
      canRevert: true,
      conflicts: [],
      run: { id: "run-1" },
    });
    const previewCall = calls.find(
      (entry) =>
        entry.path === "/boards/b1/runs/run-1/revert/preview" &&
        entry.method === "POST",
    );
    expect(previewCall).toBeDefined();
    await client.close();
  });

  it("previews a plan and applies exactly the returned commands and hash", async () => {
    const client = await connect();
    const commands = [
      {
        commandId: "cmd-plan-1",
        action: {
          type: "ADD_CARD",
          newCardId: "c-new",
          columnId: "col1",
          title: "Bulk one",
        },
      },
      {
        commandId: "cmd-plan-2",
        action: { type: "UPDATE_CARD", cardId: "k1", title: "First!" },
      },
    ];
    const preview = await client.callTool({
      name: "janosik_plan_changes",
      arguments: { boardId: "b1", commands },
    });
    expect(preview.isError).toBeFalsy();
    expect(preview.structuredContent).toMatchObject({
      dryRun: true,
      boardId: "b1",
      commandCount: 2,
      cardCreates: 1,
      canApply: true,
    });
    expect(firstText(preview)).toContain("planHash");
    const previewCall = calls.find(
      (entry) => entry.path === "/boards/b1/plans" && entry.method === "POST",
    );
    expect(previewCall?.body).toMatchObject({ commands });

    const { planHash: previewHash, plan } = preview.structuredContent as {
      planHash: string;
      plan: { commands: typeof commands };
    };
    expect(plan.commands).toEqual(commands);
    expect(firstText(preview)).toContain("plan.commands");
    const applied = await client.callTool({
      name: "janosik_apply_plan",
      arguments: {
        boardId: "b1",
        planHash: previewHash,
        commands: plan.commands,
      },
    });
    expect(applied.isError).toBeFalsy();
    expect(applied.structuredContent).toMatchObject({
      ok: true,
      planHash: previewHash,
      seq: boardSeq + 2,
      runId: "run-plan-1",
      commandCount: 2,
    });
    const applyCall = calls.find(
      (entry) =>
        entry.path === "/boards/b1/plans/apply" && entry.method === "POST",
    );
    expect(applyCall?.body).toMatchObject({ planHash: previewHash, commands });
    expect(applyCall?.headers?.["X-Approval-Id"]).toBeUndefined();
    await client.close();
  });

  it.each(["json", "markdown"])(
    "inspects and applies a 100-command preview without resending the plan (%s)",
    async (response_format) => {
      const client = await connect();
      const commands = Array.from({ length: 50 }, (_, index) => [
        {
          commandId: `add-${index}`,
          action: {
            type: "ADD_CARD",
            newCardId: `card-${index}`,
            columnId: "col1",
            title: `Card ${index}`,
          },
        },
        {
          commandId: `edit-${index}`,
          action: {
            type: "UPDATE_CARD",
            cardId: `card-${index}`,
            description: "x".repeat(900),
          },
        },
      ]).flat();
      const boardId = "b1";
      const planTool = "janosik_plan_changes";
      const applyTool = "janosik_apply_plan";
      const clientRunId = "large-plan-1";
      const preview = await client.callTool({
        name: planTool,
        arguments: { boardId, commands, clientRunId, response_format },
      });
      expect(preview.isError).toBeFalsy();
      expect(preview.structuredContent).toMatchObject({
        commandCount: 100,
        cardCreates: 50,
        canApply: true,
        truncated: true,
        sections: { commands: 100, diff: 1, conflicts: 0 },
        clientRunId,
      });
      const { previewId, planHash } = preview.structuredContent as {
        previewId: string;
        planHash: string;
      };
      expect(firstText(preview).length).toBeLessThan(25_000);
      const diff = await client.callTool({
        name: planTool,
        arguments: { boardId, previewId, section: "diff" },
      });
      expect(diff.structuredContent).toMatchObject({
        items: [
          {
            touch: "card:k1",
            before: { title: "First" },
            after: { title: "Second" },
          },
        ],
        nextOffset: null,
      });
      const retrieved: unknown[] = [];
      let offset: number | null = 0;
      do {
        const batch = await client.callTool({
          name: planTool,
          arguments: { boardId, previewId, section: "commands", offset },
        });
        expect(batch.isError).toBeFalsy();
        expect(firstText(batch).length).toBeLessThanOrEqual(25_000);
        const page = batch.structuredContent as {
          items: unknown[];
          nextOffset: number | null;
        };
        retrieved.push(...page.items);
        offset = page.nextOffset;
      } while (offset !== null && retrieved.length < commands.length);
      expect(retrieved).toEqual(commands);
      const mismatched = await client.callTool({
        name: applyTool,
        arguments: { boardId, previewId, planHash: "0".repeat(64) },
      });
      expect(mismatched.isError).toBe(true);
      expect(mismatched.structuredContent).toMatchObject({
        code: "approval_mismatch",
      });

      const otherConnection = await connect();
      const foreign = await otherConnection.callTool({
        name: planTool,
        arguments: { boardId, previewId, section: "commands" },
      });
      expect(foreign.structuredContent).toMatchObject({
        code: "preview_unavailable",
      });
      await otherConnection.close();

      const applied = await client.callTool({
        name: applyTool,
        arguments: { boardId, previewId, planHash, approvalId: "apr-1" },
      });
      expect(applied.structuredContent).toMatchObject({
        ok: true,
        commandCount: 100,
        planHash,
      });
      const writes = calls.filter(
        (entry) => entry.path === "/boards/b1/plans/apply",
      );
      expect(writes).toHaveLength(1);
      expect(writes[0]?.body).toMatchObject({
        commands,
        planHash,
        clientRunId,
      });
      expect(writes[0]?.headers?.["X-Approval-Id"]).toBe("apr-1");
      expect(
        calls.filter((entry) => entry.path === "/boards/b1/plans"),
      ).toHaveLength(1);
      await client.close();
    },
  );

  it("returns exact JSON fragments for a single preview command over the budget", async () => {
    const client = await connect();
    const name = "janosik_plan_changes";
    const command = {
      commandId: "oversized-command",
      action: {
        type: "UPDATE_CARD",
        cardId: "k1",
        description: '"\\Ж'.repeat(7_000),
      },
    };
    const initial = await client.callTool({
      name,
      arguments: { boardId: "b1", commands: [command] },
    });
    const { previewId } = initial.structuredContent as { previewId: string };
    expect(typeof previewId).toBe("string");
    let itemOffset: number | null = 0;
    let combined = "";
    do {
      const page = await client.callTool({
        name,
        arguments: {
          boardId: "b1",
          previewId,
          section: "commands",
          offset: 0,
          itemOffset,
        },
      });
      expect(page.isError).toBeFalsy();
      expect(firstText(page).length).toBeLessThanOrEqual(25_000);
      const part = page.structuredContent as {
        itemJson: string;
        nextItemOffset: number | null;
      };
      expect(part.itemJson.length).toBeGreaterThan(0);
      combined += part.itemJson;
      itemOffset = part.nextItemOffset;
    } while (
      itemOffset !== null &&
      combined.length <= JSON.stringify(command).length
    );
    expect(JSON.parse(combined)).toEqual(command);
    await client.close();
  });

  it("passes approvalId on a plan apply and keeps the plan hash", async () => {
    const client = await connect();
    const commands = [
      {
        commandId: "cmd-delete-1",
        action: { type: "DELETE_CARD", cardId: "k1" },
      },
    ];
    const result = await client.callTool({
      name: "janosik_apply_plan",
      arguments: {
        boardId: "b1",
        planHash: "c".repeat(64),
        commands,
        approvalId: "apr-1",
      },
    });
    expect(result.isError).toBeFalsy();
    const call = calls.find(
      (entry) =>
        entry.path === "/boards/b1/plans/apply" && entry.method === "POST",
    );
    expect(call?.headers?.["X-Approval-Id"]).toBe("apr-1");
    expect(call?.body).toMatchObject({ planHash: "c".repeat(64), commands });
    await client.close();
  });
});

/** The paginated board-read contract (JC-127). */
describe("janosik_get_board pagination", () => {
  interface PageDoc {
    board: {
      id: string;
      title: string;
      columns: Array<{
        id: string;
        title: string;
        count: number;
        archivedCount: number;
      }>;
      labels: Array<{ id: string }>;
      epics: Array<{ id: string }>;
      workflow?: unknown;
    };
    cards: Array<{
      id: string;
      columnId: string;
      title: string;
      description?: string;
      checklists?: unknown;
      archived?: boolean;
    }>;
    page: {
      limit: number;
      count: number;
      total: number;
      has_more: boolean;
      next_cursor: string | null;
      detail: "summary" | "full";
      scope: {
        columnId: string | null;
        epicId: string | null;
        includeArchived: boolean;
      };
      reduced_card_ids: string[];
      scan_consistency: string;
      omitted_metadata?: { labels: number; epics: number; workflow: boolean };
    };
    seq: number;
    read_model: "v1" | "local";
  }

  type ConnectedClient = Awaited<ReturnType<typeof connect>>;

  function docOf(result: unknown): PageDoc {
    return (result as { structuredContent?: unknown }).structuredContent as
      PageDoc | undefined as unknown as PageDoc;
  }

  async function readAllPages(
    client: ConnectedClient,
    args: Record<string, unknown>,
    maxPages = 40,
  ): Promise<PageDoc[]> {
    const pages: PageDoc[] = [];
    let cursor: string | undefined;
    for (let index = 0; index < maxPages; index += 1) {
      const result = await client.callTool({
        name: "janosik_get_board",
        arguments: {
          ...args,
          ...(cursor !== undefined ? { cursor } : {}),
        },
      });
      expect(result.isError).toBeFalsy();
      expect(firstText(result).length).toBeLessThanOrEqual(25_000);
      const doc = docOf(result);
      pages.push(doc);
      if (doc.page.next_cursor === null) return pages;
      cursor = doc.page.next_cursor;
    }
    throw new Error(`The paginated read did not finish in ${maxPages} pages`);
  }

  it("walks a 200-card board page by page without duplicates or the aggregate", async () => {
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b2",
      limit: 40,
      detail: "summary",
      response_format: "json",
    });
    const ids = pages.flatMap((page) => page.cards.map((card) => card.id));
    expect(ids).toHaveLength(200);
    expect(new Set(ids).size).toBe(200);
    expect(ids).toEqual(Array.from({ length: 200 }, (_, index) => `c${index}`));
    expect(pages).toHaveLength(5);
    expect(pages.every((page) => page.page.total === 200)).toBe(true);
    expect(pages.every((page) => page.cards.length === 40)).toBe(true);
    expect(pages.at(-1)!.page.next_cursor).toBeNull();
    expect(pages.at(-1)!.page.has_more).toBe(false);
    // The aggregate is never downloaded for a paged read.
    expect(calls.some((call) => call.path === "/boards/b2")).toBe(false);
    expect(
      calls.filter((call) => call.path === "/boards/b2/summary"),
    ).toHaveLength(5);
    await client.close();
  });

  it("ends the traversal with a null cursor and handles an empty board", async () => {
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b1",
      limit: 2,
      detail: "summary",
      response_format: "json",
    });
    expect(pages.flatMap((page) => page.cards.map((card) => card.id))).toEqual([
      "k1",
      "k2",
      "k3",
      "k4",
    ]);
    expect(pages).toHaveLength(2);
    expect(pages[1]!.page.count).toBe(2);
    expect(pages[1]!.page.next_cursor).toBeNull();

    const empty = await client.callTool({
      name: "janosik_get_board",
      arguments: {
        boardId: "b3",
        limit: 20,
        detail: "summary",
        response_format: "json",
      },
    });
    expect(empty.isError).toBeFalsy();
    expect(docOf(empty).cards).toEqual([]);
    expect(docOf(empty).page).toMatchObject({
      count: 0,
      total: 0,
      has_more: false,
      next_cursor: null,
    });
    await client.close();
  });

  it("appends the archive after active columns and ends cleanly", async () => {
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b1",
      limit: 4,
      include_archived: true,
      detail: "summary",
      response_format: "json",
    });
    expect(pages).toHaveLength(2);
    expect(pages.flatMap((page) => page.cards.map((card) => card.id))).toEqual([
      "k1",
      "k2",
      "k3",
      "k4",
      "k9",
    ]);
    expect(pages[1]!.cards[0]!.archived).toBe(true);
    expect(pages[1]!.page.scope.includeArchived).toBe(true);
    expect(pages[1]!.page.next_cursor).toBeNull();
    await client.close();
  });

  it("pages one column while keeping board-wide counts", async () => {
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b1",
      columnId: "col1",
      limit: 1,
      detail: "summary",
      response_format: "json",
    });
    expect(pages).toHaveLength(4);
    expect(pages.flatMap((page) => page.cards.map((card) => card.id))).toEqual([
      "k1",
      "k2",
      "k3",
      "k4",
    ]);
    expect(pages[0]!.page.scope.columnId).toBe("col1");
    expect(pages[0]!.page.total).toBe(4);
    expect(pages[0]!.board.columns.map((column) => column.id)).toEqual([
      "col1",
      "col2",
    ]);
    expect(
      pages.every((page) =>
        page.cards.every((card) => card.columnId === "col1"),
      ),
    ).toBe(true);
    await client.close();
  });

  it("returns full documents and reduces an oversized card to a summary", async () => {
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b1",
      limit: 2,
      detail: "full",
      response_format: "json",
    });
    expect(pages.flatMap((page) => page.cards.map((card) => card.id))).toEqual([
      "k1",
      "k2",
      "k3",
      "k4",
    ]);
    expect(pages[0]!.cards.find((card) => card.id === "k1")?.description).toBe(
      "original",
    );
    expect(
      pages[1]!.cards.find((card) => card.id === "k3")?.checklists,
    ).toBeDefined();

    cardOverrides = {
      k1: { ...board().cards.k1, description: "d".repeat(30_000) },
    };
    const huge = await client.callTool({
      name: "janosik_get_board",
      arguments: {
        boardId: "b1",
        limit: 1,
        detail: "full",
        response_format: "json",
      },
    });
    expect(huge.isError).toBeFalsy();
    const doc = docOf(huge);
    expect(doc.cards).toHaveLength(1);
    expect(doc.cards[0]!.description).toBeUndefined();
    expect(doc.page.reduced_card_ids).toEqual(["k1"]);
    expect(firstText(huge).length).toBeLessThanOrEqual(25_000);
    await client.close();
  });

  it("binds a cursor to its scope but allows another detail and limit", async () => {
    const client = await connect();
    const first = await client.callTool({
      name: "janosik_get_board",
      arguments: {
        boardId: "b1",
        limit: 2,
        detail: "summary",
        response_format: "json",
      },
    });
    const cursor = docOf(first).page.next_cursor;
    expect(cursor).not.toBeNull();

    const otherColumn = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", columnId: "col2", cursor },
    });
    expect(otherColumn.isError).toBe(true);
    expect(firstText(otherColumn)).toContain(
      "different board/column/epic/include_archived scope",
    );
    const sameColumn = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", columnId: "col1", cursor },
    });
    expect(sameColumn.isError).toBe(true);
    expect(sameColumn.structuredContent).toMatchObject({
      code: "invalid_cursor",
      retryable: false,
    });

    const otherArchive = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", include_archived: true, cursor },
    });
    expect(otherArchive.isError).toBe(true);
    expect(firstText(otherArchive)).toContain("include_archived");

    const malformed = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", cursor: "not-a-cursor" },
    });
    expect(malformed.isError).toBe(true);
    expect(firstText(malformed)).toContain("cursor is malformed");

    const next = await client.callTool({
      name: "janosik_get_board",
      arguments: {
        boardId: "b1",
        cursor: cursor!,
        limit: 3,
        detail: "full",
        response_format: "json",
      },
    });
    expect(next.isError).toBeFalsy();
    expect(docOf(next).cards.map((card) => card.id)).toEqual(["k3", "k4"]);
    expect(docOf(next).cards[0]!.checklists).toBeDefined();
    expect(docOf(next).page.next_cursor).toBeNull();
    await client.close();
  });

  it("binds archive cursors to the column filter through the whole archive", async () => {
    cardOverrides = {
      k10: { ...board().cards.k9, id: "k10", archivedAt: 4 },
    };
    const client = await connect();
    const args = { boardId: "b1", include_archived: true, detail: "summary" };
    const read = (scope: Record<string, unknown>) =>
      client.callTool({
        name: "janosik_get_board",
        arguments: { ...args, ...scope },
      });

    const first = docOf(await read({ columnId: "col1", limit: 4 }));
    expect(first.cards.map((card) => card.id)).toEqual([
      "k1",
      "k2",
      "k3",
      "k4",
    ]);
    const archiveStart = first.page.next_cursor;
    expect(archiveStart).not.toBeNull();
    const archived = docOf(
      await read({ columnId: "col1", cursor: archiveStart, limit: 1 }),
    );
    expect(archived.cards.map((card) => card.id)).toEqual(["k9"]);
    const archiveContinuation = archived.page.next_cursor;
    expect(archiveContinuation).not.toBeNull();
    for (const cursor of [archiveStart, archiveContinuation]) {
      for (const scope of [{}, { columnId: "col2" }]) {
        const invalid = await read({ cursor, ...scope });
        expect(invalid.isError).toBe(true);
        expect(invalid.structuredContent).toMatchObject({
          code: "invalid_cursor",
        });
      }
    }

    const last = docOf(
      await read({ columnId: "col1", cursor: archiveContinuation, limit: 1 }),
    );
    expect(last.cards.map((card) => card.id)).toEqual(["k10"]);
    expect(last.page.next_cursor).toBeNull();
    const boardCursor = docOf(await read({ limit: 4 })).page.next_cursor;
    const invalid = await read({ columnId: "col1", cursor: boardCursor });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ code: "invalid_cursor" });
    await client.close();
  });

  it("continues legacy active cursors and asks to restart legacy archive cursors", async () => {
    const client = await connect();
    const legacy = (p: "active" | "archived") =>
      Buffer.from(
        JSON.stringify({
          v: 1,
          b: "b1",
          a: true,
          k: "board",
          p,
          ...(p === "active" ? { c: "col1", s: "off:1" } : {}),
        }),
      ).toString("base64url");
    const read = (cursor: string) =>
      client.callTool({
        name: "janosik_get_board",
        arguments: { boardId: "b1", cursor, limit: 1, include_archived: true },
      });

    const active = await read(legacy("active"));
    expect(active.isError).toBeFalsy();
    expect(docOf(active).cards.map((card) => card.id)).toEqual(["k2"]);
    expect(docOf(active).page.scan_consistency).toBe("unverified");
    const continued = await read(docOf(active).page.next_cursor!);
    expect(docOf(continued).page.scan_consistency).toBe("unverified");
    const archive = await read(legacy("archived"));
    expect(archive.isError).toBe(true);
    expect(archive.structuredContent).toMatchObject({ code: "invalid_cursor" });
    expect(firstText(archive)).toContain("Start a new read without cursor");
    await client.close();
  });

  it.each(["json", "markdown"] as const)(
    "keeps pages usable with large board metadata in %s",
    async (responseFormat) => {
      readModelMissing = responseFormat === "markdown";
      boardEpics = Array.from({ length: 200 }, (_, position) => ({
        id: `epic-${position}`,
        title: "x".repeat(200),
        color: "rose",
        status: "active",
        position,
        createdAt: 1,
        updatedAt: 1,
        progress: { total: 0, done: 0, open: 0 },
      }));
      boardLabels = [
        { id: "used", name: "Used", color: "blue" },
        { id: "unused", name: "Unused", color: "red" },
      ];
      cardOverrides = {
        k1: { ...board().cards.k1, epicId: "epic-0", labelIds: ["used"] },
      };
      const largeWorkflow = responseFormat === "json";
      if (largeWorkflow) {
        extraBoardColumnIds = Array.from(
          { length: 10 },
          (_, i) => `extra-${i}`,
        );
        const columns = board().columns.map((column) => column.id);
        boardWorkflow = {
          schemaVersion: 1,
          enabled: true,
          doneColumnIds: ["col2"],
          transitions: columns.flatMap((fromColumnId) =>
            columns
              .filter((toColumnId) => toColumnId !== fromColumnId)
              .map((toColumnId) => ({
                id: `${fromColumnId}-${toColumnId}`,
                fromColumnId,
                toColumnId,
                label: "x".repeat(100),
              })),
          ),
        };
      }
      const client = await connect();
      const args = {
        boardId: "b1",
        columnId: "col1",
        detail: "full",
        limit: 2,
        response_format: responseFormat,
      };
      const pages = await readAllPages(client, args);
      expect(pages).toHaveLength(2);
      expect(
        pages.flatMap((page) => page.cards.map((card) => card.id)),
      ).toEqual(["k1", "k2", "k3", "k4"]);
      expect(pages[0]!.cards[0]!.description).toBe("original");
      expect(pages[0]!.board.labels.map((label) => label.id)).toEqual(["used"]);
      expect(pages[0]!.board.epics.map((epic) => epic.id)).toEqual(["epic-0"]);
      expect(pages[0]!.board.columns).toHaveLength(largeWorkflow ? 12 : 2);
      expect(pages[0]!.board.workflow).toBeUndefined();
      expect(pages[0]!.page.omitted_metadata).toEqual({
        labels: 1,
        epics: 199,
        workflow: largeWorkflow,
      });
      expect(pages[1]!.page.omitted_metadata?.epics).toBe(200);
      if (responseFormat === "markdown") {
        const result = await client.callTool({
          name: "janosik_get_board",
          arguments: args,
        });
        expect(firstText(result)).toContain("199 epic(s)");
      }
      await client.close();
    },
  );

  it("keeps full-detail batches within the server limit", async () => {
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b2",
      limit: 100,
      detail: "full",
      response_format: "json",
    });
    expect(
      pages.flatMap((page) => page.cards.map((card) => card.id)),
    ).toHaveLength(200);
    const detailCalls = calls.filter(
      (call) =>
        call.path === "/boards/b2/cards" && call.query?.detail === "full",
    );
    expect(detailCalls.length).toBeGreaterThan(0);
    for (const call of detailCalls) {
      expect((call.query?.ids ?? "").split(",").length).toBeLessThanOrEqual(50);
    }
    await client.close();
  });

  it("halves heavy pages to the budget and still traverses every card once", async () => {
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b4",
      limit: 50,
      detail: "full",
      response_format: "json",
    });
    const ids = pages.flatMap((page) => page.cards.map((card) => card.id));
    expect(ids).toHaveLength(60);
    expect(new Set(ids).size).toBe(60);
    expect(ids).toEqual(Array.from({ length: 60 }, (_, i) => `h${i}`));
    // The first page had 50 cards available but the budget forced a smaller
    // page, so halving actually kicked in and every page still fits.
    expect(pages[0]!.page.count).toBeLessThan(50);
    for (const page of pages) {
      expect(page.page.count).toBeLessThanOrEqual(50);
      expect(page.cards.every((card) => card.description !== undefined)).toBe(
        true,
      );
    }
    // No full card was dropped to summary: every heavy card kept its text.
    const detailCalls = calls.filter(
      (call) =>
        call.path === "/boards/b4/cards" && call.query?.detail === "full",
    );
    for (const call of detailCalls) {
      expect((call.query?.ids ?? "").split(",").length).toBeLessThanOrEqual(50);
    }
    await client.close();
  });

  it.each([
    {
      local: false,
      description: "reordered cards",
      edit: () => {
        boardCardOrder.reverse();
        boardSeq += 1;
      },
    },
    {
      local: false,
      description: "archived card",
      edit: () => {
        cardOverrides.k2 = {
          id: "k2",
          title: "Archived",
          labelIds: [],
          archivedFromColumnId: "col1",
          archivedAt: 999,
        };
        boardRevision += 1;
      },
    },
    {
      local: true,
      description: "reordered cards",
      edit: () => {
        boardCardOrder.reverse();
        boardSeq += 1;
      },
    },
    {
      local: true,
      description: "removed card with the same sequence",
      edit: () => {
        boardCardOrder.splice(1, 1);
      },
    },
  ])(
    "rejects a mixed scan after $description (local: $local)",
    async ({ local, edit }) => {
      readModelMissing = local;
      const client = await connect();
      const read = (cursor?: string | null) =>
        client.callTool({
          name: "janosik_get_board",
          arguments: {
            boardId: "b1",
            detail: "summary",
            limit: 1,
            ...(cursor ? { cursor } : {}),
          },
        });
      const first = await read();
      expect(first.isError).toBeFalsy();
      const firstPage = docOf(first).page;
      expect(firstPage.next_cursor).toBeTruthy();
      expect(firstPage.scan_consistency).toBe(local ? "sequence" : "revision");
      edit();
      const changed = await read(firstPage.next_cursor);
      expect(changed.isError).toBe(true);
      expect(changed.structuredContent).toMatchObject({
        code: "board_changed",
        retryable: false,
      });
      expect(firstText(changed)).toMatch(/restart without a cursor/i);
      const restarted = await read();
      expect(restarted.isError).toBeFalsy();
      await client.close();
    },
  );

  it("refuses a page if the cards and summary were read from different revisions", async () => {
    changeRevisionOnCardPage = true;
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", detail: "summary", limit: 1 },
    });
    expect(result.structuredContent).toMatchObject({
      code: "board_changed",
      expectedRevision: 1,
      aggregateRevision: 2,
    });
    await client.close();
  });

  it("falls back to the aggregate when the server has no read model", async () => {
    readModelMissing = true;
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b1",
      limit: 2,
      detail: "summary",
      response_format: "json",
    });
    expect(pages.flatMap((page) => page.cards.map((card) => card.id))).toEqual([
      "k1",
      "k2",
      "k3",
      "k4",
    ]);
    expect(pages).toHaveLength(2);
    expect(pages.every((page) => page.read_model === "local")).toBe(true);
    expect(
      calls.some((call) => call.path === "/boards/b1" && call.method === "GET"),
    ).toBe(true);
    expect(pages[1]!.page.next_cursor).toBeNull();
    await client.close();
  });

  it("pages an epic over the aggregate", async () => {
    boardEpics = [
      {
        id: "epic-1",
        title: "Launch",
        description: "",
        color: "rose",
        status: "active",
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const before = board();
    cardOverrides = {
      k1: { ...before.cards.k1, epicId: "epic-1" },
      k3: { ...before.cards.k3, epicId: "epic-1" },
    };
    const client = await connect();
    const pages = await readAllPages(client, {
      boardId: "b1",
      epicId: "epic-1",
      limit: 1,
      detail: "summary",
      response_format: "json",
    });
    expect(pages.flatMap((page) => page.cards.map((card) => card.id))).toEqual([
      "k1",
      "k3",
    ]);
    expect(pages.every((page) => page.read_model === "local")).toBe(true);
    expect(pages[0]!.page.total).toBe(2);
    expect(calls.some((call) => call.path === "/boards/b1/summary")).toBe(
      false,
    );
    aggregateEtag = 'W/"revision-a"';
    const args = { boardId: "b1", epicId: "epic-1", limit: 1 };
    const first = await client.callTool({
      name: "janosik_get_board",
      arguments: args,
    });
    expect(docOf(first).page.scan_consistency).toBe("revision");
    aggregateEtag = 'W/"revision-b"';
    const changed = await client.callTool({
      name: "janosik_get_board",
      arguments: { ...args, cursor: docOf(first).page.next_cursor },
    });
    expect(changed.isError).toBe(true);
    expect(changed.structuredContent).toMatchObject({ code: "board_changed" });
    await client.close();
  });

  it.each(["full", "summary"])(
    "renders the same short card keys with and without pagination (%s)",
    async (detail) => {
      const fixture = board();
      cardOverrides.k1 = {
        ...fixture.cards.k1,
        title: "Work",
        issueKey: "JC-001",
      };
      cardOverrides.k2 = {
        ...fixture.cards.k2,
        title: "jc-002: Already named",
        issueKey: "JC-002",
      };
      cardOverrides.k9 = {
        ...fixture.cards.k9,
        title: "Archived work",
        issueKey: "JC-009",
      };
      const client = await connect();
      const args = { boardId: "b1", detail, include_archived: true };
      const name = "janosik_get_board";
      for (const paging of [{}, { limit: 10 }]) {
        const output = await client.callTool({
          name,
          arguments: { ...args, ...paging },
        });
        expect(output.isError).toBeFalsy();
        const text = firstText(output);
        expect(text).toContain("JC-001 Work");
        expect(text).toContain("jc-002: Already named");
        expect(text).not.toContain("JC-002 jc-002");
        expect(text).toContain("JC-009 Archived work");
        expect(text).toContain("`k9`");
      }
      const json = await client.callTool({
        name,
        arguments: { ...args, response_format: "json" },
      });
      expect(json.structuredContent).toMatchObject({
        board: { cards: { k1: { title: "Work", issueKey: "JC-001" } } },
      });
      await client.close();
    },
  );

  it("keeps the original full-board contract without limit or cursor", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_board",
      arguments: {
        boardId: "b1",
        detail: "summary",
        response_format: "json",
      },
    });
    expect(result.isError).toBeFalsy();
    const doc = result.structuredContent as {
      board: { cards: Record<string, unknown> };
      page?: unknown;
    };
    expect(doc.board.cards).toHaveProperty("k1");
    expect(doc.page).toBeUndefined();
    expect(calls.some((call) => call.path === "/boards/b1/summary")).toBe(
      false,
    );
    await client.close();
  });

  it("renders a markdown page with counts, cards and the next cursor", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "janosik_get_board",
      arguments: { boardId: "b1", limit: 2, detail: "summary" },
    });
    expect(result.isError).toBeFalsy();
    const text = firstText(result);
    expect(text).toContain("# Alpha");
    expect(text).toContain("Todo 4");
    expect(text).toContain("next_cursor = ");
    expect(text).toContain("First");
    expect(text).toContain("Widget task");
    expect(text).not.toContain("Contract card");
    expect(text.length).toBeLessThanOrEqual(25_000);
    await client.close();
  });
});

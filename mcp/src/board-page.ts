/**
 * Bounded board reads (JC-127).
 *
 * A full board aggregate is unbounded: on a large board it cannot fit an
 * MCP tool result, and downloading it per read also loads the server. When a
 * caller asks for a page (`limit` or `cursor`), this module uses the server's
 * TASK-200.9 read model instead:
 *
 * - `GET /boards/:id/summary?limit=1` for metadata, column counts, labels,
 *   epics and `seq`;
 * - `GET /boards/:id/cards?columnId=&cursor=&limit=` for keyset pages;
 * - `GET /boards/:id/cards?archived=1&cursor=&limit=` for the archive;
 * - `GET /boards/:id/cards?ids=&detail=full` for a bounded full-card batch.
 *
 * The MCP page is a linear traversal in board order: columns in board order,
 * cards in column order, then the archive (newest archived first) when
 * requested. The cursor is opaque and bound to the board + scope; changing
 * `detail` or `limit` keeps it valid, changing `columnId`/`epicId`/
 * `include_archived` does not.
 *
 * Every response is budgeted to `CHARACTER_LIMIT` for both JSON and markdown.
 * Oversized pages carry only the label and epic metadata they use and may
 * omit the workflow. When a page still does not fit, the reader halves the
 * page size, so `next_cursor` points exactly after the last returned card. A
 * single full card larger than the whole budget is returned as a summary and
 * named in `page.reduced_card_ids` — it is never dropped or truncated.
 *
 * `epicId` reads and servers without the read model fall back to a local
 * offset page over the aggregate, so the feature degrades gracefully.
 */

import { createHash } from "node:crypto";

import {
  BOARD_CARD_DETAIL_BATCH_MAX,
  boardEpicProgress,
  DEFAULT_CARD_PRIORITY,
  type Board,
  type BoardCardSummaryDto,
  type BoardReadColumnDto,
  type BoardReadSummaryDto,
  type Card,
  type EpicSummary,
  type Label,
} from "@janosik/shared";

import type { JanosikClient } from "./client.js";
import { CHARACTER_LIMIT, MAX_PAGE_SIZE } from "./constants.js";
import { ApiError } from "./errors.js";
import {
  errorResult,
  respond,
  type ResponseFormat,
  type ToolResult,
} from "./format.js";
import {
  blockedIds,
  sliceBoard,
  summarizeCard,
  type CardSummary,
} from "./project.js";
import { renderBoardPage } from "./render.js";

export type BoardDetail = "summary" | "full";

/** One paginated board read request, already validated by the tool schema. */
export interface BoardPageRequest {
  boardId: string;
  columnId?: string;
  epicId?: string;
  includeArchived: boolean;
  detail: BoardDetail;
  limit: number;
  cursor?: string;
}

/** The filters a cursor is bound to. */
export interface BoardPageScope {
  columnId: string | null;
  epicId: string | null;
  includeArchived: boolean;
}

/** A summary card on a page (the server read model adds `linkCount`). */
export interface PageCardSummary extends CardSummary {
  linkCount?: number;
}

/** A full card on a page: its column and read-model facets are explicit. */
export type PageCardFull = Card & {
  columnId: string;
  blocked?: boolean;
  linkCount?: number;
};

export type BoardPageCard = PageCardSummary | PageCardFull;

export interface BoardPageColumn {
  id: string;
  title: string;
  count: number;
  archivedCount: number;
  wipLimit: number | null;
}

/** Board metadata carried by every page. Deliberately bounded: no id lists. */
export interface BoardPageBoard {
  id: string;
  title: string;
  columns: BoardPageColumn[];
  labels: Label[];
  epics: EpicSummary[];
  cardKeyPrefix?: string;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  columnStyle?: Board["columnStyle"];
  workflow?: Board["workflow"];
  workflowInvalid?: true;
  agentPolicy?: Board["agentPolicy"];
  agentsPausedAt?: number;
  agentsPausedBy?: string;
  agentsPauseReason?: string;
}

export interface BoardPageMeta {
  limit: number;
  count: number;
  total: number;
  has_more: boolean;
  next_cursor: string | null;
  detail: BoardDetail;
  scope: BoardPageScope;
  reduced_card_ids: string[];
  scan_consistency: "revision" | "sequence" | "unverified";
  omitted_metadata?: BoardPageMetadataOmissions;
}

interface BoardPageMetadataOmissions {
  labels: number;
  epics: number;
  workflow: boolean;
}

export interface BoardPageDocument {
  board: BoardPageBoard;
  cards: BoardPageCard[];
  page: BoardPageMeta;
  seq: number;
  columnWip?: Record<string, { current: number; limit: number }>;
  read_model: "v1" | "local";
}

const CURSOR_VERSION = 2;
const CURSOR_MAX_LENGTH = 1024;
const SERVER_CURSOR_MAX_LENGTH = 512;
const ID_MAX_LENGTH = 128;

type PageCursor = {
  v: typeof CURSOR_VERSION;
  b: string;
  a: boolean;
  q?: number;
  r?: number;
  h?: string;
  u?: true;
} & (
  | {
      k: "board";
      p: "active";
      c?: string;
      s?: string;
    }
  | {
      k: "board";
      p: "archived";
      c?: string;
      s?: string;
    }
  | {
      k: "column";
      c: string;
      s?: string;
    }
  | {
      k: "local";
      o: number;
      c?: string;
      e?: string;
    }
);

type ServerPosition =
  | { kind: "active"; columnId?: string; cursor?: string }
  | { kind: "archived"; cursor?: string }
  | { kind: "done" };

interface Segment {
  kind: "column" | "archived";
  columnId?: string;
  startCursor?: string;
  cards: BoardCardSummaryDto[];
  nextCursor: string | null;
  hasMore: boolean;
}

interface ServerCollected {
  segments: Segment[];
  cards: BoardCardSummaryDto[];
  next: ServerPosition;
}

interface ComposedPage {
  document: BoardPageDocument;
  markdown: string;
  fits: boolean;
}

interface BuildPageInput {
  board: BoardPageBoard;
  cards: BoardPageCard[];
  scope: BoardPageScope;
  detail: BoardDetail;
  limit: number;
  total: number;
  nextCursor: string | null;
  reducedCardIds: string[];
  consistency: BoardPageMeta["scan_consistency"];
  seq: number;
  columnWip?: Record<string, { current: number; limit: number }>;
  readModel: "v1" | "local";
}

function encodeCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `The cursor is malformed (${field}); start a new read without cursor.`,
    );
  }
  return value;
}

function optionalId(value: unknown, field: string): string | undefined {
  const id = optionalString(value, field);
  if (id !== undefined && id.length > ID_MAX_LENGTH) {
    throw new Error(
      `The cursor is malformed (${field}); start a new read without cursor.`,
    );
  }
  return id;
}

function optionalServerCursor(value: unknown): string | undefined {
  const cursor = optionalString(value, "s");
  if (cursor !== undefined && cursor.length > SERVER_CURSOR_MAX_LENGTH) {
    throw new Error(
      "The cursor is malformed (s); start a new read without cursor.",
    );
  }
  return cursor;
}

function optionalRevision(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `The cursor is malformed (${field}); start a new read without cursor.`,
    );
  }
  return value;
}

interface ScanRevision {
  seq: number;
  aggregateRevision?: number;
  orderHash?: string;
}

function assertScanRevision(
  expected: ScanRevision | undefined,
  current: ScanRevision,
): void {
  if (expected === undefined) return;
  if (
    expected.seq === current.seq &&
    (expected.aggregateRevision === undefined ||
      expected.aggregateRevision === current.aggregateRevision) &&
    (expected.orderHash === undefined ||
      expected.orderHash === current.orderHash)
  ) {
    return;
  }
  throw new ApiError(409, {
    code: "board_changed",
    retryable: false,
    message:
      "The board changed during the scan. Restart without a cursor and discard pages from the previous scan.",
    expectedSeq: expected.seq,
    seq: current.seq,
    ...(expected.aggregateRevision !== undefined
      ? { expectedRevision: expected.aggregateRevision }
      : {}),
    ...(current.aggregateRevision !== undefined
      ? { aggregateRevision: current.aggregateRevision }
      : {}),
  });
}

function checkCursorRevision(
  cursor: PageCursor | null,
  revision: ScanRevision,
): void {
  if (cursor?.q !== undefined) {
    assertScanRevision(
      {
        seq: cursor.q,
        ...(cursor.r !== undefined ? { aggregateRevision: cursor.r } : {}),
        ...(cursor.h !== undefined ? { orderHash: cursor.h } : {}),
      },
      revision,
    );
  }
}

function scanConsistency(
  cursor: PageCursor | null,
  revision: ScanRevision,
): BoardPageMeta["scan_consistency"] {
  if (cursor?.u === true) return "unverified";
  return revision.aggregateRevision !== undefined ? "revision" : "sequence";
}

function cursorRevision(cursor: PageCursor | null, revision: ScanRevision) {
  return {
    q: revision.seq,
    ...(revision.aggregateRevision !== undefined
      ? { r: revision.aggregateRevision }
      : {}),
    ...(revision.orderHash !== undefined ? { h: revision.orderHash } : {}),
    ...(cursor?.u === true ? { u: true as const } : {}),
  };
}

function scopeError(): Error {
  return new Error(
    "This cursor was issued for a different board/column/epic/include_archived " +
      "scope. Reuse it with the same filters, or start a new read without cursor.",
  );
}

function decodeCursor(raw: string, request: BoardPageRequest): PageCursor {
  if (raw.length === 0 || raw.length > CURSOR_MAX_LENGTH) {
    throw new Error(
      "The cursor is malformed; start a new read without cursor.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new Error(
      "The cursor is malformed; start a new read without cursor.",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      "The cursor is malformed; start a new read without cursor.",
    );
  }
  const value = parsed as Record<string, unknown>;
  if (
    (value.v !== 1 && value.v !== CURSOR_VERSION) ||
    typeof value.b !== "string" ||
    typeof value.a !== "boolean"
  ) {
    throw new Error(
      "The cursor is malformed; start a new read without cursor.",
    );
  }
  if (value.b !== request.boardId) {
    throw new Error(
      `This cursor belongs to board ${value.b}, not ${request.boardId}. ` +
        "Start a new read without cursor.",
    );
  }
  if (value.a !== request.includeArchived) {
    throw new Error(
      "This cursor was issued with a different include_archived setting. " +
        "Reuse the same value, or start a new read without cursor.",
    );
  }
  const q = optionalRevision(value.q, "q");
  const r = optionalRevision(value.r, "r");
  const revision = {
    ...(q !== undefined ? { q } : {}),
    ...(r !== undefined ? { r } : {}),
    ...(q === undefined || value.u === true ? { u: true as const } : {}),
  };
  const s = optionalServerCursor(value.s);

  if (value.k === "board") {
    if (request.epicId !== undefined) throw scopeError();
    if (value.p === "archived") {
      // Old archive cursors did not record the originating column filter.
      if (value.v === 1) {
        throw new Error(
          "This archive cursor is from an older format. Start a new read without cursor.",
        );
      }
      const c = optionalId(value.c, "c");
      if (c !== request.columnId) throw scopeError();
      return {
        v: CURSOR_VERSION,
        b: request.boardId,
        a: request.includeArchived,
        ...revision,
        k: "board",
        p: "archived",
        ...(c !== undefined ? { c } : {}),
        ...(s !== undefined ? { s } : {}),
      };
    }
    if (value.p !== "active") {
      throw new Error(
        "The cursor is malformed; start a new read without cursor.",
      );
    }
    const c = optionalId(value.c, "c");
    if (request.columnId !== undefined) throw scopeError();
    return {
      v: CURSOR_VERSION,
      b: request.boardId,
      a: request.includeArchived,
      ...revision,
      k: "board",
      p: "active",
      ...(c !== undefined ? { c } : {}),
      ...(s !== undefined ? { s } : {}),
    };
  }

  if (value.k === "column") {
    if (request.epicId !== undefined) throw scopeError();
    const c = optionalId(value.c, "c");
    if (
      c === undefined ||
      request.columnId === undefined ||
      c !== request.columnId
    ) {
      throw scopeError();
    }
    return {
      v: CURSOR_VERSION,
      b: request.boardId,
      a: request.includeArchived,
      ...revision,
      k: "column",
      c,
      ...(s !== undefined ? { s } : {}),
    };
  }

  if (value.k === "local") {
    if (
      typeof value.o !== "number" ||
      !Number.isSafeInteger(value.o) ||
      value.o < 0
    ) {
      throw new Error(
        "The cursor is malformed; start a new read without cursor.",
      );
    }
    const c = optionalId(value.c, "c");
    const e = optionalId(value.e, "e");
    const h = optionalString(value.h, "h");
    if (h !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(h)) {
      throw new Error(
        "The cursor order fingerprint is malformed. Start without a cursor.",
      );
    }
    if (c !== request.columnId || e !== request.epicId) throw scopeError();
    return {
      v: CURSOR_VERSION,
      b: request.boardId,
      a: request.includeArchived,
      ...revision,
      ...(h !== undefined ? { h } : {}),
      k: "local",
      o: value.o,
      ...(c !== undefined ? { c } : {}),
      ...(e !== undefined ? { e } : {}),
    };
  }

  throw new Error("The cursor is malformed; start a new read without cursor.");
}

function encodeServerPosition(
  request: BoardPageRequest,
  position: ServerPosition,
  cursor: PageCursor | null,
  revision: ScanRevision,
): string | null {
  if (position.kind === "done") return null;
  const base = {
    v: CURSOR_VERSION,
    b: request.boardId,
    a: request.includeArchived,
    ...cursorRevision(cursor, revision),
  } as const;
  if (position.kind === "archived") {
    return encodeCursor({
      ...base,
      k: "board",
      p: "archived",
      ...(request.columnId !== undefined ? { c: request.columnId } : {}),
      ...(position.cursor !== undefined ? { s: position.cursor } : {}),
    });
  }
  if (position.columnId === undefined) return null;
  if (request.columnId !== undefined) {
    return encodeCursor({
      ...base,
      k: "column",
      c: request.columnId,
      ...(position.cursor !== undefined ? { s: position.cursor } : {}),
    });
  }
  return encodeCursor({
    ...base,
    k: "board",
    p: "active",
    c: position.columnId,
    ...(position.cursor !== undefined ? { s: position.cursor } : {}),
  });
}

function encodeLocalPosition(
  request: BoardPageRequest,
  offset: number,
  cursor: PageCursor | null,
  revision: ScanRevision,
): string {
  return encodeCursor({
    v: CURSOR_VERSION,
    b: request.boardId,
    a: request.includeArchived,
    ...cursorRevision(cursor, revision),
    k: "local",
    o: offset,
    ...(request.columnId !== undefined ? { c: request.columnId } : {}),
    ...(request.epicId !== undefined ? { e: request.epicId } : {}),
  });
}

function respondPage(
  composed: ComposedPage,
  responseFormat: ResponseFormat,
): ToolResult {
  return respond(
    responseFormat,
    composed.document as unknown as Record<string, unknown>,
    composed.markdown,
    "Read a single column with columnId, or a full card with janosik_get_card.",
  );
}

function oversizedEvenForOneCard(): ToolResult {
  return errorResult(
    `Error: the page exceeds the ${CHARACTER_LIMIT}-character budget even with ` +
      "reduced board metadata and card details. Read one card with janosik_get_card.",
    {
      ok: false,
      code: "payload_too_large",
      retryable: false,
      limit: CHARACTER_LIMIT,
    },
  );
}

function serverColumns(summary: BoardReadSummaryDto): BoardPageColumn[] {
  return summary.columns.map((column) => ({
    id: column.id,
    title: column.title,
    count: column.count,
    archivedCount: column.archivedCount,
    wipLimit: column.wipLimit,
  }));
}

function serverColumnWip(
  summary: BoardReadSummaryDto,
): Record<string, { current: number; limit: number }> | undefined {
  const entries = summary.columns.flatMap((column) =>
    column.wipLimit !== null
      ? [
          [
            column.id,
            { current: column.count, limit: column.wipLimit },
          ] as const,
        ]
      : [],
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function serverBoardMeta(
  summary: BoardReadSummaryDto,
): Omit<BoardPageBoard, "columns" | "labels" | "epics"> {
  const board = summary.board;
  return {
    id: board.id,
    title: board.title,
    ...(board.cardKeyPrefix !== undefined
      ? { cardKeyPrefix: board.cardKeyPrefix }
      : {}),
    ...(board.columnStyle !== undefined
      ? { columnStyle: board.columnStyle }
      : {}),
    ...(board.workflow !== undefined ? { workflow: board.workflow } : {}),
    ...(board.workflowInvalid === true
      ? { workflowInvalid: true as const }
      : {}),
    ...(board.agentPolicy !== undefined
      ? { agentPolicy: board.agentPolicy }
      : {}),
    ...(board.agentsPausedAt !== undefined
      ? { agentsPausedAt: board.agentsPausedAt }
      : {}),
    ...(board.agentsPausedBy !== undefined
      ? { agentsPausedBy: board.agentsPausedBy }
      : {}),
    ...(board.agentsPauseReason !== undefined
      ? { agentsPauseReason: board.agentsPauseReason }
      : {}),
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
    ...(board.archivedAt !== undefined ? { archivedAt: board.archivedAt } : {}),
  };
}

function serverSummaryCard(dto: BoardCardSummaryDto): PageCardSummary {
  return {
    id: dto.id,
    ...(dto.issueKey !== undefined ? { issueKey: dto.issueKey } : {}),
    title: dto.title,
    columnId: dto.columnId,
    ...(dto.epicId !== undefined ? { epicId: dto.epicId } : {}),
    priority: dto.priority ?? DEFAULT_CARD_PRIORITY,
    assigneeId: dto.assigneeId ?? null,
    dueDate: dto.dueDate ?? null,
    claimedBy: dto.claimedBy ?? null,
    leaseUntil: dto.leaseUntil ?? null,
    labelIds: dto.labelIds,
    archived: dto.archivedAt !== undefined,
    hasDescription: dto.descriptionChars > 0,
    descriptionChars: dto.descriptionChars,
    checklist: {
      done: dto.checklistDoneCount,
      total: dto.checklistItemCount,
    },
    blocked: dto.blocked,
    linkCount: dto.linkCount,
  };
}

function serverTotal(
  summary: BoardReadSummaryDto,
  request: BoardPageRequest,
): number {
  const active = summary.columns
    .filter(
      (column) =>
        request.columnId === undefined || column.id === request.columnId,
    )
    .reduce((total, column) => total + column.count, 0);
  if (!request.includeArchived) return active;
  const archived = Array.isArray(summary.archivedCardIds)
    ? summary.archivedCardIds.length
    : summary.columns.reduce(
        (total, column) => total + column.archivedCount,
        0,
      );
  return active + archived;
}

function serverActiveColumns(
  summary: BoardReadSummaryDto,
  request: BoardPageRequest,
): BoardReadColumnDto[] {
  return request.columnId === undefined
    ? summary.columns
    : summary.columns.filter((column) => column.id === request.columnId);
}

function validateServerScope(
  summary: BoardReadSummaryDto,
  request: BoardPageRequest,
): void {
  if (
    request.columnId !== undefined &&
    !summary.columns.some((column) => column.id === request.columnId)
  ) {
    throw new Error(
      `column ${request.columnId} is not on board ${request.boardId}. Call ` +
        "janosik_get_board without pagination for current ids.",
    );
  }
}

async function collectServerPage(
  client: JanosikClient,
  request: BoardPageRequest,
  summary: BoardReadSummaryDto,
  cursor: PageCursor | null,
  limit: number,
): Promise<ServerCollected> {
  const activeColumns = serverActiveColumns(summary, request);
  let phase: "active" | "archived" = "active";
  let columnIndex = 0;
  let serverCursor: string | undefined;

  if (cursor !== null) {
    if (cursor.k === "column") {
      const index = activeColumns.findIndex((column) => column.id === cursor.c);
      if (index < 0) throw staleScope(cursor.c);
      columnIndex = index;
      serverCursor = cursor.s;
    } else if (cursor.k === "board" && cursor.p === "archived") {
      phase = "archived";
      serverCursor = cursor.s;
    } else if (cursor.k === "board" && cursor.p === "active") {
      if (cursor.c !== undefined) {
        const index = activeColumns.findIndex(
          (column) => column.id === cursor.c,
        );
        if (index < 0) throw staleScope(cursor.c);
        columnIndex = index;
      }
      serverCursor = cursor.s;
    }
  }

  const segments: Segment[] = [];
  const cards: BoardCardSummaryDto[] = [];
  const hasArchived =
    request.includeArchived &&
    (Array.isArray(summary.archivedCardIds)
      ? summary.archivedCardIds.length > 0
      : summary.columns.some((column) => column.archivedCount > 0));
  let done = false;

  while (cards.length < limit && !done) {
    if (phase === "active") {
      if (columnIndex >= activeColumns.length) {
        if (hasArchived) {
          phase = "archived";
          serverCursor = undefined;
          continue;
        }
        break;
      }
      const column = activeColumns[columnIndex]!;
      if (column.cardIds.length === 0) {
        columnIndex += 1;
        serverCursor = undefined;
        continue;
      }
      const startCursor = serverCursor;
      const page = await client.listBoardCards(request.boardId, {
        columnId: column.id,
        ...(startCursor !== undefined ? { cursor: startCursor } : {}),
        limit: limit - cards.length,
      });
      assertScanRevision(summary, page);
      segments.push({
        kind: "column",
        columnId: column.id,
        ...(startCursor !== undefined ? { startCursor } : {}),
        cards: page.cards,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      });
      assertProgress(page.cards.length, page.hasMore);
      cards.push(...page.cards);
      if (page.hasMore) break;
      columnIndex += 1;
      serverCursor = undefined;
      continue;
    }

    const startCursor = serverCursor;
    const page = await client.listBoardCards(request.boardId, {
      archived: true,
      ...(startCursor !== undefined ? { cursor: startCursor } : {}),
      limit: limit - cards.length,
    });
    assertScanRevision(summary, page);
    segments.push({
      kind: "archived",
      ...(startCursor !== undefined ? { startCursor } : {}),
      cards: page.cards,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    });
    assertProgress(page.cards.length, page.hasMore);
    cards.push(...page.cards);
    if (page.hasMore) break;
    done = true;
  }

  return {
    segments,
    cards,
    next: nextServerPosition(segments, activeColumns, hasArchived),
  };
}

function staleScope(columnId: string): Error {
  return new Error(
    `The cursor points at column ${columnId}, which is no longer on the board ` +
      "(or is outside this read's columnId). Start a new read without cursor.",
  );
}

/** A page that claims more cards but returns none would loop forever. */
function assertProgress(count: number, hasMore: boolean): void {
  if (hasMore && count === 0) {
    throw new Error(
      "The server reported more cards but returned an empty page. Retry the " +
        "same read; if it repeats, upgrade the Janosik server.",
    );
  }
}

function nextServerPosition(
  segments: Segment[],
  activeColumns: BoardReadColumnDto[],
  hasArchived: boolean,
): ServerPosition {
  if (segments.length === 0) return { kind: "done" };
  const last = segments[segments.length - 1]!;
  if (last.hasMore) {
    if (last.nextCursor === null) {
      throw new Error(
        "The server reported more cards but returned no cursor. Retry the " +
          "same read; if it repeats, upgrade the Janosik server.",
      );
    }
    return last.kind === "archived"
      ? { kind: "archived", cursor: last.nextCursor }
      : {
          kind: "active",
          columnId: last.columnId,
          cursor: last.nextCursor,
        };
  }
  if (last.kind === "archived") return { kind: "done" };
  const index = activeColumns.findIndex(
    (column) => column.id === last.columnId,
  );
  let nextIndex = index + 1;
  // An empty column is not a page: skip it, or the traversal would end with
  // a zero-card page and a null cursor.
  while (
    nextIndex < activeColumns.length &&
    activeColumns[nextIndex]!.cardIds.length === 0
  ) {
    nextIndex += 1;
  }
  const next = activeColumns[nextIndex];
  if (next !== undefined) return { kind: "active", columnId: next.id };
  return hasArchived ? { kind: "archived" } : { kind: "done" };
}

async function composeServerPage(
  client: JanosikClient,
  request: BoardPageRequest,
  summary: BoardReadSummaryDto,
  collected: ServerCollected,
  cursor: PageCursor | null,
  limit: number,
  forceSummary: boolean,
): Promise<ComposedPage> {
  const reduced: string[] = [];
  let cards: BoardPageCard[];

  if (
    request.detail === "full" &&
    !forceSummary &&
    collected.cards.length > 0
  ) {
    const ids = collected.cards.map((card) => card.id);
    let details;
    try {
      details = await client.getBoardCardDetails(request.boardId, ids);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        throw new ApiError(409, {
          code: "board_changed",
          retryable: false,
          message:
            "A card disappeared while reading this page. Restart the scan without a cursor.",
          expectedSeq: summary.seq,
        });
      }
      throw error;
    }
    assertScanRevision(summary, details);
    const byId = new Map(
      details.cards.map((detail) => [detail.card.id, detail]),
    );
    cards = collected.cards.map((dto) => {
      const detail = byId.get(dto.id);
      if (detail === undefined) {
        reduced.push(dto.id);
        return serverSummaryCard(dto);
      }
      return {
        ...detail.card,
        columnId: detail.columnId,
        blocked: detail.blocked,
        linkCount: detail.linkCount,
      };
    });
  } else {
    if (request.detail === "full") {
      reduced.push(...collected.cards.map((card) => card.id));
    }
    cards = collected.cards.map(serverSummaryCard);
  }

  const board: BoardPageBoard = {
    ...serverBoardMeta(summary),
    columns: serverColumns(summary),
    labels: summary.labels,
    epics: summary.epics,
  };
  return buildPage({
    board,
    cards,
    scope: pageScope(request),
    detail: request.detail,
    limit,
    total: serverTotal(summary, request),
    nextCursor: encodeServerPosition(request, collected.next, cursor, summary),
    consistency: scanConsistency(cursor, summary),
    reducedCardIds: reduced,
    seq: summary.seq,
    ...(serverColumnWip(summary) !== undefined
      ? { columnWip: serverColumnWip(summary) }
      : {}),
    readModel: "v1",
  });
}

async function serverPage(
  client: JanosikClient,
  request: BoardPageRequest,
  summary: BoardReadSummaryDto,
  cursor: PageCursor | null,
  pageLimit: number,
  responseFormat: ResponseFormat,
): Promise<ToolResult> {
  let target = pageLimit;
  for (;;) {
    const collected = await collectServerPage(
      client,
      request,
      summary,
      cursor,
      target,
    );
    const composed = await composeServerPage(
      client,
      request,
      summary,
      collected,
      cursor,
      target,
      false,
    );
    if (composed.fits) return respondPage(composed, responseFormat);
    if (target <= 1) break;
    target = Math.max(1, Math.floor(target / 2));
  }

  if (request.detail === "full") {
    const collected = await collectServerPage(
      client,
      request,
      summary,
      cursor,
      1,
    );
    const fallback = await composeServerPage(
      client,
      request,
      summary,
      collected,
      cursor,
      1,
      true,
    );
    if (fallback.fits) return respondPage(fallback, responseFormat);
  }
  return oversizedEvenForOneCard();
}

function pageScope(request: BoardPageRequest): BoardPageScope {
  return {
    columnId: request.columnId ?? null,
    epicId: request.epicId ?? null,
    includeArchived: request.includeArchived,
  };
}

function buildPage(input: BuildPageInput): ComposedPage {
  const complete = composePage(input);
  if (complete.fits) return complete;

  const { board, cards, scope } = input;
  const labelIds = new Set(cards.flatMap((card) => card.labelIds));
  const epicIds = new Set(cards.map((card) => card.epicId));
  if (scope.epicId !== null) epicIds.add(scope.epicId);
  const labels = board.labels.filter((label) => labelIds.has(label.id));
  const epics = board.epics.filter((epic) => epicIds.has(epic.id));
  const omittedMetadata = {
    labels: board.labels.length - labels.length,
    epics: board.epics.length - epics.length,
    workflow: false,
  };
  const scoped = {
    ...input,
    board: { ...board, labels, epics },
  };
  const page =
    omittedMetadata.labels > 0 || omittedMetadata.epics > 0
      ? composePage(scoped, omittedMetadata)
      : complete;
  if (board.workflow === undefined || page.fits) return page;

  const { workflow: _workflow, ...withoutWorkflow } = scoped.board;
  return composePage(
    { ...input, board: withoutWorkflow },
    { ...omittedMetadata, workflow: true },
  );
}

function composePage(
  input: BuildPageInput,
  omittedMetadata?: BoardPageMetadataOmissions,
): ComposedPage {
  const board = input.board;
  const cards = input.cards;
  const page: BoardPageMeta = {
    limit: input.limit,
    count: cards.length,
    total: input.total,
    has_more: input.nextCursor !== null,
    next_cursor: input.nextCursor,
    detail: input.detail,
    scope: input.scope,
    reduced_card_ids: input.reducedCardIds,
    scan_consistency: input.consistency,
    ...(omittedMetadata !== undefined
      ? { omitted_metadata: omittedMetadata }
      : {}),
  };
  const document: BoardPageDocument = {
    board,
    cards,
    page,
    seq: input.seq,
    ...(input.columnWip !== undefined ? { columnWip: input.columnWip } : {}),
    read_model: input.readModel,
  };
  const markdown =
    renderBoardPage({
      board: { id: board.id, title: board.title },
      columns: board.columns.map((column) => ({
        id: column.id,
        title: column.title,
        count: column.count,
        wipLimit: column.wipLimit,
      })),
      cards: cards.map((card) => {
        const archived =
          "archived" in card ? card.archived : card.archivedAt !== undefined;
        return {
          id: card.id,
          title: card.title,
          columnId: card.columnId,
          ...(card.issueKey !== undefined ? { issueKey: card.issueKey } : {}),
          ...(card.epicId !== undefined ? { epicId: card.epicId } : {}),
          ...(card.priority !== undefined ? { priority: card.priority } : {}),
          ...(card.dueDate !== undefined && card.dueDate !== null
            ? { dueDate: card.dueDate }
            : {}),
          ...(card.assigneeId !== undefined && card.assigneeId !== null
            ? { assigneeId: card.assigneeId }
            : {}),
          ...(card.claimedBy !== undefined && card.claimedBy !== null
            ? { claimedBy: card.claimedBy }
            : {}),
          labelIds: card.labelIds,
          archived,
          ...("archivedAt" in card && card.archivedAt !== undefined
            ? { archivedAt: card.archivedAt }
            : {}),
          ...("checklists" in card && card.checklists !== undefined
            ? { checklists: card.checklists }
            : {}),
          ...("checklist" in card && card.checklist !== undefined
            ? { checklist: card.checklist }
            : {}),
          ...("links" in card && card.links !== undefined
            ? { links: card.links }
            : {}),
          ...("linkCount" in card && card.linkCount !== undefined
            ? { linkCount: card.linkCount }
            : {}),
          ...("blocked" in card && card.blocked !== undefined
            ? { blocked: card.blocked }
            : {}),
        };
      }),
      labels: board.labels,
      epics: board.epics.map(({ id, title, issueNumber }) => ({
        id,
        title,
        issueNumber,
      })),
      detail: input.detail,
      count: cards.length,
      total: input.total,
      nextCursor: input.nextCursor,
      reducedCardIds: input.reducedCardIds,
      omittedMetadata,
      scope: input.scope,
    }) +
    (input.consistency === "unverified"
      ? "\n\nThis legacy cursor has no original revision. Restart without a cursor before relying on scan completeness."
      : "");
  const fits =
    markdown.length <= CHARACTER_LIMIT &&
    JSON.stringify(document, null, 2).length <= CHARACTER_LIMIT;
  return { document, markdown, fits };
}

function localColumns(board: Board): BoardPageColumn[] {
  const archivedByColumn = new Map<string, number>();
  for (const card of Object.values(board.cards)) {
    if (card.archivedAt === undefined) continue;
    const columnId = card.archivedFromColumnId;
    if (columnId === undefined) continue;
    archivedByColumn.set(columnId, (archivedByColumn.get(columnId) ?? 0) + 1);
  }
  return board.columns.map((column) => ({
    id: column.id,
    title: column.title,
    count: column.cardIds.length,
    archivedCount: archivedByColumn.get(column.id) ?? 0,
    wipLimit: column.wipLimit ?? null,
  }));
}

function localColumnWip(
  board: Board,
): Record<string, { current: number; limit: number }> | undefined {
  const entries = board.columns.flatMap((column) =>
    column.wipLimit !== undefined
      ? [
          [
            column.id,
            { current: column.cardIds.length, limit: column.wipLimit },
          ] as const,
        ]
      : [],
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function localBoardMeta(
  board: Board,
): Omit<BoardPageBoard, "columns" | "labels" | "epics"> {
  return {
    id: board.id,
    title: board.title,
    ...(board.cardKeyPrefix !== undefined
      ? { cardKeyPrefix: board.cardKeyPrefix }
      : {}),
    ...(board.columnStyle !== undefined
      ? { columnStyle: board.columnStyle }
      : {}),
    ...(board.workflow !== undefined ? { workflow: board.workflow } : {}),
    ...(board.workflowInvalid === true
      ? { workflowInvalid: true as const }
      : {}),
    ...(board.agentPolicy !== undefined
      ? { agentPolicy: board.agentPolicy }
      : {}),
    ...(board.agentsPausedAt !== undefined
      ? { agentsPausedAt: board.agentsPausedAt }
      : {}),
    ...(board.agentsPausedBy !== undefined
      ? { agentsPausedBy: board.agentsPausedBy }
      : {}),
    ...(board.agentsPauseReason !== undefined
      ? { agentsPauseReason: board.agentsPauseReason }
      : {}),
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
    ...(board.archivedAt !== undefined ? { archivedAt: board.archivedAt } : {}),
  };
}

interface LocalCard {
  card: Card;
  columnId: string;
}

/**
 * Flatten one sliced board in read order: columns, then archived cards (newest
 * archived first), then any active card outside a column. Archived cards carry
 * the column they were archived from, so a page can still group them.
 */
function flattenLocalBoard(board: Board): LocalCard[] {
  const list: LocalCard[] = [];
  const seen = new Set<string>();
  for (const column of board.columns) {
    for (const id of column.cardIds) {
      const card = board.cards[id];
      if (card === undefined || seen.has(id)) continue;
      seen.add(id);
      list.push({ card, columnId: column.id });
    }
  }
  const archived = Object.values(board.cards)
    .filter((card) => card.archivedAt !== undefined && !seen.has(card.id))
    .sort(
      (a, b) =>
        (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || b.id.localeCompare(a.id),
    );
  for (const card of archived) {
    seen.add(card.id);
    list.push({ card, columnId: card.archivedFromColumnId ?? "" });
  }
  const leftovers = Object.values(board.cards)
    .filter((card) => !seen.has(card.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const card of leftovers) {
    list.push({ card, columnId: card.archivedFromColumnId ?? "" });
  }
  return list;
}

function localSummaryCard(
  card: Card,
  columnId: string,
  blocked: ReadonlySet<string>,
): PageCardSummary {
  return {
    ...summarizeCard(card, columnId, new Set(blocked)),
    linkCount: card.links?.length ?? 0,
  };
}

function localCard(
  card: Card,
  columnId: string,
  blocked: ReadonlySet<string>,
): PageCardFull {
  return {
    ...card,
    columnId,
    blocked: blocked.has(card.id),
    linkCount: card.links?.length ?? 0,
  };
}

async function localPage(
  client: JanosikClient,
  request: BoardPageRequest,
  cursor: PageCursor | null,
  pageLimit: number,
  responseFormat: ResponseFormat,
): Promise<ToolResult> {
  const {
    board: full,
    seq,
    etag,
  } = await client.getBoardWithSeq(request.boardId);
  if (
    request.epicId !== undefined &&
    !full.epics?.some((epic) => epic.id === request.epicId)
  ) {
    return errorResult(
      `Error: epic ${request.epicId} is not on board ${request.boardId}. ` +
        "Call janosik_get_board for current epic ids.",
    );
  }
  const sliced = sliceBoard(
    full,
    request.columnId,
    request.includeArchived,
    request.epicId,
  );
  if (sliced === null) {
    return errorResult(
      `Error: column ${request.columnId} is not on board ${request.boardId}. ` +
        "Call janosik_get_board without columnId for current ids.",
    );
  }

  const flat = flattenLocalBoard(sliced);
  // Pin the full response validator when the server supplies it. Older
  // servers still pin order and location to detect shifts in local offsets.
  const orderHash = createHash("sha256")
    .update(
      JSON.stringify(
        flat.map(({ card, columnId }) => [
          card.id,
          columnId,
          card.archivedAt ?? null,
        ]),
      ),
    )
    .update(etag ?? "")
    .digest("base64url");
  const revision = { seq, orderHash };
  checkCursorRevision(cursor, revision);
  const consistency =
    etag && cursor?.u !== true ? "revision" : scanConsistency(cursor, revision);
  const total = flat.length;
  const offset = cursor?.k === "local" ? cursor.o : 0;
  const blocked = blockedIds(full);
  const progress = boardEpicProgress(full);
  const board: BoardPageBoard = {
    ...localBoardMeta(full),
    columns: localColumns(full),
    labels: full.labels,
    epics: (full.epics ?? []).map(({ description: _description, ...epic }) => ({
      ...epic,
      progress: progress.get(epic.id) ?? { total: 0, done: 0, open: 0 },
    })),
  };

  let target = pageLimit;
  for (;;) {
    const page = flat.slice(offset, offset + target);
    const nextCursor =
      offset + page.length < total
        ? encodeLocalPosition(request, offset + page.length, cursor, revision)
        : null;
    const cards: BoardPageCard[] = page.map(({ card, columnId }) =>
      request.detail === "full"
        ? localCard(card, columnId, blocked)
        : localSummaryCard(card, columnId, blocked),
    );
    const composed = buildPage({
      board,
      cards,
      scope: pageScope(request),
      detail: request.detail,
      limit: target,
      total,
      nextCursor,
      reducedCardIds: [],
      seq,
      ...(localColumnWip(full) !== undefined
        ? { columnWip: localColumnWip(full) }
        : {}),
      consistency,
      readModel: "local",
    });
    if (composed.fits) return respondPage(composed, responseFormat);

    if (target <= 1) {
      if (request.detail === "full" && page.length === 1) {
        const fallback = buildPage({
          board,
          cards: [localSummaryCard(page[0]!.card, page[0]!.columnId, blocked)],
          scope: pageScope(request),
          detail: request.detail,
          limit: 1,
          total,
          nextCursor,
          reducedCardIds: [page[0]!.card.id],
          seq,
          ...(localColumnWip(full) !== undefined
            ? { columnWip: localColumnWip(full) }
            : {}),
          consistency,
          readModel: "local",
        });
        if (fallback.fits) return respondPage(fallback, responseFormat);
      }
      return oversizedEvenForOneCard();
    }
    target = Math.max(1, Math.floor(target / 2));
  }
}

function isReadModelUnavailable(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === 404 || error.status === 405)
  );
}

/**
 * Read one bounded board page. Without a cursor/limit the caller stays on the
 * original full-board path; this entry point is only for paged reads.
 */
export async function readBoardPage(
  client: JanosikClient,
  request: BoardPageRequest,
  responseFormat: ResponseFormat,
): Promise<ToolResult> {
  const requestedLimit = Math.min(
    Math.max(1, Math.trunc(request.limit)),
    MAX_PAGE_SIZE,
  );
  const pageLimit =
    request.detail === "full"
      ? Math.min(requestedLimit, BOARD_CARD_DETAIL_BATCH_MAX)
      : requestedLimit;
  let cursor: PageCursor | null = null;
  if (request.cursor !== undefined) {
    try {
      cursor = decodeCursor(request.cursor, request);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return errorResult(`Error: ${error.message}`, {
        ok: false,
        code: "invalid_cursor",
        retryable: false,
      });
    }
  }

  if (request.epicId !== undefined || cursor?.k === "local") {
    return localPage(client, request, cursor, pageLimit, responseFormat);
  }

  let summary: BoardReadSummaryDto;
  try {
    summary = await client.getBoardSummary(request.boardId, 1);
  } catch (error) {
    if (isReadModelUnavailable(error) && cursor === null) {
      return localPage(client, request, null, pageLimit, responseFormat);
    }
    throw error;
  }
  checkCursorRevision(cursor, summary);
  validateServerScope(summary, request);
  return serverPage(
    client,
    request,
    summary,
    cursor,
    pageLimit,
    responseFormat,
  );
}

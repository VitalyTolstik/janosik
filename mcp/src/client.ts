import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { JOURNAL_SESSION_HEADER, QUOTA_HEADER } from "@janosik/shared";
import { setTimeout as sleep } from "node:timers/promises";
/**
 * HTTP client for a Janosik instance. Two transports under one roof:
 *
 * - the **command log** (`POST /boards/:id/commands`) — every content change
 *   (columns, cards, labels, checklists, links) travels as a `BoardAction`,
 *   the same reducer action the UI dispatches, with the idempotency key and
 *   clock stamped here so tools never touch those details;
 * - the **REST surface** — boards, members, comments, attachments, shares,
 *   activity and the caller's own account.
 *
 * Auth is a personal API token (`Bearer jnk_…`), which every guarded route
 * accepts alongside a session JWT (TASK-36.1).
 */

import {
  toolRequestContext,
  type DiagnosticScope,
} from "./http-tool-lifecycle.js";
import type {
  ActivityFeedPage,
  AgentRunDto,
  AgentSessionDto,
  AgentSessionHeartbeatRequest,
  ApprovalDecisionRequest,
  ApprovalListQuery,
  ApprovalRequestDto,
  AttachmentDto,
  AuthMeResponseDto,
  OwnJournalResult,
  BoardAction,
  BoardAggregate,
  BoardCardDetailDto,
  BoardEpicDetailDto,
  BoardCardDetailsDto,
  BoardCardPageDto,
  BoardCardLookupHit,
  BoardCardLookupQuery,
  BoardCardSearchResult,
  BoardEnvelope,
  BoardReadSummaryDto,
  BoardMemberDto,
  BoardReadyDto,
  BoardRole,
  BoardShareDto,
  BoardSummary,
  BoardsReadyDto,
  CardClaimIntentResponse,
  CardContextDto,
  CardIntentResponse,
  CardMoveIntentResponse,
  ClaimCardIntentRequest,
  CommentDto,
  CommentKind,
  CommentPage,
  CommentRevisionPage,
  CommandBatchRequest,
  CommandBatchResponse,
  CommandRequest,
  CommandResponse,
  CreateAgentSessionRequest,
  CreateApprovalRequest,
  CreateShareRequest,
  EndAgentSessionRequest,
  InviteMemberRequest,
  MoveCardIntentRequest,
  PatchCardIntentRequest,
  PlanApplyRequest,
  PlanApplyResponse,
  PlanPreviewDto,
  PlanRequest,
  RevertPreviewDto,
  RunDetailDto,
  RunListQuery,
  UpdateMemberRequest,
  UpdateShareRequest,
  WorkspaceSearchResult,
} from "@janosik/shared";
import type {
  Board,
  BoardStarterLocale,
  BoardTemplateSelection,
  DeletedBoardItemsDto,
} from "@janosik/shared";
import {
  CARD_INTENT_API_HEADER,
  READY_WORK_LIMIT_DEFAULT,
  READY_WORK_LIMIT_MAX,
  READY_WORK_WAIT_MAX_MS,
} from "@janosik/shared";
import {
  API_PREFIX,
  COMMAND_RETRIES,
  COMMAND_RETRY_DELAY_MS,
  REQUEST_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MS,
} from "./constants.js";
import {
  ApiError,
  NoChangeError,
  UnknownWriteOutcomeError,
  RATE_LIMIT_MAX_ATTEMPTS,
  isMissingReadRoute,
  isRateLimited,
  isTransientNetworkError,
  parseRetryAfter,
  rateLimitDelayMs,
} from "./errors.js";
import { newCommandId, newIdempotencyKey } from "./ids.js";

/** `Omit` that distributes over a union, so each action keeps its own shape. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/**
 * A reducer action as the tools build it: `at` and `boardId` are stamped
 * here. Typed against the shared `BoardAction` union, so a tool that sends a
 * misspelt or missing field fails to compile instead of failing at the API.
 */
export type CommandAction = DistributiveOmit<BoardAction, "at" | "boardId">;

/** Optimistic-concurrency preconditions a command may carry. */
export interface CommandOptions {
  ifMatch?: number;
  ifMatchVersions?: Record<string, number>;
  /**
   * Pin the idempotency key (TASK-157, E14). A create tool passes the
   * client-supplied entity id here, so re-issuing the same call (an agent
   * retry) reuses the key and the server returns the first result instead of
   * minting a duplicate.
   */
  commandId?: string;
  /**
   * TASK-166.5: the approval that authorizes this exact plan. Sent as
   * `X-Approval-Id`; omit it and a destructive call answers
   * `409 approval_required` with the created request id.
   */
  approvalId?: string;
  /**
   * TASK-166.4: optional REST-level `Idempotency-Key`. Honoured by the
   * server for `duplicate_card`; other commands are already idempotent by
   * `commandId`.
   */
  idempotencyKey?: string;
  /**
   * Accept a command the server applied as a no-op. By default an empty
   * `versions` map (nothing changed: an unknown id, or the value was already
   * set) is reported as a {@link NoChangeError}, so an agent never reads
   * "done" for a write that did nothing.
   */
  allowNoChange?: boolean;
}

/**
 * One command of a batch (TASK-160): the action plus its own preconditions.
 * A batch shares one board lock and one aggregate load, so a create and its
 * follow-up field commands travel together in one round-trip. Preconditions
 * are checked at each command's own point in the batch — pin the board
 * version on the *first* command only.
 */
export interface BatchCommandItem {
  action: CommandAction;
  ifMatch?: number;
  ifMatchVersions?: Record<string, number>;
  /**
   * Pin this command's idempotency key. A create tool passes the
   * client-supplied entity id here, so a retried batch reuses the key and the
   * server returns the first result instead of minting a duplicate.
   */
  commandId?: string;
  /**
   * TASK-166.5: approval for this batch. All items must name the same
   * approval; the header authorizes the whole batch.
   */
  approvalId?: string;
}

/**
 * Tagged template for API paths: every interpolated value is a single,
 * percent-encoded path segment. An id such as `../boards/x?` can then never
 * re-target a request to another route.
 */
export function apiPath(
  strings: TemplateStringsArray,
  ...values: Array<string | number>
): string {
  return strings.reduce(
    (out, part, index) =>
      index < values.length
        ? out + part + encodeURIComponent(String(values[index]))
        : out + part,
    "",
  );
}

/** One downloaded attachment blob. */
export interface DownloadedFile {
  bytes: Buffer;
  contentType: string;
  fileName: string | null;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  /** A POST that only computes a preview. */
  readOnly?: boolean;
  body?: unknown;
  query?: Record<string, string | number | undefined>;
  /** Send `body` as `multipart/form-data` (used by attachment upload). */
  form?: FormData;
  /** Read headers and body under the same attempt and transfer deadline. */
  consume?: (response: Response) => Promise<unknown>;
  /** Recovery verifies the requested session through its own route. */
  skipAgentSession?: boolean;
  diagnosticScope?: DiagnosticScope;
  /** A board-context lookup is separate from the final resource request. */
  resolvingBoard?: boolean;
  /** Caller cancellation, including an optional end-to-end wait deadline. */
  signal?: AbortSignal;
  /** Override the JSON request budget (long-polls hold up to 60 s). */
  timeoutMs?: number;
  /** Disable the one-shot network retry (a long-poll has its own deadline). */
  retry?: boolean;
  /**
   * Disable the generic 429/503 rate-limit retry so a caller with its own
   * deadline (a ready long-poll) can bound every pause against it.
   */
  rateLimitRetry?: boolean;
  /** TASK-166.5: send `X-Approval-Id` with a lifecycle REST operation. */
  approvalId?: string;
  /** Extra request headers (`Idempotency-Key`, TASK-166.4). */
  headers?: Record<string, string>;
}

type ReadRequestOptions = Pick<
  RequestOptions,
  "signal" | "retry" | "rateLimitRetry" | "timeoutMs"
>;

function buildQuery(query?: Record<string, string | number | undefined>) {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

/** Optional bounds for one ready/work long-poll request. */
export interface ReadyWorkQuery {
  signal?: AbortSignal;
  /** Cards to return, 1–100 (default 30). */
  limit?: number;
  /** Server-side hold in ms, 0–60 000; 0 is a snapshot. */
  waitMs?: number;
  /** The board `seq` from the previous answer (long-poll cursor). */
  since?: number;
  /** HTTP budget for this call, when the caller has its own deadline. */
  timeoutMs?: number;
}

/** Extra budget on top of a server-side hold before the HTTP call fails. */
const READY_POLL_GRACE_MS = 10_000;

export class JanosikClient {
  /**
   * TASK-166: active agent sessions, keyed by board. A session belongs to one
   * board, so the header is only attached to that board's requests; starting
   * a session on board B must not invalidate the run already open on board A.
   */
  private readonly agentSessions = new Map<string, string>();

  private readonly journalScopes = new Map<string, DiagnosticScope>();
  private readonly connectionScope: DiagnosticScope;
  private selectedJournalScope: DiagnosticScope;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {
    this.connectionScope = this.newDiagnosticScope();
    this.selectedJournalScope = this.connectionScope;
  }

  private newDiagnosticScope(): DiagnosticScope {
    const proof = randomBytes(32).toString("base64url");
    return {
      proof,
      owner: createHmac("sha256", this.token).update(proof).digest("hex"),
    };
  }

  diagnosticScope(): DiagnosticScope {
    return this.selectedJournalScope;
  }

  private adoptSession(
    boardId: string,
    sessionId: string,
    scope: DiagnosticScope,
  ): void {
    this.agentSessions.set(boardId, sessionId);
    this.journalScopes.set(boardId, scope);
    this.selectedJournalScope = scope;
  }

  async findOwnLogs(
    requestId: string,
    signal: AbortSignal,
    boardId?: string,
    cursor?: string,
  ): Promise<OwnJournalResult> {
    const scope =
      boardId === undefined
        ? this.diagnosticScope()
        : this.journalScopes.get(boardId);
    // Refused starts are scoped to this connection rather than to a board.
    // Preserve the restricted view on every page, including empty ones.
    const continueRefusal = cursor?.startsWith("f.");
    if (!scope || (continueRefusal && boardId !== undefined))
      return { records: [] };
    const read = async (diagnosticScope: DiagnosticScope, refused = false) => {
      const { records, nextCursor } = await this.request<OwnJournalResult>(
        "/agent-diagnostics/logs",
        {
          query: {
            requestId,
            cursor: continueRefusal ? cursor?.slice(2) : cursor,
          },
          signal,
          diagnosticScope,
        },
      );
      // Older collectors may return a stale upstream ID on a tool summary,
      // including as an exact match for that ID. Trust only response rows.
      return {
        ...(nextCursor
          ? { nextCursor: refused ? "f." + nextCursor : nextCursor }
          : {}),
        records: records.flatMap((record) => {
          if (
            refused &&
            !(
              (record.status !== undefined && record.status >= 400) ||
              record.level === "warn" ||
              record.level === "error"
            )
          )
            return [];
          if (record.source !== "mcp" || !record.event.startsWith("tool."))
            return [record];
          if (record.requestId !== requestId) return [];
          const { upstreamRequestId: _unverified, ...summary } = record;
          return [summary];
        }),
      };
    };
    if (continueRefusal) return read(this.connectionScope, true);
    const result = await read(scope);
    if (
      !cursor &&
      !result.nextCursor &&
      boardId === undefined &&
      scope !== this.connectionScope &&
      result.records.length === 0
    ) {
      // A refused start has no board session yet. Never widen a successful
      // start or reattach into a lookup of a previous connection-wide proof.
      return read(this.connectionScope, true);
    }
    return result;
  }

  /** The session attached to requests for `boardId`, if any. */
  agentSessionFor(boardId: string): string | null {
    return this.agentSessions.get(boardId) ?? null;
  }

  /**
   * Low-level request; throws {@link ApiError} on any non-2xx response.
   *
   * Two independent retry budgets:
   * - a GET that fails on the network is retried once (reads are safe to
   *   repeat); a write only when it carries an `Idempotency-Key`, so the
   *   server replays the first result instead of applying the body twice;
   * - TASK-200.3: a `429`/`503 rate_limited` is retried up to
   *   {@link RATE_LIMIT_MAX_ATTEMPTS} in total, honouring `Retry-After` and
   *   adding jittered exponential backoff. A rate-limit refusal happens before
   *   the handler, so repeating the same body is safe even for an unkeyed
   *   write; command bodies additionally keep their `commandId`.
   */
  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    options.signal?.throwIfAborted();
    const resource = /^\/(cards|comments|attachments)\/([^/?]+)/.exec(path);
    const route = {
      boardId:
        resource &&
        options.diagnosticScope === undefined &&
        this.agentSessions.size > 0
          ? await this.resolveResourceBoard(
              resource[1],
              resource[2],
              options.signal,
            )
          : boardIdOfPath(path),
      isResource: resource !== null,
    };
    const keyedWrite =
      options.headers?.["Idempotency-Key"] !== undefined &&
      (options.method ?? "GET") !== "GET";
    const networkAttempts =
      options.retry === false
        ? 1
        : (options.method ?? "GET") === "GET" || keyedWrite
          ? 2
          : 1;
    let attempt = 0;
    let networkAttempt = 0;
    let rateLimitAttempt = 0;
    let unknownOutcome: UnknownWriteOutcomeError | undefined;
    for (;;) {
      options.signal?.throwIfAborted();
      try {
        return await this.send<T>(
          path,
          options,
          route,
          ++attempt,
          networkAttempts +
            (options.rateLimitRetry === false
              ? 0
              : RATE_LIMIT_MAX_ATTEMPTS - 1),
        );
      } catch (error) {
        options.signal?.throwIfAborted();
        if (error instanceof UnknownWriteOutcomeError) unknownOutcome = error;
        if (
          options.rateLimitRetry !== false &&
          isRateLimited(error) &&
          rateLimitAttempt < RATE_LIMIT_MAX_ATTEMPTS - 1
        ) {
          rateLimitAttempt += 1;
          await sleep(
            rateLimitDelayMs(error, rateLimitAttempt),
            undefined,
            options.signal ? { signal: options.signal } : undefined,
          );
          continue;
        }
        const cause =
          error instanceof UnknownWriteOutcomeError ? error.cause : error;
        const retryable =
          isTransientNetworkError(cause) ||
          (keyedWrite && isAmbiguousGatewayError(cause));
        networkAttempt += 1;
        if (networkAttempt >= networkAttempts || !retryable) {
          throw unknownOutcome ?? error;
        }
      }
    }
  }

  private async resolveResourceBoard(
    kind: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const tracker = toolRequestContext.getStore();
    const context = await this.request<{ boardId: string }>(
      `/${kind}/${id}/board-context`,
      {
        signal,
        diagnosticScope: this.connectionScope,
        resolvingBoard: true,
      },
    ).catch((error: unknown) => {
      tracker?.routeTo(this.connectionScope);
      throw error;
    });
    if (typeof context?.boardId !== "string" || context.boardId === "") {
      tracker?.routeTo(this.connectionScope);
      throw new Error(
        "The server did not resolve the resource's board context",
      );
    }
    return context.boardId;
  }

  private async send<T>(
    path: string,
    options: RequestOptions,
    { boardId, isResource } = {
      boardId: boardIdOfPath(path),
      isResource: false,
    },
    attempt = 1,
    maxAttempts = 1,
    commandId?: string,
  ): Promise<T> {
    const {
      method = "GET",
      body,
      query,
      form,
      consume,
      timeoutMs,
      approvalId,
      headers: extra,
    } = options;
    const url = `${this.baseUrl}${API_PREFIX}${path}${buildQuery(query)}`;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      ...extra,
    };
    if (approvalId !== undefined) headers["X-Approval-Id"] = approvalId;
    const tracker = toolRequestContext.getStore();
    const agentSessionId =
      boardId === null || options.skipAgentSession
        ? undefined
        : this.agentSessions.get(boardId);
    if (agentSessionId !== undefined) {
      headers["X-Agent-Session"] = agentSessionId;
    }
    const scope =
      options.diagnosticScope ??
      (boardId !== null && agentSessionId !== undefined
        ? this.journalScopes.get(boardId)
        : undefined) ??
      (isResource || boardId !== null ? this.connectionScope : undefined) ??
      tracker?.defaultScope ??
      this.diagnosticScope();
    if (!options.resolvingBoard) tracker?.routeTo(scope);
    headers[JOURNAL_SESSION_HEADER] = scope.proof;
    let payload: string | FormData | undefined;
    if (form) {
      payload = form;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    // A hung instance must not hang the tool call (and the agent) forever.
    // Blob transfers (upload, download) get a longer budget than JSON calls.
    const budget =
      timeoutMs ?? (form || consume ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    const requestTimeout = AbortSignal.timeout(budget);
    const isWrite = method !== "GET" && !options.readOnly;
    const idempotencyKey = headers["Idempotency-Key"];
    const trace = {
      started: Date.now(),
      attempt,
      maxAttempts,
      attemptId: randomUUID(),
      timeoutMs: budget,
      commandId,
      copying:
        typeof body === "object" &&
        body !== null &&
        "action" in body &&
        typeof body.action === "object" &&
        body.action !== null &&
        "type" in body.action &&
        body.action.type === "DUPLICATE_CARD",
      path,
      resolvingBoard: options.resolvingBoard,
      mode: options.readOnly ? "preview" : isWrite ? "write" : "read",
    } as const;
    if (tracker) {
      headers["X-Operation-Id"] = tracker.operationId;
      headers["X-Attempt-Id"] = trace.attemptId;
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: payload,
        redirect: "error",
        signal:
          options.signal === undefined
            ? requestTimeout
            : AbortSignal.any([options.signal, requestTimeout]),
      });
    } catch (error) {
      tracker?.upstreamResponse(
        undefined,
        scope,
        trace,
        requestTimeout.aborted ||
          (error instanceof Error && error.name === "TimeoutError")
          ? "tool_timeout"
          : options.signal?.aborted
            ? "tool_cancelled"
            : "network_error",
      );
      if (isWrite && isTransientNetworkError(error)) {
        throw new UnknownWriteOutcomeError(error, idempotencyKey);
      }
      throw error;
    }

    const interruption = () =>
      requestTimeout.aborted
        ? "tool_timeout"
        : options.signal?.aborted
          ? "tool_cancelled"
          : "network_error";
    if (!response.ok) {
      // Preserve the API's confirmed refusal and retry policy even when the
      // optional error payload was truncated.
      let failed = false;
      const body = await readBody(response).catch(() => {
        failed = true;
        return undefined;
      });
      const error = new ApiError(
        response.status,
        body,
        parseRetryAfter(response.headers.get("retry-after")),
        response.headers.get(CARD_INTENT_API_HEADER) === "1",
        response.headers.get(QUOTA_HEADER) === "1",
      );
      tracker?.upstreamResponse(
        response,
        scope,
        trace,
        failed
          ? interruption()
          : isRateLimited(error)
            ? "rate_limited"
            : undefined,
      );
      if (
        isWrite &&
        (isAmbiguousGatewayError(error) ||
          (error.body as { code?: string } | null)?.code ===
            "idempotency_in_progress")
      ) {
        throw new UnknownWriteOutcomeError(error, idempotencyKey);
      }
      throw error;
    }
    try {
      let value: unknown;
      if (consume) value = await consume(response);
      else if (response.status !== 204) {
        const text = await response.text();
        value = text ? JSON.parse(text) : undefined;
      }
      tracker?.upstreamResponse(response, scope, trace);
      return value as T;
    } catch (error) {
      tracker?.upstreamResponse(response, scope, trace, interruption());
      if (isWrite) throw new UnknownWriteOutcomeError(error, idempotencyKey);
      throw error;
    }
  }

  // --- Command log -------------------------------------------------------

  /**
   * Apply one `BoardAction`. Stamps the board id, the command clock (`at`) and
   * an idempotency key; passes `ifMatch`/`ifMatchVersions` through when a
   * caller wants optimistic-concurrency checking.
   *
   * The request is built once, so a network failure or timeout is retried
   * with the *same* `commandId`: if the first attempt did commit, the server
   * answers the retry with the stored result instead of applying it twice.
   */
  async command(
    boardId: string,
    action: CommandAction,
    opts: CommandOptions = {},
  ): Promise<CommandResponse> {
    const request: CommandRequest = {
      commandId: opts.commandId ?? newCommandId(),
      action: { ...action, boardId, at: Date.now() } as BoardAction,
      ...(opts.ifMatch !== undefined ? { ifMatch: opts.ifMatch } : {}),
      ...(opts.ifMatchVersions
        ? { ifMatchVersions: opts.ifMatchVersions }
        : {}),
    };
    const response = await this.sendCommand<CommandResponse>(
      apiPath`/boards/${boardId}/commands`,
      request,
      opts.approvalId,
      opts.idempotencyKey,
    );
    // A committed change always bumps the board version, so an empty map
    // means the reducer found nothing to do.
    if (!opts.allowNoChange && Object.keys(response.versions).length === 0) {
      throw new NoChangeError(action.type);
    }
    return response;
  }

  /**
   * Apply several commands to one board in a single request (TASK-160). The
   * server runs them in one transaction under the board's write lock, so a
   * create plus its field commands cost one round-trip and one lock instead
   * of one per command. All-or-nothing: a failure on any command rolls the
   * whole batch back, so a retry after a failure cannot leave a half-made
   * entity behind.
   *
   * Returns the batch run id and one {@link CommandResponse} per command, in order. A command
   * whose `commandId` was already applied returns its stored result. No
   * {@link NoChangeError} is raised: a batched field that is already set is
   * not a failure.
   */
  async commandBatch(
    boardId: string,
    items: BatchCommandItem[],
  ): Promise<CommandBatchResponse> {
    const request: CommandBatchRequest = {
      commands: items.map((item) => ({
        commandId: item.commandId ?? newCommandId(),
        action: { ...item.action, boardId, at: Date.now() } as BoardAction,
        ...(item.ifMatch !== undefined ? { ifMatch: item.ifMatch } : {}),
        ...(item.ifMatchVersions
          ? { ifMatchVersions: item.ifMatchVersions }
          : {}),
      })),
    };
    const approvalId = items.find(
      (item) => item.approvalId !== undefined,
    )?.approvalId;
    return this.sendCommand<CommandBatchResponse>(
      apiPath`/boards/${boardId}/commands/batch`,
      request,
      approvalId,
    );
  }

  // --- Targeted card intents (TASK-200.7) -------------------------------

  /**
   * One card's small context: the card, its column/index, column names, done
   * columns, workflow and current versions. Never a board aggregate, so a
   * move can run its Definition-of-Done check and an update can compare the
   * description without downloading every card.
   */
  getCardContext(boardId: string, cardId: string): Promise<CardContextDto> {
    return this.request(apiPath`/boards/${boardId}/cards/${cardId}/context`);
  }

  /** Claim or release a card without reading the board. */
  async claimCard(
    boardId: string,
    cardId: string,
    body: ClaimCardIntentRequest = {},
    approvalId?: string,
  ): Promise<CardClaimIntentResponse> {
    const response = await this.sendCommand<CardClaimIntentResponse>(
      apiPath`/boards/${boardId}/cards/${cardId}/claim`,
      body,
      approvalId,
    );
    assertIntentChanged(response, "CLAIM_CARD");
    return response;
  }

  /** Move a card; the server resolves the source column and both indexes. */
  async moveCard(
    boardId: string,
    cardId: string,
    body: MoveCardIntentRequest = {},
    approvalId?: string,
  ): Promise<CardMoveIntentResponse> {
    const response = await this.sendCommand<CardMoveIntentResponse>(
      apiPath`/boards/${boardId}/cards/${cardId}/move`,
      body,
      approvalId,
    );
    assertIntentChanged(response, "MOVE_CARD");
    return response;
  }

  /** Patch the card's title/description with `UPDATE_CARD` semantics. */
  async patchCard(
    boardId: string,
    cardId: string,
    body: PatchCardIntentRequest,
    approvalId?: string,
  ): Promise<CardIntentResponse> {
    const response = await this.sendCommand<CardIntentResponse>(
      apiPath`/boards/${boardId}/cards/${cardId}`,
      body,
      approvalId,
      undefined,
      "PATCH",
    );
    assertIntentChanged(response, "UPDATE_CARD");
    return response;
  }

  /**
   * POST/PATCH a command body with the shared retry policy. The body is built
   * once by the caller, so a network failure or timeout is retried with the
   * *same* `commandId`s — if the first attempt did commit, the server answers
   * the retry with the stored results instead of applying it twice.
   */
  private async sendCommand<T>(
    path: string,
    body: unknown,
    approvalId?: string,
    idempotencyKey?: string,
    method: "POST" | "PATCH" = "POST",
  ): Promise<T> {
    const headers = idempotencyHeaders(idempotencyKey);
    const id =
      typeof body === "object" && body !== null && "commandId" in body
        ? body.commandId
        : undefined;
    // Keep the API's opaque command reference, never a caller's free-form seed.
    const commandId =
      typeof id === "string" && id.length > 0 && id.length <= 128
        ? /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
          ? id
          : "cmd:" + createHash("sha256").update(id).digest("hex").slice(0, 40)
        : undefined;
    let networkAttempt = 0;
    let rateLimitAttempt = 0;
    let unknownOutcome: UnknownWriteOutcomeError | undefined;
    for (;;) {
      try {
        return await this.send<T>(
          path,
          {
            method,
            body,
            ...(approvalId !== undefined ? { approvalId } : {}),
            ...(headers !== undefined ? { headers } : {}),
          },
          undefined,
          1 + networkAttempt + rateLimitAttempt,
          COMMAND_RETRIES + RATE_LIMIT_MAX_ATTEMPTS,
          commandId,
        );
      } catch (error) {
        if (error instanceof UnknownWriteOutcomeError) unknownOutcome = error;
        // TASK-200.3: a 429 / queued 503 rejected the command before it was
        // applied, so the same body (and its `commandId`) can be resent.
        if (
          isRateLimited(error) &&
          rateLimitAttempt < RATE_LIMIT_MAX_ATTEMPTS - 1
        ) {
          rateLimitAttempt += 1;
          await pause(rateLimitDelayMs(error, rateLimitAttempt));
          continue;
        }
        const cause =
          error instanceof UnknownWriteOutcomeError ? error.cause : error;
        if (
          !isTransientNetworkError(cause) ||
          networkAttempt >= COMMAND_RETRIES
        ) {
          throw unknownOutcome ?? error;
        }
        networkAttempt += 1;
        // Back off a little: a busy board needs a moment to drain.
        await pause(COMMAND_RETRY_DELAY_MS * networkAttempt);
      }
    }
  }

  /**
   * Read a board, build a command from that read and send it with
   * `ifMatch` = the read's seq, so the write applies only to the state it was
   * computed from. A concurrent writer answers `409 version`; the board is
   * then re-read and the command rebuilt, up to `attempts` times.
   *
   * `build` returns `null` when the read shows the command cannot apply (an
   * unknown card or column), or a plan without an `action` to stop with a
   * result and send nothing (a failed compare-and-set).
   *
   * `expectedVersion` (TASK-157, D9) pins the write to a board version the
   * caller saw: when set, the command carries it as `ifMatch` and is sent
   * exactly once — a mismatch is a version conflict the caller must resolve
   * by re-reading, not a retry.
   *
   * `prefetched` (TASK-154) lets a caller that already read the board hand
   * that snapshot in: the first attempt then reuses it instead of issuing
   * another `GET`. A version conflict still re-reads, so correctness is
   * unchanged — only the common (no-conflict) path loses one round-trip.
   */
  async commandOnFreshBoard<R>(
    boardId: string,
    build: (board: Board) =>
      | {
          action?: CommandAction;
          result: R;
          approvalId?: string;
          commandId?: string;
        }
      | null
      | Promise<{
          action?: CommandAction;
          result: R;
          approvalId?: string;
          commandId?: string;
        } | null>,
    attempts = 3,
    expectedVersion?: number,
    prefetched?: { board: Board; seq: number },
  ): Promise<{ result: R; response?: CommandResponse } | null> {
    const maxAttempts = expectedVersion !== undefined ? 1 : attempts;
    for (let attempt = 1; ; attempt += 1) {
      const { board, seq } =
        attempt === 1 && prefetched
          ? prefetched
          : await this.getBoardWithSeq(boardId);
      const plan = await build(board);
      if (plan === null) return null;
      if (plan.action === undefined) return { result: plan.result };
      try {
        const response = await this.command(boardId, plan.action, {
          ifMatch: expectedVersion ?? seq,
          ...(plan.commandId !== undefined
            ? { commandId: plan.commandId }
            : {}),
          ...(plan.approvalId !== undefined
            ? { approvalId: plan.approvalId }
            : {}),
        });
        return { result: plan.result, response };
      } catch (error) {
        const stale =
          error instanceof ApiError &&
          error.status === 409 &&
          (error.body as { conflict?: string } | undefined)?.conflict ===
            "version";
        if (!stale || attempt >= maxAttempts) throw error;
      }
    }
  }

  // --- Boards ------------------------------------------------------------

  listBoards(options?: ReadRequestOptions): Promise<BoardSummary[]> {
    return this.request("/boards", options);
  }

  listDeletedBoardItems(boardId: string): Promise<DeletedBoardItemsDto> {
    return this.request(apiPath`/boards/${boardId}/deleted`);
  }

  createBoard(
    title: string,
    idempotencyKey: string = newIdempotencyKey(),
    example: {
      template?: BoardTemplateSelection;
      templateLocale?: BoardStarterLocale;
      templateDate?: string;
      templateUtcOffsetMinutes?: number;
    } = {},
  ): Promise<BoardAggregate> {
    const headers = idempotencyHeaders(idempotencyKey);
    return this.request("/boards", {
      method: "POST",
      body: { title, ...example },
      ...(headers !== undefined ? { headers } : {}),
    });
  }

  importBoards(
    envelope: BoardEnvelope,
    idempotencyKey: string = newIdempotencyKey(),
  ): Promise<BoardAggregate[]> {
    const headers = idempotencyHeaders(idempotencyKey);
    return this.request("/boards/import", {
      method: "POST",
      body: envelope,
      ...(headers !== undefined ? { headers } : {}),
    });
  }

  getBoard(id: string, options?: ReadRequestOptions): Promise<BoardAggregate> {
    return this.request(apiPath`/boards/${id}`, options);
  }

  /** The snapshot, its command sequence and its opaque read validator. */
  async getBoardWithSeq(
    id: string,
  ): Promise<{ board: BoardAggregate; seq: number; etag: string | null }> {
    const { board, headers } = await this.request<{
      board: BoardAggregate;
      headers: Headers;
    }>(apiPath`/boards/${id}`, {
      consume: async (response) => ({
        board: await response.json(),
        headers: response.headers,
      }),
    });
    const seqHeader = headers.get("x-board-seq");
    const seq =
      seqHeader !== null && /^\d+$/.test(seqHeader) ? Number(seqHeader) : NaN;
    if (!Number.isSafeInteger(seq)) {
      throw new Error(
        "The instance did not report the board's version (X-Board-Seq). " +
          "Upgrade the Janosik server.",
      );
    }
    return { board, seq, etag: headers.get("etag") };
  }

  /**
   * TASK-200.9 board read model: metadata, complete per-column id order and
   * a bounded first page per column. A `404`/`405` means the server predates
   * the read model; callers fall back to the full aggregate.
   */
  getBoardSummary(
    boardId: string,
    limit?: number,
  ): Promise<BoardReadSummaryDto> {
    return this.request(apiPath`/boards/${boardId}/summary`, {
      ...(limit !== undefined ? { query: { limit } } : {}),
      headers: { "X-Janosik-Read-Model": "v1" },
    });
  }

  async getBoardSummaryOrLegacy(
    boardId: string,
  ): Promise<BoardReadSummaryDto | undefined> {
    try {
      return await this.getBoardSummary(boardId, 1);
    } catch (error) {
      if (isMissingReadRoute(error)) return undefined;
      throw error;
    }
  }

  getBoardEpicDetail(
    boardId: string,
    epicId: string,
  ): Promise<BoardEpicDetailDto> {
    return this.request(apiPath`/boards/${boardId}/epics/${epicId}`, {
      headers: { "X-Janosik-Read-Model": "v1" },
    });
  }

  searchWorkspaceReferences(query: string): Promise<WorkspaceSearchResult> {
    return this.request("/boards/search", {
      query: { q: query, references: 1 },
    });
  }

  getBoardCardDetail(
    boardId: string,
    cardId: string,
  ): Promise<BoardCardDetailDto> {
    return this.request(apiPath`/boards/${boardId}/cards/${cardId}`, {
      headers: { "X-Janosik-Read-Model": "v1" },
    });
  }

  async getBoardCardView(
    boardId: string,
    cardId: string,
  ): Promise<
    | { summary: BoardReadSummaryDto; detail: BoardCardDetailDto | null }
    | undefined
  > {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const summary = await this.getBoardSummaryOrLegacy(boardId);
      if (!summary) return undefined;
      let detail: BoardCardDetailDto;
      try {
        detail = await this.getBoardCardDetail(boardId, cardId);
      } catch (error) {
        if (isMissingReadRoute(error)) return undefined;
        if (error instanceof ApiError && error.status === 404)
          return { summary, detail: null };
        throw error;
      }
      if (
        summary.seq === detail.seq &&
        summary.aggregateRevision === detail.aggregateRevision
      ) {
        return { summary, detail };
      }
    }
    throw new ApiError(409, {
      code: "board_changed",
      retryable: true,
      message:
        "The board changed while reading this card and its metadata. Retry the targeted read.",
    });
  }

  /** TASK-200.9: one bounded, keyset-paginated column or archive page. */
  listBoardCards(
    boardId: string,
    options: {
      columnId?: string;
      archived?: boolean;
      cursor?: string;
      limit?: number;
    },
  ): Promise<BoardCardPageDto> {
    return this.request(apiPath`/boards/${boardId}/cards`, {
      query: {
        columnId: options.columnId,
        ...(options.archived === true ? { archived: 1 } : {}),
        cursor: options.cursor,
        limit: options.limit,
      },
      headers: { "X-Janosik-Read-Model": "v1" },
    });
  }

  /** TASK-200.9: bounded full-card batch (at most 50 ids per call). */
  getBoardCardDetails(
    boardId: string,
    ids: readonly string[],
  ): Promise<BoardCardDetailsDto> {
    return this.request(apiPath`/boards/${boardId}/cards`, {
      query: { ids: ids.join(","), detail: "full" },
      headers: { "X-Janosik-Read-Model": "v1" },
    });
  }

  /**
   * TASK-200.2 ready/work summary for one board. `waitMs > 0` holds the HTTP
   * request on the server until a relevant command or the timeout; a timeout
   * answers `204` and resolves to `undefined`. The request budget is the hold
   * plus a grace period, and the generic network retry is off so one tool
   * deadline never turns into two back-to-back holds.
   */
  getBoardReady(
    boardId: string,
    options: ReadyWorkQuery = {},
  ): Promise<BoardReadyDto | undefined> {
    const limit = Math.min(
      Math.max(1, Math.trunc(options.limit ?? READY_WORK_LIMIT_DEFAULT)),
      READY_WORK_LIMIT_MAX,
    );
    const wait = Math.min(
      Math.max(0, Math.trunc(options.waitMs ?? 0)),
      READY_WORK_WAIT_MAX_MS,
    );
    const timeoutMs =
      options.timeoutMs ?? (wait > 0 ? wait + READY_POLL_GRACE_MS : undefined);
    // A caller with its own deadline (a held poll, or an explicit HTTP budget
    // such as timeoutMs:0) owns every retry pause. A deadline-less list
    // snapshot keeps the normal GET network/429/503 retries.
    const callerDeadline = wait > 0 || options.timeoutMs !== undefined;
    return this.request<BoardReadyDto | undefined>(
      apiPath`/boards/${boardId}/ready`,
      {
        query: {
          limit,
          ...(wait > 0 ? { wait } : {}),
          ...(options.since !== undefined ? { since: options.since } : {}),
        },
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(callerDeadline ? { retry: false, rateLimitRetry: false } : {}),
      },
    );
  }

  /**
   * TASK-200.2 cross-board ready snapshot. One request answers for every
   * accessible board without the per-board fan-out `listBoards` + `getBoard`
   * used before. `retry`/`rateLimitRetry`/`timeoutMs` let a caller with a
   * deadline run its own bounded retry loop.
   */
  listReadyWork(
    limit: number = READY_WORK_LIMIT_DEFAULT,
    options: ReadRequestOptions = {},
  ): Promise<BoardsReadyDto> {
    const bounded = Math.min(
      Math.max(1, Math.trunc(limit)),
      READY_WORK_LIMIT_MAX,
    );
    return this.request<BoardsReadyDto>("/boards/ready", {
      ...options,
      query: { limit: bounded },
    });
  }

  searchCardFaces(
    boardId: string,
    options: BoardCardLookupQuery,
  ): Promise<{ results: BoardCardLookupHit[] }> {
    const { query, includeArchived, includeDescription, ...filters } = options;
    return this.request(apiPath`/boards/${boardId}/search/cards`, {
      query: {
        ...filters,
        q: query,
        includeArchived: includeArchived ? 1 : 0,
        includeDescription: includeDescription ? 1 : 0,
      },
    });
  }

  /**
   * Card ids on a board whose title, description, a checklist item or a
   * comment contains `query` (TASK-157, D11) — the only way to reach comment
   * text, which is not part of the board aggregate.
   */
  searchBoardCards(
    boardId: string,
    query: string,
  ): Promise<BoardCardSearchResult> {
    return this.request(apiPath`/boards/${boardId}/search`, {
      query: { q: query, includeMatches: 0 },
    });
  }

  exportBoard(id: string): Promise<BoardEnvelope> {
    return this.request(apiPath`/boards/${id}/export`);
  }

  deleteBoard(id: string, approvalId?: string): Promise<{ status: "ok" }> {
    return this.request(apiPath`/boards/${id}`, {
      method: "DELETE",
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  // --- Members -----------------------------------------------------------

  listMembers(boardId: string): Promise<BoardMemberDto[]> {
    return this.request(apiPath`/boards/${boardId}/members`);
  }

  inviteMember(
    boardId: string,
    dto: InviteMemberRequest,
    approvalId?: string,
  ): Promise<BoardMemberDto> {
    return this.request(apiPath`/boards/${boardId}/members`, {
      method: "POST",
      body: dto,
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  updateMember(
    boardId: string,
    userId: string,
    dto: UpdateMemberRequest,
    approvalId?: string,
  ): Promise<BoardMemberDto> {
    return this.request(apiPath`/boards/${boardId}/members/${userId}`, {
      method: "PATCH",
      body: dto,
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  removeMember(
    boardId: string,
    userId: string,
    approvalId?: string,
  ): Promise<{ status: "ok" }> {
    return this.request(apiPath`/boards/${boardId}/members/${userId}`, {
      method: "DELETE",
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  // --- Comments ----------------------------------------------------------

  listComments(
    cardId: string,
    cursor?: string,
    limit?: number,
    kind?: CommentKind,
  ): Promise<CommentPage> {
    return this.request(apiPath`/cards/${cardId}/comments`, {
      query: { cursor, limit, kind },
    });
  }

  listCommentRevisions(
    commentId: string,
    options: { cardId?: string; cursor?: string; limit?: number } = {},
  ): Promise<CommentRevisionPage> {
    const { cardId, cursor, limit } = options;
    return this.request(
      cardId !== undefined
        ? apiPath`/cards/${cardId}/comments/${commentId}/revisions`
        : apiPath`/comments/${commentId}/revisions`,
      { query: { cursor, limit } },
    );
  }

  addComment(
    cardId: string,
    text: string,
    kind?: CommentKind,
    idempotencyKey: string = newIdempotencyKey(),
  ): Promise<CommentDto> {
    const headers = idempotencyHeaders(idempotencyKey);
    return this.request(apiPath`/cards/${cardId}/comments`, {
      method: "POST",
      body: { text, ...(kind ? { kind } : {}) },
      ...(headers !== undefined ? { headers } : {}),
    });
  }

  deleteComment(commentId: string): Promise<{ status: "ok" }> {
    return this.request(apiPath`/comments/${commentId}`, { method: "DELETE" });
  }

  // --- Activity ----------------------------------------------------------

  boardActivity(
    boardId: string,
    cursor?: string,
    limit?: number,
  ): Promise<ActivityFeedPage> {
    return this.request(apiPath`/boards/${boardId}/activity`, {
      query: { cursor, limit },
    });
  }

  cardActivity(
    cardId: string,
    cursor?: string,
    limit?: number,
  ): Promise<ActivityFeedPage> {
    return this.request(apiPath`/cards/${cardId}/activity`, {
      query: { cursor, limit },
    });
  }

  // --- Attachments -------------------------------------------------------

  listAttachments(cardId: string): Promise<AttachmentDto[]> {
    return this.request(apiPath`/cards/${cardId}/attachments`);
  }

  async uploadAttachment(
    cardId: string,
    fileName: string,
    mimeType: string,
    data: Buffer,
    idempotencyKey: string = newIdempotencyKey(),
  ): Promise<AttachmentDto> {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(data)], { type: mimeType }),
      fileName,
    );
    const headers = idempotencyHeaders(idempotencyKey);
    return this.request(apiPath`/cards/${cardId}/attachments`, {
      method: "POST",
      form,
      ...(headers !== undefined ? { headers } : {}),
    });
  }

  async downloadAttachment(id: string): Promise<DownloadedFile> {
    return this.request<DownloadedFile>(apiPath`/attachments/${id}/content`, {
      consume: async (response) => ({
        bytes: Buffer.from(await response.arrayBuffer()),
        contentType:
          response.headers.get("content-type") ?? "application/octet-stream",
        fileName: parseFileName(response.headers.get("content-disposition")),
      }),
    });
  }

  deleteAttachment(id: string, approvalId?: string): Promise<{ status: "ok" }> {
    return this.request(apiPath`/attachments/${id}`, {
      method: "DELETE",
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  // --- Shares ------------------------------------------------------------

  listShares(boardId: string): Promise<BoardShareDto[]> {
    return this.request(apiPath`/boards/${boardId}/shares`);
  }

  createShare(
    boardId: string,
    dto: CreateShareRequest,
    approvalId?: string,
    idempotencyKey: string = newIdempotencyKey(),
  ): Promise<BoardShareDto> {
    const headers = idempotencyHeaders(idempotencyKey);
    return this.request(apiPath`/boards/${boardId}/shares`, {
      method: "POST",
      body: dto,
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(headers !== undefined ? { headers } : {}),
    });
  }

  updateShare(
    boardId: string,
    shareId: string,
    dto: UpdateShareRequest,
    approvalId?: string,
  ): Promise<BoardShareDto> {
    return this.request(apiPath`/boards/${boardId}/shares/${shareId}`, {
      method: "PATCH",
      body: dto,
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  refreshShare(
    boardId: string,
    shareId: string,
    approvalId?: string,
  ): Promise<BoardShareDto> {
    return this.request(apiPath`/boards/${boardId}/shares/${shareId}/refresh`, {
      method: "POST",
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  revokeShare(
    boardId: string,
    shareId: string,
    approvalId?: string,
  ): Promise<BoardShareDto> {
    return this.request(apiPath`/boards/${boardId}/shares/${shareId}`, {
      method: "DELETE",
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  // --- Agent sessions (TASK-166.1) --------------------------------------

  listAgentSessions(
    boardId: string,
    activeOnly: boolean,
    limit: number,
  ): Promise<AgentSessionDto[]> {
    return this.request(apiPath`/boards/${boardId}/agent-sessions`, {
      query: { ...(activeOnly ? { active: 1 } : {}), limit },
    });
  }

  getAgentSession(
    boardId: string,
    sessionId: string,
  ): Promise<AgentSessionDto> {
    return this.request(
      apiPath`/boards/${boardId}/agent-sessions/${sessionId}`,
    );
  }

  /** Start a session and attach it to later requests for this board only. */
  async startSession(
    boardId: string,
    body: CreateAgentSessionRequest = {},
    idempotencyKey: string = newIdempotencyKey(),
  ): Promise<AgentSessionDto> {
    // Keep the previous board session if this request fails; replace it only
    // after the server accepted the start.
    const headers = idempotencyHeaders(idempotencyKey);
    const session = await this.request<AgentSessionDto>(
      apiPath`/boards/${boardId}/agent-sessions`,
      {
        method: "POST",
        body,
        ...(headers !== undefined ? { headers } : {}),
      },
    );
    const scope =
      (this.agentSessions.get(boardId) === session.id &&
        this.journalScopes.get(boardId)) ||
      this.newDiagnosticScope();
    this.adoptSession(boardId, session.id, scope);
    toolRequestContext.getStore()?.setTerminalScope(scope);
    return session;
  }

  heartbeat(
    boardId: string,
    sessionId: string,
    body: AgentSessionHeartbeatRequest = {},
  ): Promise<AgentSessionDto> {
    return this.request(
      apiPath`/boards/${boardId}/agent-sessions/${sessionId}/heartbeat`,
      { method: "POST", body },
    );
  }

  /** Verify ownership with a heartbeat before adopting a known open session. */
  async reattachSession(
    boardId: string,
    sessionId: string,
  ): Promise<AgentSessionDto> {
    const previous = this.agentSessions.get(boardId);
    const session = await this.request<AgentSessionDto>(
      apiPath`/boards/${boardId}/agent-sessions/${sessionId}/heartbeat`,
      { method: "POST", body: {}, skipAgentSession: true },
    );
    if (session.id !== sessionId || session.boardId !== boardId) {
      throw new Error("The API returned a different session identity.");
    }
    if (session.paused) {
      throw new ApiError(403, {
        code: "agent_paused",
        message: "The agent session is paused.",
        retryable: false,
        pauseScope: session.pauseScope,
        sessionId,
      });
    }
    if (
      session.endedAt !== null ||
      !["active", "idle", "waiting_approval"].includes(session.status)
    ) {
      throw new ApiError(403, {
        code: "agent_session_closed",
        message: "The agent session is closed.",
        sessionId,
      });
    }
    const current = this.agentSessions.get(boardId);
    if (current !== previous && current !== sessionId) {
      throw new Error(
        "This connection attached another session while the request was in flight. Inspect the active session before retrying.",
      );
    }
    const diagnosticScope =
      (current === sessionId ? this.journalScopes.get(boardId) : undefined) ??
      this.newDiagnosticScope();
    this.adoptSession(boardId, sessionId, diagnosticScope);
    toolRequestContext.getStore()?.setTerminalScope(diagnosticScope);
    return session;
  }

  /** End a session; a successful end detaches it from that board. */
  async endSession(
    boardId: string,
    sessionId: string,
    body: EndAgentSessionRequest = {},
  ): Promise<AgentSessionDto> {
    const session = await this.request<AgentSessionDto>(
      apiPath`/boards/${boardId}/agent-sessions/${sessionId}/end`,
      { method: "POST", body },
    );
    if (this.agentSessions.get(boardId) === session.id) {
      this.agentSessions.delete(boardId);
      if (this.selectedJournalScope === this.journalScopes.get(boardId)) {
        this.selectedJournalScope = this.connectionScope;
      }
      this.journalScopes.delete(boardId);
    }
    return session;
  }

  // --- Approvals (TASK-166.5) --------------------------------------------

  requestApproval(
    boardId: string,
    body: CreateApprovalRequest,
  ): Promise<ApprovalRequestDto> {
    return this.request(apiPath`/boards/${boardId}/approvals`, {
      method: "POST",
      body,
    });
  }

  listApprovals(
    boardId: string,
    query: ApprovalListQuery = {},
  ): Promise<ApprovalRequestDto[]> {
    return this.request(apiPath`/boards/${boardId}/approvals`, {
      query: {
        status: query.status,
        kind: query.kind,
        cardId: query.cardId,
        limit: query.limit,
      },
    });
  }

  getApproval(
    boardId: string,
    approvalId: string,
    options?: ReadRequestOptions,
  ): Promise<ApprovalRequestDto> {
    return this.request(
      apiPath`/boards/${boardId}/approvals/${approvalId}`,
      options,
    );
  }

  cancelApproval(
    boardId: string,
    approvalId: string,
  ): Promise<ApprovalRequestDto> {
    return this.request(
      apiPath`/boards/${boardId}/approvals/${approvalId}/cancel`,
      { method: "POST" },
    );
  }

  /**
   * Session-only on the server. Kept on the client for completeness (a
   * future browser-backed transport), but the MCP tool is not registered:
   * an agent must never approve its own request.
   */
  decideApproval(
    boardId: string,
    approvalId: string,
    body: ApprovalDecisionRequest,
  ): Promise<ApprovalRequestDto> {
    return this.request(
      apiPath`/boards/${boardId}/approvals/${approvalId}/decision`,
      { method: "POST", body },
    );
  }

  // --- Runs (TASK-166.7) -------------------------------------------------

  listRuns(boardId: string, query: RunListQuery = {}): Promise<AgentRunDto[]> {
    return this.request(apiPath`/boards/${boardId}/runs`, {
      query: {
        status: query.status,
        kind: query.kind,
        apiTokenId: query.apiTokenId,
        agentSessionId: query.agentSessionId,
        clientRunId: query.clientRunId,
        limit: query.limit,
        cursor: query.cursor,
      },
    });
  }

  getRun(boardId: string, runId: string): Promise<RunDetailDto> {
    return this.request(apiPath`/boards/${boardId}/runs/${runId}`);
  }

  /**
   * Dry-run only: applying a rollback is human-only on the server (D17), so
   * the MCP client deliberately exposes no revert method.
   */
  previewRunRevert(boardId: string, runId: string): Promise<RevertPreviewDto> {
    return this.request(
      apiPath`/boards/${boardId}/runs/${runId}/revert/preview`,
      { method: "POST", readOnly: true, body: {} },
    );
  }

  // --- Plans (TASK-166.8) ------------------------------------------------

  /**
   * Dry-run a plan: the server validates the commands, replays the reducer
   * and returns the canonical `planHash`, diff, warnings and conflicts.
   * Writes nothing.
   */
  planChanges(boardId: string, body: PlanRequest): Promise<PlanPreviewDto> {
    return this.request(apiPath`/boards/${boardId}/plans`, {
      method: "POST",
      readOnly: true,
      body,
    });
  }

  /**
   * Apply the exact commands from a preview. The body is passed through
   * unchanged (no `at`/`boardId` stamping) so the server recomputes the same
   * `planHash`; a retry after a timeout reuses the same `commandId`s.
   */
  applyPlan(
    boardId: string,
    body: PlanApplyRequest,
    approvalId?: string,
  ): Promise<PlanApplyResponse> {
    return this.sendCommand<PlanApplyResponse>(
      apiPath`/boards/${boardId}/plans/apply`,
      body,
      approvalId,
    );
  }

  // --- Account -----------------------------------------------------------

  whoami(): Promise<AuthMeResponseDto> {
    return this.request("/auth/me");
  }
}

function isAmbiguousGatewayError(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === 502 || error.status === 504)
  );
}

/**
 * Extract the board id from an API path (`/boards/:id/...`) so an agent
 * session is attached only to the board it belongs to. Returns null for
 * non-board routes (`/auth/me`, `/users/...`).
 */
function boardIdOfPath(path: string): string | null {
  const match = /^\/boards\/([^/]+)(?:\/|$)/.exec(path);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * TASK-200.7: a targeted intent that applied no change (same position, same
 * description, a lapsed claim already clear) is an error, exactly like the
 * command-log path. A stored replay carries its original `versions`.
 */
function assertIntentChanged(
  response: { versions: Record<string, number> },
  actionType: string,
): void {
  if (Object.keys(response.versions).length === 0) {
    throw new NoChangeError(actionType);
  }
}

/** Extra headers for a REST idempotent write, or `undefined` when absent. */
function idempotencyHeaders(
  key: string | undefined,
): Record<string, string> | undefined {
  return key !== undefined && key !== ""
    ? { "Idempotency-Key": key }
    : undefined;
}

/** Sleep helper shared by the retry policies. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** Read an optional error body without accumulating arbitrary upstream data. */
async function readBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Pull the filename out of a `Content-Disposition` header, if present. */
function parseFileName(header: string | null): string | null {
  if (!header) return null;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return utf8[1];
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] ?? null;
}

/** Board role values, re-exported for tool schemas. */
export type { BoardRole };

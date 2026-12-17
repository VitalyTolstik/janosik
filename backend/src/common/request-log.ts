import type { AdminSessionRequest } from "@/admin/admin-session";
import { commandRef } from "./journal-entities";
import { Injectable, Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import type { AgentSessionContext, AuthPrincipal } from "@/auth/auth-principal";
import { isJournalTransfer, journalOperation } from "./journal-operation";
import {
  isJournalRoute,
  type JournalContext,
  type QuotaAuditFact,
} from "@janosik/shared";
import { journalObjectId } from "./card-lookup-miss";
import { JournalService } from "./journal.service";
import { env } from "@/config/env";
import type {
  BackpressureKind,
  OperationKind,
  QuotaPolicyStatus,
  RequestActorType,
} from "./traffic.service";
import { readBackpressure, TrafficService } from "./traffic.service";
import { REQUEST_ID_HEADER } from "./request-context";
import type { RateLimitedRequest, RateLimitScope } from "./rate-limit";

/** A request/operation log entry — only identity fields, never content. */
export interface RequestLogEntry {
  event: "request";
  requestId: string;
  method: string;
  /** Sanitized path: no query string, no public-share token. */
  path: string;
  /** Zero means no response headers were sent. Omit it from published records. */
  status: number;
  durationMs: number;
  actorType: RequestActorType;
  actorId?: string;
  boardId?: string;
  apiTokenId?: string;
  agentSessionId?: string;
  runId?: string;
  approvalId?: string;
  operation?: OperationKind;
  commandId?: string;
  action?: string;
  code?: string;
  context?: JournalContext;
  journalEvent?: string;
  journalOwner?: string;
  steps?: import("@janosik/shared").JournalStep[];
  quotaAudits?: readonly QuotaAuditFact[];
  quotaStatus?: QuotaPolicyStatus;
  upstreamRequestId?: string;
  release?: string;
  journalLevel?: "info" | "warn" | "error";
  /** A held ready/work poll; its duration is not user-facing latency. */
  longPoll?: boolean;
  rateLimit?: {
    scope: RateLimitScope;
    limit: number;
    remaining: number;
    resetAt: number;
  };
  /** TASK-200.3: the request was refused with the `rate_limited` envelope. */
  rateLimited?: boolean;
  /** TASK-200.6: a `board_read_*` 503 (deliberate read backpressure). */
  backpressure?: BackpressureKind;
}

/** Request shape the log reads; attribution is filled by the guards. */
export interface LoggedRequest
  extends Request, RateLimitedRequest, AdminSessionRequest {
  auth?: AuthPrincipal;
  agentSession?: AgentSessionContext;
  boardMembership?: { boardId?: string };
  share?: { id: string; boardId: string };
  user?: { id?: string };
}

type ResponseDiagnostics = {
  context?: JournalContext;
  commandId?: string;
  action?: string;
  code?: string;
  journalLevel?: RequestLogEntry["journalLevel"];
  quotaAudits?: readonly QuotaAuditFact[];
  quotaStatus?: QuotaPolicyStatus;
};

const responseDiagnostics = new WeakMap<object, ResponseDiagnostics>();

export function markRequestLog(
  response: object | undefined,
  fields: ResponseDiagnostics,
  fallback = false,
): void {
  if (!response) return;
  const previous = responseDiagnostics.get(response);
  const [base, next] = fallback ? [fields, previous] : [previous, fields];
  responseDiagnostics.set(response, {
    ...base,
    ...next,
    ...(base?.context || next?.context
      ? { context: { ...base?.context, ...next?.context } }
      : {}),
  });
}

/** Only persist a typed card reference and its own precondition, never the action. */
export function commandContext(
  target: unknown,
  versions?: Record<string, number>,
): JournalContext {
  const cardId =
    typeof target === "string" ? journalObjectId(target) : undefined;
  if (!cardId) return {};
  const expectedVersion = versions?.["card:" + cardId];
  return {
    cardId,
    ...(typeof expectedVersion === "number" &&
    Number.isSafeInteger(expectedVersion) &&
    expectedVersion >= 0
      ? { expectedVersion }
      : {}),
  };
}

/** Match versions only within the same namespace. The outer revision is the board sequence. */
export function failureVersions(
  response: object,
  boardVersion?: number | null,
  versions?: Record<string, number>,
): JournalContext {
  const target = responseDiagnostics.get(response)?.context;
  const key = target?.cardId ? "card:" + target.cardId : undefined;
  const currentVersion =
    key && versions && Object.hasOwn(versions, key) ? versions[key] : undefined;
  return {
    ...(boardVersion != null ? { boardVersion } : {}),
    ...(currentVersion !== undefined && target?.expectedVersion !== undefined
      ? { currentVersion }
      : {}),
  };
}

export function commandResult(
  response: object | undefined,
  target: unknown,
  result: { seq: number; versions: Record<string, number> },
) {
  if (!response) return;
  const id = typeof target === "string" ? target : undefined;
  const currentVersion = id ? result.versions?.["card:" + id] : undefined;
  markRequestLog(response, {
    context: {
      boardVersion: result.seq,
      ...(Number.isSafeInteger(currentVersion) ? { currentVersion } : {}),
    },
  });
}

function cardReadOperation(template: unknown): JournalContext["operation"] {
  switch (template) {
    case "/api/v1/boards/:id/cards/:cardId":
      return "byId";
    case "/api/v1/boards/:id/cards/by-key/:issueKey":
      return "byKey";
    case "/api/v1/boards/:id/cards":
      return "cardsList";
    default:
      return undefined;
  }
}
const MAX_RECENT = 200;
const SHARE_TOKEN_PATH = /(\/share\/)[^/?#]+/;
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Public share tokens are credentials: keep them out of every log line. */
export function sanitizeRequestPath(raw: string): string {
  const path = (raw.split("?")[0] ?? "").split("#")[0] ?? "";
  return path.replace(SHARE_TOKEN_PATH, "$1[redacted]");
}

/**
 * Only a held ready poll that actually produced a success (`200` after a
 * wake or `204` on timeout) is excluded from API latency. Immediate
 * snapshots, validation failures and capacity/rate-limit `503`s stay in the
 * latency distribution. The controller marks a real hold with
 * `X-Ready-Held: 1`.
 */
export function isHeldReadyPoll(status: number, heldHeader: unknown): boolean {
  return (
    (status === 200 || status === 204) &&
    (heldHeader === "1" || (Array.isArray(heldHeader) && heldHeader[0] === "1"))
  );
}

/** Path/method/status → operation counter; bodies are never inspected. */
export function operationOf(
  method: string,
  path: string,
  status: number,
): OperationKind | undefined {
  if (status < 200 || status >= 400) return undefined;
  const upper = method.toUpperCase();
  if (upper !== "POST") return undefined;
  if (/\/approvals\/[^/]+\/decision\/?$/.test(path)) {
    return "approval_decided";
  }
  if (/\/approvals\/?$/.test(path)) return "approval_created";
  if (
    /\/(?:agents|agent-sessions\/[^/]+)\/(?:resume|resume-all)\/?$/.test(path)
  ) {
    return "agent_resumed";
  }
  if (
    /\/(?:agents|agent-sessions\/[^/]+)\/(?:pause|pause-all)\/?$/.test(path)
  ) {
    return "agent_paused";
  }
  if (/\/runs\/[^/]+\/revert\/?$/.test(path)) return "run_reverted";
  if (/\/commands\/batch\/?$/.test(path) || /\/plans\/apply\/?$/.test(path)) {
    return "run_applied";
  }
  return undefined;
}

/** Only successful authentication can establish an administrator. */
export function requestActor(request: LoggedRequest) {
  const administrator =
    request.adminSession?.adminId ?? request.auth?.impersonatedBy;
  const userId = administrator ?? request.user?.id;
  const actorType: RequestActorType = administrator
    ? "admin"
    : request.auth?.via === "pat"
      ? "agent"
      : userId !== undefined
        ? "human"
        : "anonymous";

  return { actorId: userId, actorType };
}

/**
 * Build the one structured entry for a finished request.
 *
 * Only the fields below are copied; the builder never reads headers other
 * than our own correlation id, never reads the body and never records a
 * comment, card title or file name. `apiTokenId`/`agentSessionId`/`runId` are
 * opaque server ids, not credentials.
 */
export function buildRequestLogEntry(
  request: LoggedRequest,
  response: Response,
  startedAt: number,
  at: number = Date.now(),
  disconnected = false,
): RequestLogEntry {
  const path = sanitizeRequestPath(request.originalUrl ?? request.url ?? "");
  const auth = request.auth;
  const { actorId: userId, actorType } = requestActor(request);
  const sessionId = request.agentSession?.id ?? auth?.agentSessionId;
  const boardId = request.boardMembership?.boardId ?? request.share?.boardId;
  // Node defaults statusCode to 200 even if the client leaves before writeHead.
  const status =
    disconnected && !response.headersSent ? 0 : response.statusCode;
  const longPoll = isHeldReadyPoll(status, response.getHeader("X-Ready-Held"));
  const runId =
    journalObjectId(headerValue(response.getHeader("X-Run-Id"))) ??
    (boardId && status >= 200 && status < 400
      ? journalObjectId(stringParam(request.params?.runId))
      : undefined);

  const entry: RequestLogEntry = {
    event: "request",
    requestId: headerValue(response.getHeader(REQUEST_ID_HEADER)) ?? "",
    method: (request.method ?? "GET").toUpperCase(),
    path,
    status,
    durationMs: Math.max(0, at - startedAt),
    actorType,
    ...responseDiagnostics.get(response),
  };
  const cardOperation =
    entry.method === "GET" ? cardReadOperation(request.route?.path) : undefined;
  const template = request.route?.path;
  const route =
    typeof template === "string" && template.startsWith("/api/v1/")
      ? template.slice(8)
      : undefined;
  const retry = String(response.getHeader("Retry-After") ?? "");
  entry.context = {
    ...entry.context,
    operation: cardOperation,
    actor: actorType,
    method: /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(entry.method)
      ? entry.method
      : "OTHER",
    ...(isJournalRoute(entry.method, route) ? { route } : {}),
    mode:
      entry.context?.mode ??
      (WRITE_METHODS.has(entry.method) ? "write" : "read"),
    response:
      entry.code === "transfer_failed"
        ? "failed"
        : disconnected
          ? "disconnected"
          : "complete",
    boardId: journalObjectId(boardId),
    retryAfter: /^[0-9]{1,8}$/.test(retry) ? Number(retry) : undefined,
  };
  // Only registered templates or confirmed board IDs may appear in process
  // logs. Static paths and untrusted route parameters can contain credentials.
  if (entry.action === "frontend.gateway") {
    entry.path = "/_janosik/gateway";
    // The fallback page is selected before its asynchronous file read.
    if (!status) entry.code = "client_disconnected";
  } else if (!path.startsWith("/api/")) entry.path = "/_janosik/static";
  else if (path.startsWith("/api/v1/share/"))
    entry.path = "/api/v1/share/[redacted]";
  else if (
    boardId &&
    (path === "/api/v1/boards/" + boardId ||
      path === "/api/v1/boards/" + boardId + "/commands")
  )
    entry.path = path;
  else if (
    entry.context.route &&
    isJournalRoute(entry.method, entry.context.route)
  )
    entry.path = "/api/v1/" + entry.context.route;
  else if (
    !path.startsWith("/api/v1/") ||
    !isJournalRoute(entry.method, path.slice(8))
  )
    entry.path = "/api/[unmatched]";
  if (entry.commandId) entry.commandId = commandRef(entry.commandId);
  entry.journalEvent = journalOperation(request.route?.path, entry.method);
  if (isJournalTransfer(entry.journalEvent) && !entry.code) {
    if (disconnected) {
      entry.code = "client_disconnected";
      entry.journalLevel = "info";
    } else if (entry.status < 400) {
      entry.code = "transfer_completed";
    }
  } else if (disconnected && !entry.code) {
    entry.code = "client_disconnected";
    entry.journalLevel = "info";
  }
  if (userId !== undefined) entry.actorId = userId;
  if (boardId !== undefined) entry.boardId = boardId;
  if (auth?.journalOwner !== undefined) entry.journalOwner = auth.journalOwner;
  if (auth?.apiTokenId !== undefined) entry.apiTokenId = auth.apiTokenId;
  if (sessionId !== undefined) entry.agentSessionId = sessionId;
  if (runId !== undefined) entry.runId = runId;
  if (boardId && status >= 200 && status < 400) {
    entry.approvalId = journalObjectId(stringParam(request.params?.approvalId));
  }
  if (longPoll) entry.longPoll = true;
  const operation = operationOf(entry.method, path, entry.status);
  if (operation !== undefined && entry.context.mode !== "preview")
    entry.operation = operation;
  if (request.rateLimit !== undefined) {
    entry.rateLimit = {
      scope: request.rateLimit.scope,
      limit: request.rateLimit.limit,
      remaining: request.rateLimit.remaining,
      resetAt: request.rateLimit.resetAt,
    };
  }
  if (request.rateLimited === true) entry.rateLimited = true;
  // The global throttler throws before the agent interceptor can set this flag.
  // Plan quota refusals have a dedicated counter.
  if (status === 429 && entry.quotaStatus !== 429) entry.rateLimited = true;
  const backpressure = readBackpressure(response);
  if (backpressure !== undefined) entry.backpressure = backpressure;
  return entry;
}

/** JSON line for the process log; `undefined` fields disappear. */
export function toRequestLogLine(entry: RequestLogEntry): string {
  return JSON.stringify({
    ...entry,
    status: entry.status || undefined,
    quotaAudits: undefined,
  });
}

/**
 * TASK-166.10: bounded in-memory ring of recent structured request entries.
 *
 * The ring exists so ops/tests can inspect exactly what was logged without
 * scraping stdout, and so the metrics service and the log share one object
 * shape. Writing to stdout is skipped under `NODE_ENV=test` to keep the e2e
 * output readable; the ring still records every entry.
 */
@Injectable()
export class RequestLogService {
  private readonly logger = new Logger("HttpRequest");
  private readonly recent: RequestLogEntry[] = [];

  constructor(
    private readonly traffic: TrafficService,
    private readonly journal?: JournalService,
  ) {}

  record(entry: RequestLogEntry, durable = false): void {
    this.recent.push(entry);
    if (this.recent.length > MAX_RECENT) this.recent.shift();
    if (entry.action !== "frontend.gateway" && entry.path.startsWith("/api/")) {
      this.traffic.recordCompleted({
        at: Date.now(),
        status: entry.status,
        durationMs: entry.durationMs,
        actorType: entry.actorType,
        write: WRITE_METHODS.has(entry.method),
        ...(entry.longPoll === true ? { longPoll: true } : {}),
        ...(entry.rateLimit !== undefined
          ? {
              rateLimit: {
                scope: entry.rateLimit.scope,
                limit: entry.rateLimit.limit,
                remaining: entry.rateLimit.remaining,
                resetAt: entry.rateLimit.resetAt,
              },
            }
          : {}),
        ...(entry.rateLimited === true ? { rateLimited: true } : {}),
        ...(entry.backpressure !== undefined
          ? { backpressure: entry.backpressure }
          : {}),
        ...(entry.operation !== undefined
          ? { operation: entry.operation }
          : {}),
        quotaAudits: entry.quotaAudits,
        quotaStatus: entry.quotaStatus,
      });
    }
    const event =
      entry.action ??
      entry.operation ??
      entry.journalEvent ??
      journalOperation(undefined, entry.method);
    const level =
      entry.journalLevel ??
      (entry.backpressure || entry.rateLimited
        ? "warn"
        : entry.status >= 500
          ? "error"
          : entry.status >= 400
            ? "warn"
            : "info");
    if (env.NODE_ENV === "production") {
      this.logger.log({
        event,
        level,
        requestId: entry.requestId,
        status: entry.status || undefined,
        durationMs: entry.durationMs,
        code: entry.code,
      });
    } else if (env.NODE_ENV !== "test") {
      this.logger.log(toRequestLogLine(entry));
    }
    if (!durable)
      this.journal?.push({
        context: entry.context,
        level,
        event,
        requestId: entry.requestId,
        commandId: entry.commandId,
        runId: entry.runId,
        code: entry.code,
        owner: entry.journalOwner,
        status: entry.status || undefined,
        durationMs: entry.durationMs,
      });
  }

  /** Newest-last copy for tests and a future ops reader. */
  recentEntries(): RequestLogEntry[] {
    return this.recent.map((entry) => ({ ...entry }));
  }

  /** Test hook: forget the ring (metrics keep their own rolling windows). */
  clear(): void {
    this.recent.length = 0;
  }
}

function headerValue(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function stringParam(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

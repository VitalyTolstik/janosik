import { readQuotaDetails, type QuotaDetailsV1 } from "@janosik/shared";

/**
 * Errors from the Janosik API and their translation into messages an agent
 * can act on: every failure names the cause and the next step (the MCP
 * best-practice rule that error text must guide, not just report).
 */

/** A non-2xx response from the API, carrying the parsed body when present. */
export class ApiError extends Error {
  /**
   * TASK-200.3: the server's `Retry-After` in seconds, parsed from the header
   * (delta-seconds or HTTP-date) or the envelope's `retryAfter`. `undefined`
   * means the response did not ask for a specific pause.
   */
  readonly retryAfterSeconds: number | undefined;
  readonly quotaRefusal: boolean;
  readonly quota?: QuotaDetailsV1;

  constructor(
    readonly status: number,
    readonly body: unknown,
    retryAfterSeconds?: number,
    /**
     * TASK-200.7: the response carried `X-Janosik-Intent-API: 1`. On a `404`
     * this distinguishes a genuine missing card from a server older than the
     * card-context route (which must fall back to the command API).
     */
    readonly intentApi = false,
    quotaHeader = false,
  ) {
    super(`HTTP ${status}`);
    this.name = "ApiError";
    this.retryAfterSeconds =
      retryAfterSeconds ?? retryAfterFromBody(body) ?? undefined;
    const raw = asRecord(body);
    const details = asRecord(raw.details);
    this.quotaRefusal =
      [403, 409, 413, 429].includes(status) &&
      (quotaHeader || Object.hasOwn(details, "quota"));
    if (this.quotaRefusal) {
      // The header can survive a truncated body. Keep the confirmed status
      // and the server's wait time even if no valid counters arrived.
      this.quota = readQuotaDetails(details.quota);
      this.body = {
        code: typeof raw.code === "string" ? raw.code : quotaCode(status),
        message:
          typeof raw.message === "string"
            ? raw.message
            : "The write policy declined this operation.",
        retryable: status === 429,
        statusCode: status,
        currentVersion:
          typeof raw.currentVersion === "number" ? raw.currentVersion : null,
        ...(typeof raw.requestId === "string"
          ? { requestId: raw.requestId }
          : {}),
        ...(this.quota ? { details: { quota: this.quota } } : {}),
        ...(status === 429 && this.retryAfterSeconds !== undefined
          ? { retryAfter: this.retryAfterSeconds }
          : {}),
      };
    }
  }
}

function quotaCode(status: number): string {
  switch (status) {
    case 403:
      return "feature_disabled";
    case 409:
      return "limit_exceeded";
    case 413:
      return "payload_too_large";
    default:
      return "rate_limited";
  }
}

/**
 * TASK-200.3: a bounded 429/`503 rate_limited` retry policy.
 *
 * The server refills the board budget continuously, so most refusals clear in
 * milliseconds. `Retry-After` wins over the exponential floor, but each pause
 * is capped: a tool call must not hang for a minute because a board is shedding
 * load. Four attempts in total keep a retry storm bounded.
 */
export const RATE_LIMIT_MAX_ATTEMPTS = 4;
export const RATE_LIMIT_BASE_DELAY_MS = 100;
export const RATE_LIMIT_MAX_DELAY_MS = 8_000;
/**
 * At the cap the jitter still has to exist: a server asking for 10 s or more
 * gets 7.4 s + 0–600 ms instead of an identical 8 000 ms for every client.
 */
export const RATE_LIMIT_CAP_BASE_MS = 7_400;
export const RATE_LIMIT_CAP_JITTER_MS = 600;

/**
 * `429 rate_limited`, the server's queued `503 rate_limited` (TASK-200.3), or
 * held-poll admission pressure (`503 ready_poll_capacity`, TASK-200.2): all
 * rejected the request before applying it, so retrying the same read is safe.
 */
export function isRateLimited(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 429) return !error.quotaRefusal;
  if (error.status !== 503) return false;
  const code = asRecord(error.body).code;
  return code === "rate_limited" || code === "ready_poll_capacity";
}

/**
 * Pause before the next rate-limit attempt: `Retry-After` when the server
 * named one, otherwise exponential backoff, plus jitter in both cases. The
 * jitter spreads a swarm of clients that were refused in the same
 * millisecond. For `Retry-After` up to the cap we never wake earlier than the
 * server asked and spend the jitter in the remaining headroom; above the cap
 * we use a jittered 7.4–8 s window. `random` is injectable so tests can
 * assert the bounds without sleeping.
 */
export function rateLimitDelayMs(
  error: unknown,
  attempt: number,
  random: () => number = Math.random,
): number {
  const retryAfterMs =
    error instanceof ApiError && error.retryAfterSeconds !== undefined
      ? Math.max(0, error.retryAfterSeconds * 1_000)
      : 0;
  const r = Math.min(1, Math.max(0, random()));
  if (retryAfterMs >= RATE_LIMIT_MAX_DELAY_MS) {
    // The server asks for the cap or longer: use the cap window with 0–600 ms
    // of jitter, never a fixed 8 000 ms that synchronises a swarm.
    return RATE_LIMIT_CAP_BASE_MS + Math.floor(r * RATE_LIMIT_CAP_JITTER_MS);
  }
  if (retryAfterMs > 0) {
    // Wait at least what the server asked for, then place the jitter inside
    // the remaining headroom: 7.5 s → 7.5–8.0 s.
    const exponential =
      RATE_LIMIT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1);
    const jitter = Math.max(
      Math.round(exponential * (0.5 + r)),
      Math.floor(r * RATE_LIMIT_CAP_JITTER_MS),
    );
    return Math.min(RATE_LIMIT_MAX_DELAY_MS, Math.round(retryAfterMs + jitter));
  }
  const exponential = RATE_LIMIT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1);
  const jittered = exponential * (0.5 + r);
  return Math.min(RATE_LIMIT_MAX_DELAY_MS, Math.max(0, Math.round(jittered)));
}

/** Read `retryAfter` from the error envelope, when it is a number. */
function retryAfterFromBody(body: unknown): number | undefined {
  const value = asRecord(body).retryAfter;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Parse a `Retry-After` header (delta-seconds or HTTP-date) into seconds.
 * Exported for the client, which has the raw `Headers`.
 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds : undefined;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - Date.now()) / 1_000));
}

/** The API may have committed the write before its response was lost. */
export class UnknownWriteOutcomeError extends Error {
  constructor(
    cause: unknown,
    readonly idempotencyKey?: string,
  ) {
    super(
      "The Janosik write may have succeeded. Read back the affected board, card, or operation before retrying." +
        (idempotencyKey
          ? ` If you repeat it, keep the same arguments and idempotencyKey "${idempotencyKey}".`
          : " Use the original command or plan identifier if supported. Otherwise verify which changes are missing before sending a new write."),
      { cause },
    );
    this.name = "UnknownWriteOutcomeError";
  }
}

/** Absence of the route itself, distinct from a missing or forbidden entity. */
export function isMissingReadRoute(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const body = asRecord(error.body);
  return (
    error.status === 405 ||
    (error.status === 404 &&
      (body.code === "route_not_found" ||
        (typeof body.message === "string" &&
          /^Cannot GET \/(?:api\/v1\/)?boards(?:\/|$)/.test(body.message))))
  );
}

/** A local file could not be saved by the MCP server. */
export class FilesystemWriteError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FilesystemWriteError";
  }
}

/**
 * A command the server accepted but applied as a no-op: the reducer found
 * nothing to change (an id that is not on the board, or the value was
 * already set). Surfaced as an error so an agent never reads "done" for a
 * write that did nothing.
 */
export class NoChangeError extends Error {
  constructor(readonly actionType: string) {
    super(`${actionType} changed nothing`);
    this.name = "NoChangeError";
  }
}

/**
 * A failure worth retrying: the request never got an HTTP answer (connection
 * refused/reset, DNS hiccup) or timed out.
 */
export function isTransientNetworkError(error: unknown): boolean {
  // The board's write lock timed out: the transaction rolled back, so the
  // same command can be sent again.
  if (error instanceof ApiError) return isBoardBusy(error);
  if (error instanceof NoChangeError) return false;
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(
    error.message,
  );
}

/**
 * TASK-200.7: a stale per-entity precondition (`409 version`). Targeted tools
 * refresh only the card they touched and retry; unrelated commands do not
 * produce this error.
 */
export function isVersionConflict(error: unknown): error is ApiError {
  if (!(error instanceof ApiError) || error.status !== 409) return false;
  const body = asRecord(error.body);
  return (
    body.conflict === "version" ||
    body.code === "version_conflict" ||
    body.code === "move_stale"
  );
}

/** Current entity versions carried by a `409` conflict, when present. */
export function conflictVersions(
  error: unknown,
): Record<string, number> | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const raw = asRecord(error.body).versions;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const versions: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      versions[key] = value;
    }
  }
  return Object.keys(versions).length > 0 ? versions : undefined;
}

/**
 * `503 {code}`: the board is too busy right now. Write-lock timeouts and the
 * TASK-200.6 full-read refusals are all safe to retry for an idempotent GET
 * (the same `commandId`/`Idempotency-Key` remains on writes).
 */
function isBoardBusy(error: ApiError): boolean {
  if (error.status !== 503) return false;
  const code = asRecord(error.body).code;
  return (
    code === "board_write_timeout" ||
    code === "board_read_busy" ||
    code === "board_read_timeout"
  );
}

/** The shape of a `409` conflict body (`ConflictError` in `@janosik/shared`). */
interface ConflictBody {
  code?: string;
  conflict?: "version" | "wip" | "id" | "workflow";
  currentVersion?: number;
  /** TASK-200.7 actual entity versions behind a version conflict. */
  versions?: Record<string, number>;
  allowedToColumnIds?: string[];
  workflow?: {
    code?: string;
    fromColumnId?: string | null;
    toColumnId?: string;
    allowedToColumnIds?: string[];
    failedConditions?: string[];
  };
}

/** The shape of a `400` validation body. */
interface ValidationBody {
  field?: string;
  message?: string | string[];
}

/** TASK-166 scope/destructive errors carry a machine-readable code. */
interface ScopedErrorBody {
  code?: string;
  action?: string;
  requiredScope?: string;
  effectiveTokenScope?: string;
  requiredRoles?: string[];
  reason?: string;
  approvalId?: string;
  planHash?: string;
  expiresAt?: number;
  status?: string;
  runId?: string | null;
  retryable?: boolean;
  requestId?: string;
  limit?: number;
  retryAfter?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The human message from a Nest error body (`{statusCode, message, error}`).
 * Used as a fallback for REST failures, where the body is more specific than
 * the status alone (e.g. "User already has a pending invitation").
 */
function restMessage(body: Record<string, unknown>): string | undefined {
  const message = body.message;
  if (typeof message === "string" && message.trim() !== "") return message;
  if (Array.isArray(message) && message.length > 0) return message.join("; ");
  return undefined;
}

/**
 * Turn any thrown value into a single actionable line for the tool result.
 * Never leaks internals; always says what to do next.
 */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    return describeApiError(error);
  }
  if (error instanceof NoChangeError) {
    return (
      `Error: nothing changed (${error.actionType}). The card id may not ` +
      "exist on this board, or the value/position was already set. Re-read " +
      "only the card with janosik_get_card and check the id; a targeted " +
      "claim/move/update does not need a full board read."
    );
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError") {
      return (
        "Error: the Janosik instance did not answer in time. It may be " +
        "overloaded; retry shortly."
      );
    }
    // A fetch failure surfaces as a generic TypeError ("fetch failed").
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN/i.test(error.message)) {
      return (
        "Error: could not reach the Janosik instance. Check that " +
        "JANOSIK_URL is correct and the server is running."
      );
    }
    return `Error: ${error.message}`;
  }
  return `Error: ${String(error)}`;
}

function describeWorkflowConflict(details: ConflictBody["workflow"]): string {
  const code = details?.code ?? "transition_not_allowed";
  const allowed = details?.allowedToColumnIds ?? [];
  const allowedText =
    allowed.length > 0
      ? ` Allowed destinations from here: ${allowed.join(", ")}.`
      : " No other destination is allowed from this card's current column.";
  const target = details?.toColumnId ? ` to column ${details.toColumnId}` : "";
  if (code === "role_not_allowed") {
    return (
      `Error: the board's workflow does not allow your role to move this card` +
      `${target}.${allowedText} Do not retry the same destination; ask a board ` +
      "ADMIN to make the transition, or choose an allowed column."
    );
  }
  if (code === "condition_failed") {
    const failed = details?.failedConditions?.join(", ") ?? "unknown";
    return (
      `Error: the board's workflow blocked this move${target} because card ` +
      `conditions are not met: ${failed}. This is a rule, not a bug — satisfy ` +
      "the conditions (assignee, due date, description or checklists), then " +
      `retry.${allowedText} Do not clear the contract to bypass it.`
    );
  }
  return (
    `Error: the board's workflow does not allow this move${target}.` +
    `${allowedText} Do not retry the same toColumnId; choose an allowed ` +
    "column or leave the card in place and report the blocker."
  );
}

function describeApiError(error: ApiError): string {
  return withErrorMeta(describeApiErrorBody(error), asRecord(error.body));
}

/**
 * TASK-166.4: the machine-readable half of an error. The REST envelope is
 * already a JSON object, so an MCP client receives it under
 * `structuredContent` with `ok: false` and branches on `code`, `retryable`
 * and `requestId` instead of parsing the human sentence.
 */
export function errorStructuredContent(
  error: unknown,
): Record<string, unknown> {
  if (error instanceof ApiError) {
    const body = asRecord(error.body);
    return {
      ok: false,
      status: error.status,
      ...body,
      ...(typeof body.message !== "string" && error.message
        ? { message: error.message }
        : {}),
    };
  }
  if (error instanceof NoChangeError) {
    return {
      ok: false,
      code: "no_change",
      retryable: false,
      message: `${error.actionType} changed nothing`,
    };
  }
  if (error instanceof UnknownWriteOutcomeError) {
    return {
      ok: false,
      code: "unknown_write_outcome",
      retryable: false,
      message: error.message,
      ...(error.idempotencyKey ? { idempotencyKey: error.idempotencyKey } : {}),
      ...(error.cause instanceof ApiError
        ? { status: error.cause.status }
        : {}),
    };
  }
  if (error instanceof FilesystemWriteError) {
    return {
      ok: false,
      code: "filesystem_error",
      retryable: false,
      message: error.message,
    };
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return {
        ok: false,
        code: error.name === "TimeoutError" ? "tool_timeout" : "tool_cancelled",
        retryable: false,
        message: error.message,
      };
    }
    if (isTransientNetworkError(error)) {
      return {
        ok: false,
        code: "network_error",
        retryable: true,
        message: error.message,
      };
    }
    return {
      ok: false,
      code: "internal_error",
      retryable: false,
      message: error.message,
    };
  }
  return { ok: false, code: "internal_error", retryable: false };
}

/** Append `code`, `retryable` and `requestId` so every error names its cause. */
function withErrorMeta(message: string, body: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof body.code === "string" && body.code !== "") {
    parts.push(`code: ${body.code}`);
  }
  if (typeof body.retryable === "boolean") {
    parts.push(`retryable: ${body.retryable}`);
  }
  if (typeof body.requestId === "string" && body.requestId !== "") {
    parts.push(`requestId: ${body.requestId}`);
  }
  return parts.length > 0 ? `${message}\n(${parts.join(", ")})` : message;
}

function describeQuotaRefusal(error: ApiError): string {
  const { quota, retryAfterSeconds } = error;
  const resource = quota ? ` (${quota.metric}, ${quota.scope})` : "";
  const ceiling =
    quota?.limit === undefined ? "" : ` Limit: ${quota.limit} ${quota.unit}.`;
  if (quota?.limit === 0 && (error.status === 409 || error.status === 413)) {
    return `Error: the current limit permits none of this action${resource}.${ceiling} Ask the administrator to review the limit.`;
  }
  switch (error.status) {
    case 403:
      return `Error: this feature is disabled${resource}. Choose an available action.`;
    case 413:
      if (quota?.metric === "bulk") {
        return `Error: this batch exceeds the command limit.${ceiling} Send fewer commands and obtain fresh approval if the revised plan requires it.`;
      }
      return quota?.scope === "comment" ||
        asRecord(error.body).code === "free_comment_size"
        ? `Error: this comment is too long. Shorten the comment before sending it again.${ceiling}`
        : `Error: this request is too large${resource}.${ceiling} Reduce it before trying again.`;
    case 429:
      return (
        `Error: temporary limit reached${resource}. ` +
        (retryAfterSeconds === undefined
          ? "Wait for the limit to reset before trying again."
          : `Wait at least ${retryAfterSeconds}s before trying again.`)
      );
    default: {
      const prefix = `Error: limit reached${resource}.${ceiling}`;
      switch (quota?.metric) {
        case "keys":
          return `${prefix} Ask the account owner to revoke an unused key or replace an existing key. Paused keys still occupy a slot.`;
        case "sessions":
          return `${prefix} End an active session you control with janosik_end_session or wait for its lease to expire before trying again.`;
        case "claims":
          return `${prefix} Release one of your active claims with janosik_release_card or wait for its lease to expire before trying again.`;
        case "runs":
          return `${prefix} Wait for the active run to finish, check its result, and explicitly retry the action.`;
        default:
          return `${prefix} Free capacity or reduce the request before trying again.`;
      }
    }
  }
}

function describeApiErrorBody(error: ApiError): string {
  if (error.quotaRefusal) return describeQuotaRefusal(error);
  const body = asRecord(error.body);
  const code = typeof body.code === "string" ? body.code : undefined;
  if (code === "journal_access_denied") {
    return "Ask the key owner to open Account → API keys → Edit, enable Read own diagnostic logs, and save. This allows support-code lookup only for this MCP connection.";
  }
  if (isRateLimited(error)) {
    const retryAfter =
      typeof body.retryAfter === "number"
        ? ` The server asked for about ${body.retryAfter}s.`
        : " Wait a moment and retry.";
    return (
      "Error: rate limit exceeded; the MCP server retried automatically " +
      "and the budget is still exhausted." +
      retryAfter +
      " Do not spin: reduce the cadence or run fewer concurrent agents, " +
      "then retry the same call."
    );
  }
  if (code === "idempotency_conflict") {
    return (
      "Error: this Idempotency-Key was already used with a different request " +
      "body. Do not reuse the key for a new intent — re-read the board and " +
      "send the new write with a fresh key."
    );
  }
  if (code === "idempotency_in_progress") {
    return (
      "Error: a request with this Idempotency-Key is still running. Wait a " +
      "moment and retry the same call; do not change the body or the key."
    );
  }
  if (code === "agent_paused") {
    return (
      "Error: agents are paused for this session, token or board. Stop — " +
      "paused. Do not retry until a human resumes the agent; report the " +
      "blocker instead of looking for another route."
    );
  }
  if (code === "agent_session_required") {
    return "Error: call janosik_start_session on this board before retrying the write.";
  }
  if (code === "agent_session_stale") {
    return "Error: send janosik_heartbeat for the existing session, then retry the write.";
  }
  if (code === "agent_session_expired") {
    return "Error: this agent session expired. Start a new session with janosik_start_session.";
  }
  if (code === "agent_session_closed" || code === "agent_session_invalid") {
    return (
      "Error: the agent session is closed or does not belong to this token " +
      "and board. Start a new session with janosik_start_session, then retry."
    );
  }
  if (code === "pat_required") {
    return (
      "Error: this route needs a personal API token session, not a browser " +
      "session. Use the key configured for this MCP server."
    );
  }
  if (code === "approval_expired") {
    return (
      "Error: the approval expired before it was used. Request a fresh " +
      "approval id by submitting the same plan to janosik_request_approval."
    );
  }
  if (code === "approval_rejected" || code === "approval_cancelled") {
    return (
      "Error: a human rejected or cancelled this approval. Stop; do not retry " +
      "the same write unless a new approval is requested and granted."
    );
  }
  if (code === "approval_consumed") {
    return (
      "Error: this approval was already applied and consumed by a run. Do " +
      "not apply it again; re-read the board to see the committed result."
    );
  }
  if (code === "approval_mismatch") {
    return (
      "Error: the approval does not match this plan (planHash mismatch). " +
      "Re-read with janosik_get_approval with response_format=json. Apply its exact commands with janosik_apply_plan, or request a new approval for the changed plan."
    );
  }
  if (code === "run_conflict" || code === "run_expired") {
    return (
      "Error: the run cannot be reverted in its current state. Re-read the " +
      "run and the board; do not retry the same revert blindly."
    );
  }
  switch (error.status) {
    case 400: {
      const { field, message } = body as ValidationBody;
      const detail = Array.isArray(message)
        ? message.join("; ")
        : (message ?? "invalid request");
      return field
        ? `Error: the command was rejected at ${field}: ${detail}.`
        : `Error: the request was rejected: ${detail}.`;
    }
    case 401:
      return (
        "Error: not authenticated. The API token is missing, revoked or " +
        "expired — create a fresh key in Account → API keys and update " +
        "JANOSIK_TOKEN."
      );
    case 403: {
      const scoped = body as ScopedErrorBody;
      if (scoped.code === "scope_denied") {
        if (scoped.reason === "board_scope") {
          return (
            "Error: this API token is scoped to a different board. Do not " +
            "retry it here; use a token created for this board."
          );
        }
        if (scoped.requiredRoles !== undefined) {
          return (
            "Error: permission denied — this action needs a board role you do " +
            `not hold (requires ${scoped.requiredRoles.join(" or ")}). Do not ` +
            "retry with the same user; ask a board ADMIN to perform it."
          );
        }
        const action = scoped.action ? ` ${scoped.action}` : " this action";
        return (
          `Error: permission denied — the API token cannot perform${action} ` +
          `(requires the ${scoped.requiredScope ?? "higher"} preset, token is ` +
          `${scoped.effectiveTokenScope ?? "lower"}). Do not retry with the ` +
          "same token; use a token with the required preset, or ask the board " +
          "owner to perform it."
        );
      }
      if (scoped.code === "destructive_denied") {
        return (
          "Error: this board's policy blocks destructive actions for agents " +
          '(destructive: "deny"). Do not retry or look for a workaround; a ' +
          "human must perform this action."
        );
      }
      if (scoped.code === "approval_owner_mismatch") {
        return (
          "Error: this approval belongs to another API token or agent " +
          "session. Do not retry it with this token; create a fresh request " +
          "with janosik_request_approval."
        );
      }
      if (scoped.code === "pat_forbidden") {
        return (
          "Error: this route is session-only and a personal API token cannot " +
          "use it. Sign in with a browser to manage keys, profile, " +
          "invitations or account data."
        );
      }
      if (scoped.code === "pat_read_only") {
        return (
          "Error: this API token is read-only. Create a read/write token " +
          "(or a higher scope preset) to change the board."
        );
      }
      const detail = restMessage(body);
      return (
        `Error: permission denied${detail ? `: ${detail}` : ""}. This action ` +
        "needs a board role you do not hold (editing needs MEMBER, member " +
        "management needs ADMIN)."
      );
    }
    case 404: {
      const detail = restMessage(body);
      return detail
        ? `Error: not found: ${detail}.`
        : "Error: not found. Check the board or card id — it may belong to " +
            "another account or have been deleted.";
    }
    case 409: {
      const scoped = body as ScopedErrorBody;
      if (scoped.code === "approval_required") {
        const action = scoped.action ? ` (${scoped.action})` : "";
        const next =
          scoped.approvalId !== undefined
            ? ` The request is ${scoped.approvalId}; wait with ` +
              "janosik_wait_for_decision" +
              (scoped.expiresAt !== undefined
                ? ` (expires ${new Date(scoped.expiresAt).toISOString()})`
                : "") +
              ", then repeat the same plan with that approvalId."
            : " Ask a human to approve it in the browser.";
        return (
          `Error: approval required${action}. Nothing was applied.${next} ` +
          "Do not retry the destructive call without an approved approvalId."
        );
      }
      if (scoped.code === "approval_mismatch") {
        return (
          "Error: the plan does not match the approved planHash. The approval " +
          "stays approved but cannot authorize a different plan; repeat the " +
          "exact plan (same command ids and fields) or request a new approval."
        );
      }
      if (scoped.code === "approval_consumed") {
        return (
          "Error: this approval was already applied" +
          (scoped.runId ? ` by run ${scoped.runId}` : "") +
          ". Do not retry it; re-read the board to confirm the result."
        );
      }
      if (scoped.code === "approval_not_pending") {
        return (
          `Error: the approval is ${scoped.status ?? "not pending"}, so it ` +
          "cannot be decided or applied. Read it with janosik_get_approval " +
          "and request a new one if the work is still needed."
        );
      }
      if (scoped.code === "approval_rejected") {
        return (
          "Error: a human rejected this approval. Nothing was applied. Do not " +
          "retry the same plan; ask the human why before requesting another."
        );
      }
      if (scoped.code === "approval_cancelled") {
        return (
          "Error: this approval was cancelled. Nothing was applied. Request a " +
          "new approval if the work is still needed."
        );
      }
      if (scoped.code === "limit_exceeded") {
        const limit =
          scoped.limit !== undefined ? ` (limit ${scoped.limit})` : "";
        return (
          `Error: the change would break a limit${limit}. Free a slot or ` +
          "choose another destination first, then retry."
        );
      }
      const { conflict, currentVersion, workflow } = body as ConflictBody;
      if (conflict === "workflow") {
        return describeWorkflowConflict(workflow);
      }
      if (conflict === "wip") {
        return (
          "Error: the change would break a limit (WIP or a collection cap). " +
          "Move or free a slot first, then retry."
        );
      }
      if (conflict === "version") {
        const versions = conflictVersions(error);
        return (
          `Error: the target changed since you read it` +
          (currentVersion !== undefined
            ? ` (currentVersion ${currentVersion}; it is a board seq, an ` +
              "entity version or an agent-policy version depending on the " +
              "precondition)"
            : "") +
          (versions !== undefined
            ? `; current versions: ${Object.entries(versions)
                .map(([key, value]) => `${key}=${value}`)
                .join(", ")}`
            : "") +
          ". Retry the same targeted call; it re-reads only the card it " +
          "touches. Re-read the board only if you intentionally chose the " +
          "full-board mode."
        );
      }
      if (conflict === "id") {
        return (
          "Error: an id in the command already belongs to another board. " +
          "Re-read the board and retry with fresh ids."
        );
      }
      if (scoped.code === "version_conflict") {
        return (
          "Error: the target changed since you read it" +
          (currentVersion !== undefined
            ? ` (currentVersion ${currentVersion}; this may be a board seq, ` +
              "an entity version or an agent-policy version)"
            : "") +
          ". Retry the same targeted call, or re-read the board only in " +
          "explicit full-board mode."
        );
      }
      const detail = restMessage(body);
      return detail
        ? `Error: ${detail}.`
        : "Error: the change conflicted with the current board state.";
    }
    case 413:
      if (code === "free_comment_size") {
        return "Error: this comment is too long. Shorten the comment before sending it again.";
      }
      return typeof body.limit === "number"
        ? `Error: the payload is over the ${body.limit}-byte limit. Reduce it and retry; repeating the same body cannot succeed.`
        : "Error: the file is too large for the attachment limit. Reduce it and retry.";
    case 429: {
      // Defensive fallback for a transport-specific refusal.
      const retryAfter =
        typeof body.retryAfter === "number"
          ? ` The server asked for about ${body.retryAfter}s.`
          : " Wait a moment and retry.";
      return `Error: rate limit exceeded.${retryAfter}`;
    }
    case 503:
      return isBoardBusy(error)
        ? "Error: the board is busy with other writers. Wait a moment and retry the same request."
        : "Error: the Janosik instance is unavailable. Retry shortly; if it persists, report the requestId.";
    default: {
      const detail = restMessage(body);
      return detail
        ? `Error: the API responded with status ${error.status}: ${detail}.`
        : `Error: the API responded with status ${error.status}.`;
    }
  }
}

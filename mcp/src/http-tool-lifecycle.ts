/**
 * Follow the full SDK tools/call handler, including input validation, while
 * keeping the HTTP admission slot occupied until the handler settles.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { supportRequestId, type JournalContext } from "@janosik/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CancelledNotificationSchema,
  type Result,
} from "@modelcontextprotocol/sdk/types.js";
import type { Logger, LogLevel } from "./http-log.js";

const TOOL_CODES = new Set([
  "agent_paused",
  "agent_session_closed",
  "ambiguous_epic_key",
  "approval_mismatch",
  "approval_required",
  "board_changed",
  "board_read_busy",
  "board_read_timeout",
  "filesystem_error",
  "forbidden",
  "internal_error",
  "invalid_cursor",
  "network_error",
  "no_change",
  "not_found",
  "paused",
  "payload_too_large",
  "preview_unavailable",
  "rate_limited",
  "unknown_write_outcome",
  "unauthorized",
  "validation_failed",
  "version_conflict",
  "journal_access_denied",
  "tool_timeout",
  "tool_cancelled",
  "workflow_conflict",
]);

export interface DiagnosticScope {
  proof: string;
  owner: string;
}

export function httpLevel(status: number, code?: string): LogLevel {
  if (code === "shutting_down") return "info";
  if (code === "internal_error") return "error";
  if (
    code === "body_busy" ||
    code === "auth_busy" ||
    code === "rate_limited" ||
    code === "session_limit" ||
    code === "token_limit"
  )
    return "warn";
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return "info";
}

// JSON-RPC IDs can repeat across connections. They are used only to resolve
// a cancellation while the original call is active and never reach the log.
const activeTools = new WeakMap<McpServer, Map<string | number, ToolTracker>>();

export function recordMessage(
  logger: Logger,
  message: unknown,
  requestId?: string,
  server?: McpServer,
): void {
  const method = (message as { method?: unknown } | null)?.method;
  // tools/call is recorded at the SDK boundary, where the registered name
  // is available and the local support code is shared with the final result.
  if (method === "tools/call") return;
  const event =
    method === "initialize"
      ? "mcp_initialize"
      : method === "notifications/initialized"
        ? "mcp_initialized"
        : method === "notifications/cancelled"
          ? "mcp_cancel"
          : method === "tools/list"
            ? "mcp_list_tools"
            : "mcp_message";
  const cancellation =
    event === "mcp_cancel"
      ? CancelledNotificationSchema.safeParse(message)
      : undefined;
  const rpcId = cancellation?.data?.params.requestId;
  const target =
    server && rpcId !== undefined
      ? activeTools.get(server)?.get(rpcId)
      : undefined;
  logger.info(event, {
    requestId: requestId ?? randomUUID(),
    upstreamRequestId: target?.requestId,
    context: {
      transport: requestId ? "http" : "stdio",
      stage: "message",
      tool: target?.toolName,
    },
  });
}

const OBJECT_ID =
  /^(?:c[a-z0-9]{24}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

interface ApiAttempt {
  attemptId: string;
  maxAttempts: number;
  timeoutMs: number;
  commandId?: string;
  copying?: boolean;
  attempt: number;
  started: number;
  path: string;
  mode: JournalContext["mode"];
  resolvingBoard?: boolean;
}

export class ToolTracker {
  private active = 0;
  private readonly idleWaiters = new Set<() => void>();
  toolName: string | undefined;
  mode?: JournalContext["mode"];
  handlerStarted = false;
  defaultScope?: DiagnosticScope;
  private responseOwner?: string;
  private terminalScope?: DiagnosticScope;
  private mixedScopes = false;
  private lastResponse?: { id: string | undefined; owner: string };
  private requests = 0;
  readonly operationId = randomUUID();
  readonly attemptId = randomUUID();

  constructor(
    readonly requestId: string = randomUUID(),
    readonly logger?: Logger,
    readonly transport: "stdio" | "http" = "stdio",
  ) {}

  context(stage: "message" | "sdk" | "api"): JournalContext {
    return {
      transport: this.transport,
      operationId: this.operationId,
      attemptId: this.attemptId,
      stage,
      tool: this.toolName,
      mode: this.mode,
      current: this.requests,
    };
  }

  routeTo(scope: DiagnosticScope): void {
    this.responseOwner ??= scope.owner;
    if (this.responseOwner !== scope.owner) this.mixedScopes = true;
  }

  upstreamResponse(
    response: Response | undefined,
    scope: DiagnosticScope,
    attempt: ApiAttempt,
    failure?: string,
  ): void {
    this.requests++;
    const upstreamRequestId = supportRequestId(
      response?.headers.get("x-request-id"),
    );
    // A nested board lookup uses the connection proof before its actual
    // board is known. Account for it without changing the tool's owner.
    if (!attempt.resolvingBoard) {
      this.routeTo(scope);
      this.lastResponse = { id: upstreamRequestId, owner: scope.owner };
    }
    const context = this.context("api");
    context.attempt = attempt.attempt;
    context.attemptId = attempt.attemptId;
    context.parentAttemptId = this.attemptId;
    context.maxAttempts = attempt.maxAttempts;
    context.timeoutMs = attempt.timeoutMs;
    context.protocol = "http";
    context.dependency = "api";
    const interrupted =
      failure === "tool_timeout" ||
      failure === "network_error" ||
      failure === "tool_cancelled";
    context.response = interrupted ? "failed" : "complete";
    context.result =
      failure === "tool_timeout"
        ? "timeout"
        : failure === "tool_cancelled"
          ? "cancelled"
          : !response
            ? "no_response"
            : interrupted
              ? "interrupted"
              : undefined;
    context.mode = attempt.mode;
    if (response?.ok) {
      const board = /^\/boards\/([^/?]+)/.exec(attempt.path)?.[1];
      const card = /^\/(?:boards\/[^/?]+\/)?cards\/([^/?]+)/.exec(
        attempt.path,
      )?.[1];
      if (board && OBJECT_ID.test(board)) context.boardId = board;
      if (card && OBJECT_ID.test(card)) context.cardId = card;
    }
    let commandId = attempt.commandId;
    if (attempt.copying) {
      // Never use a retry's proposed ID to identify a prior REST result.
      if (
        commandId &&
        response?.ok &&
        !interrupted &&
        response.headers.get("x-journal-command") === commandId
      ) {
        context.commandConfirmed = true;
      } else {
        commandId = undefined;
      }
    }
    const runId = response?.headers.get("x-run-id");
    const code =
      failure ?? (response?.status === 429 ? "rate_limited" : undefined);
    const level =
      response && !interrupted
        ? httpLevel(response.status, code)
        : code === "tool_cancelled"
          ? "info"
          : "error";
    this.logger?.[level]("upstream_response", {
      requestId: this.requestId,
      upstreamRequestId,
      status: response?.status,
      commandId,
      code,
      context,
      durationMs: Date.now() - attempt.started,
      runId:
        runId && (OBJECT_ID.test(runId) || /^[a-f0-9]{16}$/i.test(runId))
          ? runId
          : undefined,
      journalOwner: attempt.resolvingBoard ? undefined : scope.owner,
    });
  }

  setTerminalScope(scope: DiagnosticScope): void {
    this.terminalScope = scope;
  }

  get owner(): string | undefined {
    if (this.terminalScope) return this.terminalScope.owner;
    return this.mixedScopes
      ? undefined
      : (this.responseOwner ?? this.defaultScope?.owner);
  }

  get upstreamRequestId(): string | undefined {
    return this.lastResponse?.owner === this.owner
      ? this.lastResponse?.id
      : undefined;
  }

  start(): void {
    this.active += 1;
  }

  end(): void {
    this.active -= 1;
    if (this.active === 0) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.active === 0) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  get inFlight(): number {
    return this.active;
  }
}

export const toolRequestContext = new AsyncLocalStorage<ToolTracker>();

type ToolHandler = (
  request: { params?: { name?: string } },
  extra: { signal: AbortSignal; requestId: string | number },
) => Promise<Result>;

function toolLevel(code: string): LogLevel {
  switch (code) {
    case "tool_completed":
    case "tool_cancelled":
      return "info";
    case "internal_error":
    case "filesystem_error":
    case "network_error":
    case "tool_timeout":
    case "unknown_write_outcome":
      return "error";
    default:
      return "warn";
  }
}

export function installToolTracking(
  server: McpServer,
  localLogger?: Logger,
  currentScope?: () => DiagnosticScope,
): void {
  if (activeTools.has(server)) return;
  // The SDK exposes tool registration but no interceptor for tools/call.
  // Wrap its installed handler so validation failures reach the same sink.
  const runtime = server as unknown as {
    _registeredTools?: Record<
      string,
      { annotations?: { readOnlyHint?: boolean } }
    >;
    server?: { _requestHandlers?: Map<string, ToolHandler> };
  };
  const handlers = runtime.server?._requestHandlers;
  const call = handlers?.get("tools/call");
  if (!handlers || !call) return;
  const tools = runtime._registeredTools ?? {};
  const active = new Map<string | number, ToolTracker>();
  activeTools.set(server, active);
  handlers.set("tools/call", async (request, extra) => {
    const scoped = toolRequestContext.getStore();
    if (!scoped && !localLogger) return call(request, extra);
    const tracker = scoped ?? new ToolTracker(randomUUID(), localLogger);
    const { requestId, logger } = tracker;
    const name = request.params?.name;
    const registered = typeof name === "string" && Object.hasOwn(tools, name);
    if (registered) {
      tracker.toolName = name;
      tracker.mode =
        name === "janosik_plan_changes" || name === "janosik_preview_run_revert"
          ? "preview"
          : tools[name]?.annotations?.readOnlyHint
            ? "read"
            : "write";
    }
    tracker.defaultScope = currentScope?.();
    tracker.start();
    active.set(extra.requestId, tracker);
    const started = Date.now();
    let code = registered ? "internal_error" : "unknown_tool";
    try {
      logger?.info("mcp_call", {
        requestId,
        context: tracker.context("message"),
      });
      const result = await toolRequestContext.run(tracker, () =>
        call(request, extra),
      );
      const structured = result.structuredContent as
        Record<string, unknown> | undefined;
      const resultCode = structured?.code;
      if (typeof resultCode === "string" && TOOL_CODES.has(resultCode)) {
        code = resultCode;
      } else if (result.isError === true) {
        code = !registered
          ? "unknown_tool"
          : tracker.handlerStarted
            ? "tool_rejected"
            : "validation_failed";
      } else {
        code = "tool_completed";
      }
      const upstreamRequestId = tracker.upstreamRequestId;
      return {
        ...result,
        _meta: {
          ...result._meta,
          ...(scoped || upstreamRequestId
            ? { "janosik/requestId": scoped ? requestId : upstreamRequestId }
            : {}),
          ...(scoped ? {} : { "janosik/localRequestId": requestId }),
        },
      };
    } finally {
      if (extra.signal.aborted) {
        code =
          extra.signal.reason?.name === "TimeoutError"
            ? "tool_timeout"
            : "tool_cancelled";
      }
      try {
        logger?.[toolLevel(code)](
          registered ? `tool.${name}` : "tool.unknown",
          {
            requestId,
            code,
            context: tracker.context("sdk"),
            upstreamRequestId: tracker.upstreamRequestId,
            journalOwner: tracker.owner,
            durationMs: Date.now() - started,
          },
        );
      } finally {
        if (active.get(extra.requestId) === tracker)
          active.delete(extra.requestId);
        tracker.end();
      }
    }
  });
}

/**
 * Follow the full SDK tools/call handler, including input validation, while
 * keeping the HTTP admission slot occupied until the handler settles.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { supportRequestId } from "@janosik/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Result } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "./http-log.js";

const TOOL_CODES = new Set([
  "approval_required",
  "board_read_busy",
  "board_read_timeout",
  "forbidden",
  "internal_error",
  "network_error",
  "no_change",
  "not_found",
  "paused",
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

export class ToolTracker {
  private active = 0;
  private readonly idleWaiters = new Set<() => void>();
  toolName: string | undefined;
  handlerStarted = false;
  defaultScope?: DiagnosticScope;
  private responseOwner?: string;
  private terminalScope?: DiagnosticScope;
  private mixedScopes = false;

  constructor(
    private readonly onUpstream?: (
      headers: Headers,
      status: number,
      owner: string,
    ) => void,
    readonly requestId?: string,
    readonly logger?: Logger,
  ) {}

  routeTo(scope: DiagnosticScope): void {
    this.responseOwner ??= scope.owner;
    if (this.responseOwner !== scope.owner) this.mixedScopes = true;
  }

  upstreamResponse(
    headers: Headers,
    status: number,
    scope: DiagnosticScope,
  ): void {
    this.routeTo(scope);
    this.onUpstream?.(headers, status, scope.owner);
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

  get hasCompatibleUpstream(): boolean {
    return (
      !this.terminalScope || this.terminalScope.owner === this.responseOwner
    );
  }

  get inFlight(): number {
    return this.active;
  }
}

export const toolRequestContext = new AsyncLocalStorage<ToolTracker>();
const instrumentedServers = new WeakSet<McpServer>();

type ToolHandler = (
  request: { params?: { name?: string } },
  extra: { signal: AbortSignal },
) => Promise<Result>;

export function installToolTracking(
  server: McpServer,
  localLogger?: Logger,
  currentScope?: () => DiagnosticScope,
): void {
  if (instrumentedServers.has(server)) return;
  instrumentedServers.add(server);
  // The SDK exposes tool registration but no interceptor for tools/call.
  // Wrap its installed handler so validation failures reach the same sink.
  const runtime = server as unknown as {
    _registeredTools?: Record<string, unknown>;
    server?: { _requestHandlers?: Map<string, ToolHandler> };
  };
  const handlers = runtime.server?._requestHandlers;
  const call = handlers?.get("tools/call");
  if (!handlers || !call) return;
  const tools = runtime._registeredTools ?? {};
  handlers.set("tools/call", async (request, extra) => {
    const scoped = toolRequestContext.getStore();
    if (!scoped && !localLogger) return call(request, extra);
    const requestId = scoped?.requestId ?? randomUUID();
    const logger = scoped?.logger ?? localLogger;
    let upstreamRequestId: string | undefined;
    const tracker =
      scoped ??
      new ToolTracker(
        (headers, status, owner) => {
          const id = supportRequestId(headers.get("x-request-id"));
          if (id) {
            upstreamRequestId = id;
            logger?.info("upstream_response", {
              journalOwner: owner,
              requestId,
              upstreamRequestId: id,
              status,
            });
          }
        },
        requestId,
        logger,
      );
    const name = request.params?.name;
    const registered = typeof name === "string" && Object.hasOwn(tools, name);
    tracker.toolName = registered ? name : undefined;
    tracker.defaultScope = currentScope?.();
    tracker.start();
    const started = Date.now();
    let code = registered ? "internal_error" : "unknown_tool";
    try {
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
      return {
        ...result,
        _meta: {
          ...result._meta,
          ...(scoped || (upstreamRequestId && tracker.hasCompatibleUpstream)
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
        logger?.[
          code === "tool_completed" || code === "tool_cancelled"
            ? "info"
            : "warn"
        ](registered ? `tool.${name}` : "tool.unknown", {
          requestId,
          code,
          upstreamRequestId,
          journalOwner: tracker.owner,
          durationMs: Date.now() - started,
        });
      } finally {
        tracker.end();
      }
    }
  });
}

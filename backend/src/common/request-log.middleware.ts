import { Injectable, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { REQUEST_ID_HEADER } from "./request-context";
import {
  buildRequestLogEntry,
  isFrontendRecovery,
  RequestLogService,
  sanitizeRequestPath,
  type LoggedRequest,
} from "./request-log";

/**
 * TASK-166.10: emit one structured entry when an API response finishes.
 *
 * Registered in the HTTP setup before body parsing. The `finish`
 * listener runs after guards, handlers and the exception filter, so the entry
 * has the final status and the attribution (`auth`, `agentSession`,
 * `boardMembership`) those layers recorded. It never reads the body, headers
 * other than `X-Request-Id`, or query strings.
 */
@Injectable()
export class RequestLogMiddleware implements NestMiddleware {
  constructor(private readonly logs: RequestLogService) {}

  use(request: Request, response: Response, next: NextFunction): void {
    const startedAt = Date.now();
    const record = (disconnected: boolean) => {
      try {
        if (isFrontendRecovery(response)) {
          this.logs.record({
            event: "request",
            action: "frontend.gateway",
            code: "service_unavailable",
            requestId: response.get(REQUEST_ID_HEADER) ?? "",
            path: "/_janosik/gateway",
            method: request.method,
            status: 503,
            durationMs: Math.max(0, Date.now() - startedAt),
            actorType: "anonymous",
          });
          return;
        }
        const path = sanitizeRequestPath(
          request.originalUrl ?? request.url ?? "",
        );
        if (!path.startsWith("/api/")) return;
        this.logs.record(
          buildRequestLogEntry(
            request as LoggedRequest,
            response,
            startedAt,
            Date.now(),
            disconnected,
          ),
        );
      } catch {
        // Observability must never break the response path.
      }
    };
    response.once("finish", () => record(false));
    response.once("close", () => {
      if (!response.writableFinished) record(true);
    });
    next();
  }
}

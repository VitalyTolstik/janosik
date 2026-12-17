import {
  Catch,
  Injectable,
  Logger,
  Optional,
  type ArgumentsHost,
  type ExceptionFilter,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { QUOTA_HEADER } from "@janosik/shared";
import { env } from "@/config/env";
import { oauthReturnUrl } from "@/oauth/oauth-return";
import { translateException } from "./api-error";
import { CardLookupMiss } from "./card-lookup-miss";
import { markRequestLog, failureVersions } from "./request-log";
import { currentRequestId } from "./request-context";
import { markBackpressure, TrafficService } from "./traffic.service";
import {
  WritePolicyDenied,
  WritePolicyUnavailable,
} from "./write-policy-errors";

/**
 * TASK-166.4: the default exception filter. Unhandled exceptions — Nest's own,
 * an explicit `HttpException` from a service, or an unexpected bug — leave
 * the process as the ADR §8 envelope with the request id already printed on
 * `X-Request-Id`.
 *
 * The previous `ThrottleTrafficFilter` only rewrote rate-limiter bodies; the
 * traffic gauge is now updated here, so there is exactly one place that
 * decides what an error looks like.
 */
@Injectable()
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  constructor(@Optional() private readonly traffic?: TrafficService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== "http") {
      throw exception;
    }

    const response = host.switchToHttp().getResponse<Response>();
    const request = host
      .switchToHttp()
      .getRequest<Request & { rateLimited?: boolean }>();
    // A stream (SSE/blob) may already be committed; rewriting it would throw
    // and hide the original failure.
    if (response.headersSent) {
      markRequestLog(response, {
        code: "transfer_failed",
        journalLevel: "error",
      });
      if (!response.writableEnded) response.destroy();
      return;
    }

    const requestId = currentRequestId() ?? "";
    const { status, body } = translateException(exception, requestId);
    if (exception instanceof WritePolicyDenied) {
      markRequestLog(response, {
        quotaAudits: exception.quotaAudits(),
        quotaStatus: exception.quotaStatus,
      });
    } else if (exception instanceof WritePolicyUnavailable) {
      markRequestLog(response, { quotaStatus: 503 });
    }
    markRequestLog(
      response,
      {
        code: body.code,
        context: {
          ...(exception instanceof CardLookupMiss
            ? { cardLookup: exception.lookup }
            : {}),
          ...failureVersions(response, body.currentVersion, body.versions),
          limit: body.limit,
          current: body.current,
        },
      },
      true,
    );
    // TASK-166.10: the legacy gauge now sees every 429, including the new
    // per-token/session/board buckets (they are HttpExceptions, not
    // ThrottlerExceptions).
    // TASK-200.3: the queued command answer is `503 rate_limited`; it is the
    // same backpressure signal and must not be logged as an unexpected 5xx.
    // TASK-200.6: a board read refused by its semaphore is deliberate
    // backpressure too. It is not a rate-limit budget, but it must not spam
    // the error log with a stack per request during a read burst.
    const boardReadBackpressure =
      status === 503 &&
      (body.code === "board_read_busy" || body.code === "board_read_timeout");
    // TASK-200.2: `503 ready_poll_capacity` is held-poll admission pressure,
    // not an outage; it gets the same treatment and Retry-After.
    const rateLimitRefusal =
      (status === 429 && !(exception instanceof WritePolicyDenied)) ||
      (status === 503 &&
        (body.code === "rate_limited" || body.code === "ready_poll_capacity"));
    const backpressure = rateLimitRefusal || boardReadBackpressure;
    if (boardReadBackpressure) {
      // The request log runs on the same response object after this filter and
      // counts `rate_limit.read`; do not also add it to the 429 throttle ring.
      markBackpressure(response, "board_read");
    }
    if (rateLimitRefusal) {
      request.rateLimited = true;
      this.traffic?.recordThrottled();
    }
    if (status >= 500 && !backpressure) {
      const detail =
        exception instanceof Error ? exception.stack : String(exception);
      this.logger.error(
        env.NODE_ENV === "production"
          ? { event: "request_failed", requestId, status, code: body.code }
          : `request ${requestId || "unknown"} failed with ${status}: ${detail}`,
      );
    }
    // A throttler/guard may already have written the real `Retry-After`
    // (ThrottlerGuard uses the block expiry). Never overwrite it with the
    // generic fallback; mirror it into the body instead so clients see the
    // same number in both places.
    const headerValue = firstHeader(response.getHeader("Retry-After"));
    const redactedDelay =
      exception instanceof WritePolicyDenied &&
      status === 429 &&
      body.retryAfter === undefined;
    if (redactedDelay && headerValue !== undefined)
      response.removeHeader("Retry-After");
    const parsedHeader = redactedDelay ? undefined : toSeconds(headerValue);
    const oauthNavigation =
      request.method === "GET" && request.headers?.accept?.includes("text/html")
        ? /^\/api\/v1\/auth\/oauth\/[^/]+\/(start|callback)$/.exec(request.path)
        : null;
    if (oauthNavigation) {
      markRequestLog(response, {
        journalLevel: status >= 500 ? "error" : "warn",
      });
      const target = oauthReturnUrl(
        oauthNavigation[1] === "start" ? request.query.returnTo : undefined,
      );
      target.searchParams.set(
        "authError",
        status === 429 ? "oauth_busy" : "oauth_failed",
      );
      target.searchParams.delete("authRequestId");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      if (parsedHeader === undefined && body.retryAfter !== undefined)
        response.setHeader("Retry-After", String(body.retryAfter));
      response.redirect(303, target.href);
      return;
    }
    if (exception instanceof WritePolicyDenied && exception.quota) {
      response.setHeader(QUOTA_HEADER, "1");
    }
    if (parsedHeader !== undefined) {
      response.status(status).json({ ...body, retryAfter: parsedHeader });
      return;
    }
    if (body.retryAfter !== undefined) {
      response.setHeader("Retry-After", String(body.retryAfter));
    }
    response.status(status).json(body);
  }
}

function firstHeader(value: number | string | string[] | undefined): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function toSeconds(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : undefined;
  return parsed !== undefined && Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : undefined;
}

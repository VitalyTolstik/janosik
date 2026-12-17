import { Injectable, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { JournalHistoryService, requestKey } from "./journal-history.service";
import {
  actorLinks,
  readReturnedLinks,
  requestLinks,
  responseLinks,
  setReturnedLinks,
} from "./journal-entities";
import { enrichRequest, pageFacts } from "./journal-http-facts";
import { appendQuotaAuditFact } from "@janosik/shared";
import { currentJournalCapture, currentQuotaAudit } from "./request-context";
import {
  buildRequestLogEntry,
  requestActor,
  RequestLogService,
  type LoggedRequest,
  type RequestLogEntry,
} from "./request-log";

/**
 * TASK-166.10: emit one structured entry when an API response finishes.
 *
 * Registered in the HTTP setup before body parsing. The `finish`
 * listener runs after guards, handlers and the exception filter, so the entry
 * has the final status and the attribution (`auth`, `agentSession`,
 * `boardMembership`) those layers recorded. The JSON hook extracts only typed
 * IDs from response DTOs. Request bodies and response text are not captured.
 */
@Injectable()
export class RequestLogMiddleware implements NestMiddleware {
  constructor(
    private readonly logs: RequestLogService,
    private readonly history: JournalHistoryService,
  ) {}

  use(request: Request, response: Response, next: NextFunction): void {
    const startedAt = Date.now();
    const key = requestKey();
    const capture = currentJournalCapture();
    const quotaAudit = currentQuotaAudit();
    if (capture) {
      const req = request as LoggedRequest;
      capture.actor = (links, boardId) =>
        actorLinks(links, req, requestActor(req), boardId);
    }
    const started = key ? this.history.begin(key) : undefined;
    const sendJson = response.json;
    response.json = function (body: unknown) {
      if (response.statusCode < 400) {
        try {
          if (capture) capture.facts = { ...pageFacts(body), ...capture.facts };
          setReturnedLinks(
            response,
            responseLinks(request as LoggedRequest, body),
          );
        } catch {
          /* Diagnostics cannot change the user response. */
        }
      }
      return sendJson.call(response, body);
    };
    const persist = (entry: RequestLogEntry) => {
      if (quotaAudit) {
        quotaAudit.responseFinished = true;
        if (quotaAudit.facts.length > 0) {
          const audits = [...(entry.quotaAudits ?? [])];
          for (const fact of quotaAudit.facts)
            appendQuotaAuditFact(audits, fact);
          entry.quotaAudits = audits;
        }
      }
      const links = requestLinks(
        request as LoggedRequest,
        entry,
        readReturnedLinks(response),
        capture?.entities,
      );
      enrichRequest(request as LoggedRequest, response, entry, capture, links);
      this.logs.record(entry, !!key && this.history.durable);
      if (key) void this.history.finish(key, entry, links, started);
    };
    let done = false;
    const record = (disconnected: boolean) => {
      if (done) return;
      done = true;
      try {
        persist(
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
    // Give PostgreSQL a chance to persist the pending attempt before the
    // handler. Never stall health checks indefinitely when storage is down.
    if (!started) {
      next();
      return;
    }
    let dispatched = false;
    const dispatch = () => {
      if (dispatched) return;
      dispatched = true;
      clearTimeout(timeout);
      if (!done && !response.destroyed) next();
    };
    const timeout = setTimeout(dispatch, 250);
    void started.then(dispatch, dispatch);
  }
}

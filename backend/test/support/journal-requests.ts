import { basename } from "node:path";
import type { INestApplication } from "@nestjs/common";
import type { Request, Response, NextFunction } from "express";
import { JournalHistoryService } from "@/common/journal-history.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { JournalAudit, manifest } from "../../../scripts/ci/journal-contract";

const events: Record<string, string> = manifest.routes;
const accepted: Record<string, string> = {
  "POST agents/pause-all": "agent_paused",
  "POST agents/resume-all": "agent_resumed",
  "POST boards/:id/agents/pause": "agent_paused",
  "POST boards/:id/agents/resume": "agent_resumed",
  "POST boards/:id/agent-sessions/:sessionId/pause": "agent_paused",
  "POST boards/:id/agent-sessions/:sessionId/resume": "agent_resumed",
  "POST boards/:id/approvals": "approval_created",
  "POST boards/:id/approvals/:approvalId/decision": "approval_decided",
  "POST boards/:id/runs/:runId/revert": "run_reverted",
  "POST boards/:id/plans/apply": "run_applied",
};
const intents: Record<string, string> = {
  "POST boards/:id/cards/:cardId/claim": "card.claim",
  "POST boards/:id/cards/:cardId/move": "card.move",
  "PATCH boards/:id/cards/:cardId": "card.patch",
};

function eventFor(key: string, req: Request, status: number) {
  const success = status < 400;
  let event = success ? accepted[key] : undefined;
  event ??= intents[key];
  if (key === "POST boards/:id/runs/:runId/revert" && req.body?.dryRun === true)
    event = "runs.revert_preview";
  if (
    key === "POST boards/import" &&
    ["1", "true"].includes(String(req.query.dryRun))
  )
    event = "boards.import_preview";
  if (
    key === "POST boards/:id/commands" ||
    key === "POST boards/:id/commands/batch"
  ) {
    const single = key.endsWith("batch")
      ? req.body?.commands?.length === 1
        ? req.body.commands[0]
        : undefined
      : req.body;
    const type = single?.action?.type;
    event = manifest.actions.includes(type)
      ? String(type).toLowerCase()
      : key.endsWith("batch")
        ? "commands.batch"
        : "commands.create";
  }
  // Policy or validation may reject the request before control reaches the
  // specialized handler. Unrelated event families are never acceptable.
  const allowed = [event ?? events[key]];
  if (!success) allowed.push(events[key]);
  return allowed;
}

type Sample = {
  key: string;
  route: string;
  status: number;
  noResponse: boolean;
  requestId: string;
  events: string[];
  redirectedError: boolean;
};

/**
 * Observe the ordinary end-to-end traffic independently, before the logging
 * middleware. Retain only contract keys. Check storage before the next test
 * can truncate the database. No stubs or callback interceptions in the app.
 */
export function watchRequests(path: string) {
  const suite = "requests-" + basename(path, ".e2e-spec.ts");
  const audit = new JournalAudit();
  const observed = new Map<INestApplication, Sample[]>();
  afterEach(async () => {
    for (const [app, pending] of observed) {
      const samples = pending.splice(0);
      if (!samples.length) continue;
      await app.get(JournalHistoryService).flush();
      const rows = await app.get(PrismaService).journalAttempt.findMany({
        where: {
          requestId: { in: samples.map((s) => s.requestId) },
          method: { not: null },
        },
        select: {
          requestId: true,
          method: true,
          route: true,
          event: true,
          level: true,
          status: true,
          code: true,
          _count: { select: { links: true } },
        },
      });
      for (const sample of samples) {
        const { key, status, requestId, route, events } = sample;
        const item =
          key +
          (sample.noResponse
            ? " disconnected"
            : status < 400 && !sample.redirectedError
              ? " accepted"
              : " rejected");
        const matches = rows.filter((row) => row.requestId === requestId);
        audit.check(
          item,
          matches.length === 1,
          matches.length ? "duplicate terminal event" : "not stored",
        );
        for (const row of matches) {
          audit.check(
            item,
            (sample.noResponse
              ? row.status === null && row.code === "client_disconnected"
              : row.status === status) &&
              row.route === route &&
              row.method + " " + route === key,
            "wrong HTTP outcome",
          );
          audit.check(item, row._count.links > 0, "missing references");
          audit.check(item, events.includes(row.event), "wrong operation");
          // Admission limits share 503 with outages. The API intentionally
          // marks capacity pressure as a warning and includes Retry-After.
          const pressure =
            status === 503 &&
            [
              "ready_poll_capacity",
              "rate_limited",
              "board_read_busy",
              "board_read_timeout",
            ].includes(row.code ?? "");
          // A failed OAuth navigation redirects to the app with 303.
          // Its HTTP status intentionally differs from the exception code.
          const oauthFailure = sample.redirectedError;
          const level = oauthFailure
            ? row.code === "internal_error"
              ? "error"
              : "warn"
            : pressure
              ? "warn"
              : row.code === "transfer_failed"
                ? "error"
                : row.code === "client_disconnected"
                  ? "info"
                  : row.code === "oauth_failed" || row.code === "slow_consumer"
                    ? "warn"
                    : status >= 500
                      ? "error"
                      : status >= 400
                        ? "warn"
                        : "info";
          audit.check(item, row.level === level, "wrong level");
        }
      }
    }
  });
  afterAll(() => {
    if (audit.checked.size) audit.finish(suite);
  });
  return (app: INestApplication) => {
    const pending: Sample[] = [];
    observed.set(app, pending);
    app.use((req: Request, res: Response, next: NextFunction) => {
      const observe = () => {
        const path = req.route?.path;
        if (typeof path !== "string" || !path.startsWith("/api/v1/")) return;
        const route = path.slice(8);
        const key = req.method + " " + route;
        if (!Object.hasOwn(events, key)) return;
        const requestId = res.get("x-request-id") ?? "";
        audit.check(key, !!requestId, "missing response ID");
        pending.push({
          key,
          requestId,
          route,
          status: res.statusCode,
          noResponse: !res.headersSent && !res.writableFinished,
          events: eventFor(key, req, res.statusCode),
          redirectedError:
            route.startsWith("auth/oauth/:provider/") &&
            /[?&]authError=(?:oauth_busy|oauth_failed)(?:&|$)/.test(
              res.get("location") ?? "",
            ),
        });
      };
      res.once("finish", observe);
      res.once("close", () => {
        if (!res.writableFinished) observe();
      });
      next();
    });
  };
}

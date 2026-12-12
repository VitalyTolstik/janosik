import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Request } from "express";
import { Throttle } from "@nestjs/throttler";
import {
  BROWSER_JOURNAL_EVENTS,
  browserSection,
  journalFacts,
  type JournalContext,
  type JournalEntry,
} from "@janosik/shared";
import { JournalService } from "./journal.service";

const events = new Set<string>(BROWSER_JOURNAL_EVENTS);

@Controller("browser-diagnostics")
export class BrowserDiagnosticsController {
  constructor(private readonly journal: JournalService) {}

  @Post()
  @HttpCode(204)
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  async report(
    @Headers("sec-fetch-site") site: string | undefined,
    @Req() request: Request,
    @Body() body: Record<string, unknown> | undefined,
  ): Promise<void> {
    const origin = request.get("origin");
    const sameOrigin =
      site === "same-origin" ||
      (site === undefined &&
        origin === `${request.protocol}://${request.get("host")}`);
    if (!sameOrigin || !body)
      throw new BadRequestException("Invalid browser diagnostic");
    if (body.event === "journal.dropped") {
      if (
        typeof body.lossId !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.lossId) ||
        typeof body.dropped !== "number" ||
        !Number.isSafeInteger(body.dropped) ||
        body.dropped < 1 ||
        body.dropped > 10_000
      ) {
        throw new BadRequestException("Invalid browser diagnostic");
      }
      if (!(await this.journal.recordBrowserLoss(body.lossId, body.dropped)))
        throw new ServiceUnavailableException("Journal unavailable");
      return;
    }
    if (
      typeof body.requestId !== "string" ||
      !/^web_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
        body.requestId,
      ) ||
      typeof body.event !== "string" ||
      !events.has(body.event) ||
      typeof body.release !== "string" ||
      !/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,24})?$/.test(body.release)
    ) {
      throw new BadRequestException("Invalid browser diagnostic");
    }
    const now = Date.now();
    const occurredAt =
      typeof body.occurredAt === "number" &&
      Number.isSafeInteger(body.occurredAt) &&
      body.occurredAt >= now - 24 * 60 * 60 * 1000 &&
      body.occurredAt <= now + 5 * 60 * 1000
        ? body.occurredAt
        : undefined;
    const section = browserSection(body.section);
    const { operationId, attemptId, requestType, result, responseRequestId } =
      journalFacts(body as JournalContext);
    const context = {
      section,
      operationId,
      attemptId,
      requestType,
      result,
      responseRequestId,
    };
    const entry: Omit<JournalEntry, "source"> = {
      ...(Object.values(context).some(Boolean) ? { context } : {}),
      ...(responseRequestId &&
      typeof body.status === "number" &&
      Number.isInteger(body.status) &&
      body.status >= 100 &&
      body.status <= 599
        ? { status: body.status }
        : {}),
      event: body.event,
      requestId: body.requestId,
      release: body.release,
      ...(occurredAt === undefined ? {} : { occurredAt }),
      level: [
        "browser.react",
        "browser.route",
        "browser.javascript",
        "browser.unhandled_rejection",
      ].includes(body.event)
        ? "error"
        : "warn",
    };
    // The browser keeps an incident until the collector acknowledges its ID.
    if (!(await this.journal.writeBrowserRecord(entry)))
      throw new ServiceUnavailableException("Journal unavailable");
  }
}

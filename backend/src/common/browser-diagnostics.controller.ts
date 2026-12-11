import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { Throttle } from "@nestjs/throttler";
import { BROWSER_JOURNAL_EVENTS } from "@janosik/shared";
import { JournalService } from "./journal.service";

const events = new Set<string>(BROWSER_JOURNAL_EVENTS);

@Controller("browser-diagnostics")
export class BrowserDiagnosticsController {
  constructor(private readonly journal: JournalService) {}

  @Post()
  @HttpCode(204)
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  report(
    @Headers("sec-fetch-site") site: string | undefined,
    @Req() request: Request,
    @Body() body: Record<string, unknown> | undefined,
  ): void {
    const origin = request.get("origin");
    const sameOrigin =
      site === "same-origin" ||
      (site === undefined &&
        origin === `${request.protocol}://${request.get("host")}`);
    if (
      !sameOrigin ||
      !body ||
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
    this.journal.recordBrowser({
      event: body.event,
      requestId: body.requestId,
      release: body.release,
      level:
        body.event === "browser.react" || body.event === "browser.route"
          ? "error"
          : "warn",
    });
  }
}

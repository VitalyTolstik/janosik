import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Query,
  UseGuards,
} from "@nestjs/common";
import { supportRequestId, type OwnJournalResult } from "@janosik/shared";
import { CurrentPrincipal, type AuthPrincipal } from "@/auth/auth-principal";
import { JwtAuthGuard, RequireFreshApiToken } from "@/auth/jwt-auth.guard";
import { nextOwnPage, ownPagePosition } from "./agent-journal-cursor";
import { JournalService } from "@/common/journal.service";

@Controller("agent-diagnostics")
@UseGuards(JwtAuthGuard)
export class AgentDiagnosticsController {
  constructor(private readonly journal: JournalService) {}

  @RequireFreshApiToken()
  @Get("logs")
  @Header("Cache-Control", "no-store")
  async find(
    @CurrentPrincipal() principal: AuthPrincipal,
    @Query("requestId") requestId: unknown,
    @Query("cursor") cursor?: unknown,
  ): Promise<OwnJournalResult> {
    if (
      principal.via !== "pat" ||
      !principal.tokenIdentity?.journalRead ||
      !principal.journalOwner
    ) {
      throw new ForbiddenException({
        code: "journal_access_denied",
        message:
          "Own log access requires permission on the API key and a diagnostic session.",
      });
    }
    const code = supportRequestId(requestId);
    if (!code) throw new BadRequestException("Invalid support code");
    const owner = principal.journalOwner;
    const position = ownPagePosition(owner, code, cursor);
    const { records, nextCursor } = await this.journal.listOwn(
      code,
      owner,
      position,
    );
    return {
      records,
      ...(nextCursor
        ? { nextCursor: nextOwnPage(owner, code, nextCursor) }
        : {}),
    };
  }
}

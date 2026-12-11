import { Controller, Get, Header, Query, UseGuards } from "@nestjs/common";
import type { JournalPage } from "@janosik/shared";
import { JournalService } from "@/common/journal.service";
import { AdminJwtAuthGuard } from "./admin-jwt-auth.guard";

@UseGuards(AdminJwtAuthGuard)
@Controller("admin/observability/logs")
export class AdminJournalController {
  constructor(private readonly journal: JournalService) {}

  @Get()
  @Header("Cache-Control", "no-store")
  list(@Query() query: Record<string, unknown>): Promise<JournalPage> {
    return this.journal.list(query);
  }
}

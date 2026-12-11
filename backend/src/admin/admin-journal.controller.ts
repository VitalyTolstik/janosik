import {
  Body,
  Controller,
  Get,
  Header,
  Put,
  Query,
  UseGuards,
} from "@nestjs/common";
import type { JournalPage } from "@janosik/shared";
import { JournalService } from "@/common/journal.service";
import { AdminService } from "./admin.service";
import type { AdminPrincipal } from "./admin.types";
import { CurrentAdmin } from "./current-admin.decorator";
import { AdminJwtAuthGuard } from "./admin-jwt-auth.guard";

@UseGuards(AdminJwtAuthGuard)
@Controller("admin/observability/logs")
export class AdminJournalController {
  constructor(
    private readonly journal: JournalService,
    private readonly admin: AdminService,
  ) {}

  @Put("retention")
  @Header("Cache-Control", "no-store")
  async updateRetention(
    @Body("segmentMiB") segmentMiB: unknown,
    @Body("expectedSegmentMiB") expectedSegmentMiB: unknown,
    @CurrentAdmin() owner: AdminPrincipal,
  ): Promise<{ ok: true }> {
    this.admin.assertOwner(owner);
    const result = await this.journal.updateRetention(
      segmentMiB,
      expectedSegmentMiB,
    );
    await this.admin.audit(owner, "ops.settings_changed", "journal", null, {
      journalSegmentMiB: segmentMiB,
      previousJournalSegmentMiB: expectedSegmentMiB,
    });
    return result;
  }

  @Get()
  @Header("Cache-Control", "no-store")
  list(@Query() query: Record<string, unknown>): Promise<JournalPage> {
    return this.journal.list(query);
  }
}

import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  Put,
  Query,
  UseGuards,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { noteFacts } from "@/common/journal-entities";
import { JournalHistoryService } from "@/common/journal-history.service";
import type { JournalPage, JournalHistoryPage } from "@janosik/shared";
import { JournalService } from "@/common/journal.service";
import { JournalCapacityService } from "./journal-capacity.service";
import { AdminService } from "./admin.service";
import type { AdminPrincipal } from "./admin.types";
import { CurrentAdmin } from "./current-admin.decorator";
import { AdminJwtAuthGuard } from "./admin-jwt-auth.guard";

function isRetentionSize(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 1000 &&
    value % 100 === 0
  );
}

@UseGuards(AdminJwtAuthGuard)
@Controller("admin/observability/logs")
export class AdminJournalController {
  constructor(
    private readonly journal: JournalService,
    private readonly admin: AdminService,
    private readonly history: JournalHistoryService,
    private readonly capacity: JournalCapacityService,
  ) {}

  @Put("retention")
  @Header("Cache-Control", "no-store")
  async updateRetention(
    @Body("segmentMiB") segmentMiB: unknown,
    @Body("expectedSegmentMiB") expectedSegmentMiB: unknown,
    @Body("operationId") requestedId: unknown,
    @Body("expectedRevision") expectedRevision: unknown,
    @CurrentAdmin() owner: AdminPrincipal,
  ): Promise<{ ok: true }> {
    this.admin.assertOwner(owner);
    const operationId = requestedId === undefined ? randomUUID() : requestedId;
    if (
      !isRetentionSize(segmentMiB) ||
      !isRetentionSize(expectedSegmentMiB) ||
      (expectedRevision !== undefined &&
        (typeof expectedRevision !== "string" ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
            expectedRevision,
          ))) ||
      typeof operationId !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(operationId)
    )
      throw new BadRequestException("Invalid journal retention");
    const state = await this.admin.beginJournalRetentionAudit(
      owner,
      operationId,
      segmentMiB,
      expectedSegmentMiB,
    );
    if (state === "applied") {
      noteFacts({ change: "replayed" });
      return { ok: true };
    }
    if (state === "conflict")
      throw new ConflictException("Journal retention changed");
    try {
      await this.journal.updateRetention(
        segmentMiB,
        expectedSegmentMiB,
        operationId,
        expectedRevision,
      );
    } catch (error) {
      if (error instanceof ConflictException) {
        await this.admin.finishJournalRetentionAudit(
          operationId,
          segmentMiB,
          expectedSegmentMiB,
          "conflict",
        );
      }
      throw error;
    }
    noteFacts(
      segmentMiB === expectedSegmentMiB
        ? { change: "unchanged" }
        : { change: "updated", changedFields: ["retention"] },
    );
    await this.admin.finishJournalRetentionAudit(
      operationId,
      segmentMiB,
      expectedSegmentMiB,
      "applied",
    );
    return { ok: true };
  }

  @Get("history")
  @Header("Cache-Control", "no-store")
  async timeline(
    @Query() query: Record<string, unknown>,
  ): Promise<JournalHistoryPage> {
    const [page, historyCapacity] = await Promise.all([
      this.history.list(query),
      this.capacity.read(),
    ]);
    return { ...page, historyCapacity };
  }

  @Get()
  @Header("Cache-Control", "no-store")
  async list(@Query() query: Record<string, unknown>): Promise<JournalPage> {
    const [page, historyCapacity] = await Promise.all([
      this.journal.list(query),
      this.capacity.read(),
    ]);
    return { ...page, historyCapacity };
  }
}

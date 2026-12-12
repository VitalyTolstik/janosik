import { auditWrite } from "@/common/journal-runtime";
import { Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { ActorType } from "@janosik/shared";
import { PrismaService } from "@/common/prisma/prisma.service";

/** One accountability row outside the board command log (TASK-166). */
export interface SecurityAuditEvent {
  /** Owner of the acted-on resource (the actor's account for self-service). */
  userId: string;
  /** Real actor id; equals `userId` for self-service and browser actions. */
  actorId: string;
  actorType?: ActorType;
  apiTokenId?: string | null;
  agentSessionId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  details?: Prisma.InputJsonValue | null;
}

/**
 * Append-only security trail (ADR §6.10). Rows store opaque ids only — never
 * a plaintext token, a token hash or a password. Board content events stay in
 * `Activity`; this table is for account/board lifecycle and credential
 * changes that must survive the resource itself.
 *
 * Already committed actions use best-effort recording. A permission change
 * can instead include the local audit insert in its own transaction.
 */
@Injectable()
export class SecurityAuditService {
  private readonly logger = new Logger(SecurityAuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Local insert only. A failed write aborts the caller's transaction. */
  async recordInTransaction(
    tx: Prisma.TransactionClient,
    event: SecurityAuditEvent,
  ): Promise<void> {
    await tx.securityAuditLog.create({
      data: {
        userId: event.userId,
        actorId: event.actorId,
        actorType: event.actorType ?? "human",
        apiTokenId: event.apiTokenId ?? null,
        agentSessionId: event.agentSessionId ?? null,
        action: event.action,
        targetType: event.targetType ?? null,
        targetId: event.targetId ?? null,
        details: event.details ?? undefined,
      },
    });
  }

  async record(event: SecurityAuditEvent): Promise<void> {
    try {
      await auditWrite("security_audit", () =>
        this.recordInTransaction(this.prisma, event),
      );
    } catch {
      this.logger.warn({ event: "security_audit_write_failed" });
    }
  }
}

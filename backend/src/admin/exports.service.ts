import { noteEntity, noteFacts } from "@/common/journal-entities";
import { JournalService } from "@/common/journal.service";
import {
  jobTrace,
  jobTarget,
  jobFacts,
  wireTrace,
  enqueueJob,
  runJob,
  type JobTrace,
  type JobOutcome,
} from "@/ops/queue-journal";
import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import type { DataExport, Prisma } from "@prisma/client";

import {
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
  PayloadTooLargeException,
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import type { AdminExportRowDto } from "@janosik/shared";
import { MAX_EXPORT_BUNDLE_BYTES } from "@janosik/shared";
import { PrismaService } from "@/common/prisma/prisma.service";
import { PendingRecovery } from "@/common/pending-recovery";
import { StorageService } from "@/attachments/storage.service";
import { commitFile } from "@/attachments/file-commit";
import { lockBoardWrites, lockUserMemberships } from "@/common/board-locks";
import { activeMembershipWhere } from "@/common/membership";
import { PolicyGate, WritePolicyDenied } from "@/common/write-policy";
import { isGuaranteedRollback } from "@/common/rollback-certainty";
import {
  DEFAULT_JOB_OPTIONS,
  jobAttribution,
  logQueueJob,
  QUEUE_NAMES,
  redisQueueStats,
  type AttributedJob,
  type QueueStats,
} from "@/ops/queue-core";
import { AdminService, type UserBundle } from "./admin.service";

/**
 * TASK-71 — background data exports. A large user's GDPR bundle is built by
 * the `exports` queue, written to a file under the blob store and handed out
 * by a TTL'd link, instead of blocking the request for minutes. Small users
 * keep the synchronous fast path (built inline and returned `ready` at once).
 * On Redis the job survives a restart; without Redis it runs inline.
 */
export const EXPORTS_QUEUE = QUEUE_NAMES.exports;
export const EXPORTS_JOB = "export-user";

/** Artifact lifetime; the sweep deletes expired exports. */
const EXPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Below this many authored rows the bundle is built inline. Deliberately
 * small (TASK-111): a synchronous build blocks the request, so anything but
 * a genuinely tiny account goes to the queue.
 */
const SMALL_THRESHOLD = 1_000;

type ExportRequester = Pick<
  DataExport,
  "userId" | "requestedByUserId" | "requestedByAdminId"
>;
type ExportResult =
  | { status: "rejected" }
  | { status: "failed"; error: string }
  | {
      status: "ready";
      boardAccess: UserBundle["boardAccess"];
      filename: string;
      storedName: string;
      sizeBytes: number;
    };

export interface ExportsJob extends AttributedJob {
  exportId: string;
  exportUserId?: string;
  exportAdminId?: string;
  trace?: JobTrace;
}

/** TASK-166.6: the bundle ceiling is enforced before the file is written. */
export function assertExportBundleSize(bytes: number): void {
  if (bytes <= MAX_EXPORT_BUNDLE_BYTES) return;
  throw new PayloadTooLargeException({
    message: `Account export exceeds ${Math.round(
      MAX_EXPORT_BUNDLE_BYTES / (1024 * 1024),
    )} MB. Use pg_dump for a full-instance copy.`,
    code: "payload_too_large",
    limit: MAX_EXPORT_BUNDLE_BYTES,
  });
}

@Injectable()
export class ExportsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExportsService.name);
  private readonly recovery = new PendingRecovery();
  private readonly localJobs = new Set<string>();
  private readonly pending: { exportId: string; trace: JobTrace }[] = [];
  private draining = false;
  /** One in-process build/download request at a time per account. */
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: AdminService,
    private readonly storage: StorageService,
    @Optional()
    @InjectQueue(EXPORTS_QUEUE)
    private readonly queue?: Queue<ExportsJob>,
    @Optional() private readonly journal?: JournalService,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  get usingRedis(): boolean {
    return this.queue !== undefined;
  }

  /** Resume reservations lost at shutdown, then retry stranded publications. */
  onModuleInit(): void {
    this.recovery.start(
      (cutoff) => this.recoverPending(cutoff),
      () => this.logger.error({ event: "export_recovery_failed" }),
    );
  }

  onModuleDestroy(): void {
    this.recovery.stop();
  }

  private async recoverPending(cutoff?: Date): Promise<void> {
    const now = new Date();
    const pending = await this.prisma.dataExport.findMany({
      where: {
        status: "pending",
        expiresAt: { gt: now },
        ...(cutoff ? { createdAt: { lte: cutoff } } : {}),
      },
      select: {
        id: true,
        userId: true,
        requestedByAdminId: true,
        requestedByUserId: true,
      },
    });
    for (const row of pending) {
      if (!this.recovery.active) return;
      if (this.inFlight.has(row.userId) || this.localJobs.has(row.id)) continue;
      if (!row.requestedByAdminId && row.requestedByUserId !== row.userId)
        continue;
      await this.enqueue(
        row.id,
        row.userId,
        jobTrace(row.id),
        row.requestedByAdminId ?? undefined,
      );
    }
  }

  private locked<T>(
    userId: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      // Match password changes and account erasure: user row, then membership
      // key, then any board locks required for publication.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
      await lockUserMemberships(tx, [userId]);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`export:${userId}`}, 0))`;
      return work(tx);
    });
  }

  /** Only the original active account or the original active master OWNER. */
  private async requester(
    tx: Prisma.TransactionClient,
    { userId, requestedByUserId, requestedByAdminId }: ExportRequester,
  ) {
    const personal =
      requestedByUserId === userId && requestedByAdminId === null;
    if (!personal) {
      if (!requestedByAdminId || requestedByUserId !== null) return null;
      await tx.$queryRaw`SELECT id FROM "AdminUser" WHERE id = ${requestedByAdminId} FOR SHARE`;
      const admin = await tx.adminUser.findUnique({
        where: {
          id: requestedByAdminId,
          role: "OWNER",
          disabledAt: null,
          OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }],
        },
        select: { id: true },
      });
      if (!admin) return null;
    }
    return tx.user.findUnique({
      where: { id: userId, ...(personal ? { disabledAt: null } : {}) },
      select: { id: true, email: true },
    });
  }

  /**
   * Requests an export: a small account is built inline (row `ready`), a
   * large one is queued (row `pending`). Returns the export row either way.
   */
  async request(
    userId: string,
    adminEmail: string,
    adminId?: string,
  ): Promise<AdminExportRowDto> {
    if (this.inFlight.has(userId)) {
      throw new ConflictException({
        message: "An export is already being prepared for this account",
        code: "export_in_progress",
      });
    }
    this.inFlight.add(userId);
    try {
      return await this.requestLocked(userId, adminEmail, adminId);
    } finally {
      this.inFlight.delete(userId);
    }
  }

  private async requestLocked(
    userId: string,
    adminEmail: string,
    adminId?: string,
  ): Promise<AdminExportRowDto> {
    const requester = {
      userId,
      requestedByUserId: adminId === undefined ? userId : null,
      requestedByAdminId: adminId ?? null,
    };
    const rows = await this.authorRowCount(userId);
    const created = await commitFile(
      (work) => this.locked(userId, work),
      async (tx) => {
        // Cross-node serialization: the pending check and row creation are
        // one critical section per account.
        const user = await this.requester(tx, requester);
        if (!user) {
          if (
            adminId &&
            !(await tx.user.findUnique({
              where: { id: userId },
              select: { id: true },
            }))
          )
            throw new NotFoundException("User not found");
          throw new ForbiddenException();
        }
        const now = new Date();
        // An older node can still enqueue an unattributed job during rollout.
        // Never reconstruct its actor from the email snapshot.
        await tx.dataExport.updateMany({
          where: {
            userId,
            status: "pending",
            requestedByAdminId: null,
            requestedByUserId: null,
          },
          data: { status: "failed", error: "export_access_revoked" },
        });
        const pending = await tx.dataExport.findFirst({
          where: { userId, status: "pending", expiresAt: { gt: now } },
          select: { id: true },
        });
        if (pending) {
          noteEntity("export", pending.id, "target");
          noteFacts({ phase: "pending" });
          throw new ConflictException({
            message: "An export is already queued for this account",
            code: "export_in_progress",
            exportId: pending.id,
          });
        }
        // The previous ready artifact stays downloadable until the new build
        // succeeds. `buildOnce` removes it only after this row becomes ready.
        const reserved = await tx.dataExport.create({
          data: {
            ...requester,
            userEmail: user.email,
            filename: `janosik-user-${userId}.json`,
            createdBy: adminEmail,
            expiresAt: new Date(now.getTime() + EXPORT_TTL_MS),
          },
        });
        await this.policy?.direct(tx, {
          operation: "export.request",
          actorId: adminId ?? userId,
          userId,
          exportId: reserved.id,
          status: "pending",
        });
        return reserved;
      },
      async (tx, reserved) => {
        const saved = await tx.dataExport.findUnique({
          where: { id: reserved.id, ...requester },
          select: { id: true },
        });
        return saved !== null;
      },
    );

    noteEntity("export", created.id, "target");
    noteEntity("user", userId, "target");
    noteFacts({ count: rows, change: "created" });
    const trace = jobTrace(created.id);
    trace.refs = [
      { kind: "user", id: userId, role: "target" },
      adminId
        ? { kind: "admin", id: adminId, role: "actor" }
        : { kind: "user", id: userId, role: "actor" },
    ];
    if (rows <= SMALL_THRESHOLD) {
      try {
        await runJob(
          this.journal,
          EXPORTS_QUEUE,
          trace,
          () => this.build(created.id),
          false,
          (outcome) => outcome,
        );
      } catch (error) {
        // A failed build is reported by the stored row. A rejected or
        // unconfirmed publication must not look like a successful request.
        if (
          error instanceof PayloadTooLargeException ||
          error instanceof WritePolicyDenied
        )
          throw error;
        const settled = await this.row(created.id);
        if (settled.status === "pending") throw error;
        return settled;
      }
    } else {
      await this.enqueue(created.id, userId, trace, adminId);
    }
    return this.row(created.id);
  }

  /** Retire older rows atomically with publication. Reclaim bytes after COMMIT. */
  private async retireOlder(tx: Prisma.TransactionClient, row: DataExport) {
    const rows = await tx.dataExport.findMany({
      where: {
        userId: row.userId,
        status: "ready",
        id: { not: row.id },
        // Never delete a ready artifact created after this one (another
        // node may have finished a newer export while we were building).
        createdAt: { lt: row.createdAt },
      },
      select: { id: true, storedName: true },
    });
    if (rows.length === 0) return { count: 0, rows };
    const { count } = await tx.dataExport.deleteMany({
      where: { id: { in: rows.map((old) => old.id) }, status: "ready" },
    });
    // A concurrent expiry sweep can win part of this batch. Leave uncertain
    // filenames for the orphan sweep and report only confirmed removals.
    return { count, rows: count === rows.length ? rows : [] };
  }

  /** Master-created files are downloadable by the user, too. Verify every
   * grant that contributed an envelope, including its original membership id. */
  private async boardsAccessible(
    tx: Prisma.TransactionClient,
    userId: string,
    access: UserBundle["boardAccess"],
  ): Promise<boolean> {
    if (!access.length) return true;
    await lockBoardWrites(
      tx,
      access.map(({ boardId }) => boardId),
    );
    const members = await tx.boardMember.findMany({
      where: {
        userId,
        id: { in: access.map(({ membershipId }) => membershipId) },
        ...activeMembershipWhere(),
        role: { in: ["ADMIN", "MEMBER"] },
        board: { deletedAt: null },
      },
      select: { id: true, boardId: true },
    });
    const current = new Map(members.map(({ boardId, id }) => [boardId, id]));
    return access.every(
      ({ boardId, membershipId }) => current.get(boardId) === membershipId,
    );
  }

  private async finish(row: DataExport, data: ExportResult): Promise<boolean> {
    const { userId, requestedByUserId, requestedByAdminId, id } = row;
    const discard =
      data.status === "ready"
        ? () =>
            this.storage.remove(this.storage.attachmentPath(data.storedName))
        : undefined;
    const retired = await commitFile(
      (work) => this.locked(userId, work),
      async (tx) => {
        const where = {
          id,
          userId,
          requestedByUserId,
          requestedByAdminId,
          status: "pending",
          expiresAt: { gt: new Date() },
        };
        const pending = await tx.dataExport.findUnique({
          where,
          select: { id: true },
        });
        if (!pending) return null;
        // Revocation cancels the reservation. It cannot authorize publication,
        // but must not block a fresh request until the seven-day expiry.
        const active = await this.requester(tx, row);
        const allowed =
          active &&
          (data.status !== "ready" ||
            (await this.boardsAccessible(tx, userId, data.boardAccess)));
        const outcome = !allowed
          ? { status: "failed" as const, error: "export_access_revoked" }
          : data.status === "ready"
            ? {
                status: data.status,
                filename: data.filename,
                storedName: data.storedName,
                sizeBytes: data.sizeBytes,
              }
            : data;
        // Waiting for the requester row may have crossed the expiry boundary.
        where.expiresAt.gt = new Date();
        const written =
          outcome.status === "rejected"
            ? await tx.dataExport.deleteMany({ where })
            : await tx.dataExport.updateMany({ where, data: outcome });
        if (written.count === 0) return null;
        const older =
          outcome.status === "ready"
            ? await this.retireOlder(tx, row)
            : { count: 0, rows: [] };
        await this.policy?.direct(tx, {
          operation: "export.finish",
          actorId: requestedByAdminId ?? userId,
          userId,
          exportId: id,
          status: outcome.status,
        });
        return { ...older, status: outcome.status };
      },
      async (tx, result) => {
        if (result === null) return true;
        const saved = await tx.dataExport.findUnique({
          where: { id },
          select: { status: true, storedName: true },
        });
        if (result.status === "rejected") return saved === null;
        return (
          saved?.status === result.status &&
          (result.status !== "ready" ||
            (data.status === "ready" && saved.storedName === data.storedName))
        );
      },
      discard,
    );
    if (retired === null || retired.status !== data.status) {
      await discard?.().catch(() => undefined);
      return false;
    }
    if (data.status === "ready") jobFacts({ removed: retired.count });
    for (const old of retired.rows) {
      jobTarget({ kind: "export", id: old.id, role: "source" });
      if (old.storedName) {
        await this.storage
          .remove(this.storage.attachmentPath(old.storedName))
          .catch(() => undefined);
      }
    }
    return true;
  }

  private async authorRowCount(userId: string): Promise<number> {
    const [comments, commands, activity] = await this.prisma.$transaction([
      this.prisma.comment.count({ where: { authorId: userId } }),
      this.prisma.command.count({ where: { actorId: userId } }),
      this.prisma.activity.count({ where: { actorId: userId } }),
    ]);
    return comments + commands + activity;
  }

  private async enqueue(
    exportId: string,
    userId: string,
    trace: JobTrace,
    adminId?: string,
  ): Promise<void> {
    const attribution = jobAttribution({
      actorType: adminId ? "admin" : "human",
      // Legacy workers interpret actorId as a user in every export.
      actorId: adminId ? undefined : userId,
    });
    if (this.queue) {
      try {
        await this.queue.add(
          EXPORTS_JOB,
          {
            exportId,
            exportUserId: userId,
            ...(adminId ? { exportAdminId: adminId } : {}),
            trace: wireTrace(trace),
            ...(attribution !== undefined ? { attribution } : {}),
          },
          {
            ...DEFAULT_JOB_OPTIONS,
            jobId: exportId,
            removeOnComplete: true,
            removeOnFail: true,
          },
        );
        logQueueJob(EXPORTS_QUEUE, EXPORTS_JOB, attribution);
        enqueueJob(this.journal, EXPORTS_QUEUE, trace, "redis");
        return;
      } catch {
        enqueueJob(
          this.journal,
          EXPORTS_QUEUE,
          trace,
          "fallback",
          "job_fallback",
        );
        this.logger.warn({ event: "export_queue_fallback" });
      }
    }
    if (this.localJobs.has(exportId)) return;
    this.localJobs.add(exportId);
    this.pending.push({ exportId, trace });
    enqueueJob(
      this.journal,
      EXPORTS_QUEUE,
      trace,
      trace.context?.backend ?? "memory",
    );
    await this.drain();
  }

  /**
   * Builds the bundle and stores the artifact (worker entry point).
   *
   * TASK-148 (B21): BullMQ retries only when the job *throws*. The old code
   * swallowed every error and wrote `failed`, so `attempts: 3` never fired —
   * a transient DB/disk hiccup dead-lettered the export permanently. While
   * attempts remain, leave the row `pending` and rethrow; settle on `failed`
   * only for the final attempt (or the inline path, which never retries).
   */
  async build(
    exportId: string,
    retry?: { attemptsMade: number; attempts: number },
  ): Promise<JobOutcome> {
    return this.buildOnce(exportId, retry);
  }

  private async buildOnce(
    exportId: string,
    retry?: { attemptsMade: number; attempts: number },
  ): Promise<JobOutcome> {
    const row = await this.prisma.dataExport.findUnique({
      where: { id: exportId },
    });
    if (
      !row ||
      row.status !== "pending" ||
      row.expiresAt.getTime() <= Date.now()
    )
      return "job_skipped";
    if (!row.requestedByAdminId && row.requestedByUserId !== row.userId)
      return "job_skipped";
    if (!(await this.locked(row.userId, (tx) => this.requester(tx, row)))) {
      await this.finish(row, {
        status: "failed",
        error: "export_access_revoked",
      });
      return "job_skipped";
    }
    jobTarget({ kind: "user", id: row.userId, role: "target" });
    let result: Extract<ExportResult, { status: "ready" }>;
    let skipped = 0;
    try {
      const bundle = await this.admin.buildUserBundle(row.userId);
      const text = JSON.stringify(bundle.data, null, 2);
      const bytes = Buffer.byteLength(text, "utf8");
      assertExportBundleSize(bytes);
      skipped = Array.isArray(bundle.data.warnings)
        ? bundle.data.warnings.length
        : 0;
      await this.storage.ensureDirs();
      const storedName = `export-${randomUUID()}.json`;
      const tmp = this.storage.attachmentPath(`.tmp-${randomUUID()}`);
      try {
        await writeFile(tmp, text, { flag: "wx" });
        await rename(tmp, this.storage.attachmentPath(storedName));
      } finally {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
      result = {
        status: "ready",
        boardAccess: bundle.boardAccess,
        storedName,
        sizeBytes: bytes,
        filename: bundle.filename,
      };
    } catch (error) {
      const nonRetryable = error instanceof PayloadTooLargeException;
      const willRetry =
        !nonRetryable &&
        retry !== undefined &&
        retry.attemptsMade + 1 < retry.attempts;
      if (!willRetry) {
        const settled = await this.finish(
          row,
          nonRetryable && retry === undefined
            ? { status: "rejected" }
            : {
                status: "failed",
                error: nonRetryable ? "payload_too_large" : "export_failed",
              },
        );
        if (!settled) return "job_skipped";
      }
      this.logger.warn({
        event: "export_attempt_failed",
        attempt: (retry?.attemptsMade ?? 0) + 1,
        willRetry,
        code: nonRetryable ? "payload_too_large" : "export_failed",
      });
      // A queued oversized bundle is a terminal `failed` row, not a BullMQ
      // retry. The inline path still throws so the HTTP request gets 413.
      if (nonRetryable && retry !== undefined) return "job_failed";
      throw error;
    }
    // Neither policy errors nor post-commit effects are build failures.
    try {
      if (!(await this.finish(row, result))) return "job_skipped";
    } catch (error) {
      // Only a confirmed denial closes the reservation. A failed policy
      // invocation or an unknown COMMIT needs another reconciliation pass.
      if (error instanceof WritePolicyDenied && isGuaranteedRollback(error)) {
        await this.finish(row, { status: "failed", error: "export_rejected" });
      }
      throw error;
    }
    jobFacts({ phase: "ready", byteCount: result.sizeBytes });
    if (skipped > 0) {
      jobFacts({ skipped, phase: "partial" });
      this.journal?.push({
        event: "exports.partial",
        level: "warn",
        code: "job_partial_failure",
        runId: exportId,
        context: { skipped },
      });
      return "job_partial_failure";
    }
    return "job_completed";
  }

  async list(): Promise<AdminExportRowDto[]> {
    const rows = await this.prisma.dataExport.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return rows.map((row) => this.toDto(row));
  }

  async row(exportId: string): Promise<AdminExportRowDto> {
    const row = await this.prisma.dataExport.findUnique({
      where: { id: exportId },
    });
    if (!row) throw new NotFoundException("Export not found");
    return this.toDto(row);
  }

  /** Absolute path + filename of a ready export's artifact. */
  async download(
    exportId: string,
  ): Promise<{ absPath: string; filename: string }> {
    const row = await this.prisma.dataExport.findUnique({
      where: { id: exportId },
    });
    if (row) {
      noteEntity("export", row.id, "target");
      noteEntity("user", row.userId, "target");
      if (row.status === "failed" || row.status === "pending")
        noteFacts({ phase: row.status });
    }
    if (!row || row.status !== "ready" || !row.storedName) {
      throw new NotFoundException("Export is not ready");
    }
    // TASK-109: the TTL is enforced at download too, not only by the sweep —
    // a stale link must not keep serving a GDPR bundle.
    if (row.expiresAt.getTime() < Date.now()) {
      noteFacts({ phase: "expired" });
      throw new GoneException("Export has expired");
    }
    const absPath = this.storage.attachmentPath(row.storedName);
    let actualSize: number;
    try {
      actualSize = (await stat(absPath)).size;
    } catch {
      throw new GoneException("Export artifact is missing");
    }
    noteFacts({ byteCount: actualSize, phase: "ready" });
    if (Math.max(row.sizeBytes ?? 0, actualSize) > MAX_EXPORT_BUNDLE_BYTES) {
      throw new PayloadTooLargeException({
        message: "This export exceeds the account bundle limit",
        code: "payload_too_large",
        limit: MAX_EXPORT_BUNDLE_BYTES,
      });
    }
    return {
      absPath,
      filename: row.filename,
    };
  }

  // Expiry sweep lives in `MaintenanceService.sweepExports` (TASK-68) — a
  // duplicate here was dead code (TASK-114).

  async stats(): Promise<QueueStats> {
    if (this.queue) return redisQueueStats(this.queue);
    return {
      pending: this.pending.length,
      processed: 0,
      failed: 0,
      backend: "memory",
    };
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.length > 0) {
        const pending = this.pending.shift();
        if (pending) {
          // A failed publication can remain pending for the recovery sweep.
          await runJob(
            this.journal,
            EXPORTS_QUEUE,
            pending.trace,
            () =>
              this.build(pending.exportId, { attemptsMade: 0, attempts: 1 }),
            false,
            (outcome) => outcome,
          )
            .catch(() => undefined)
            .finally(() => this.localJobs.delete(pending.exportId));
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private toDto(row: {
    id: string;
    userId: string;
    userEmail: string;
    status: string;
    filename: string;
    sizeBytes: number | null;
    error: string | null;
    createdAt: Date;
    expiresAt: Date;
  }): AdminExportRowDto {
    return {
      id: row.id,
      userId: row.userId,
      userEmail: row.userEmail,
      status: row.status as AdminExportRowDto["status"],
      filename: row.filename,
      sizeBytes: row.sizeBytes,
      // Older records may contain raw database or filesystem messages.
      error: publicExportError(row.error),
      createdAt: row.createdAt.getTime(),
      expiresAt: row.expiresAt.getTime(),
    };
  }
}

function publicExportError(error: string | null): string | null {
  switch (error) {
    case null:
    case "export_access_revoked":
    case "export_rejected":
    case "payload_too_large":
      return error;
    default:
      return "export_failed";
  }
}

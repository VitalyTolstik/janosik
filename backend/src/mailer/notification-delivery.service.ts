import { JournalService } from "@/common/journal.service";
import {
  persistedJobTrace,
  recordJob,
  type JobTrace,
} from "@/ops/queue-journal";
import {
  Injectable,
  Logger,
  Optional,
  type OnModuleInit,
  type OnModuleDestroy,
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { Prisma, type NotificationMail } from "@prisma/client";
import type { Queue } from "bullmq";
import { PrismaService } from "@/common/prisma/prisma.service";
import { activeMembershipWhere } from "@/common/membership";
import { env } from "@/config/env";
import { QUEUE_NAMES, queuesEnabled } from "@/ops/queue-core";
import { ReconcileLoop } from "@/ops/reconcile-loop";
import { BROADCAST_JOB } from "@/ops/broadcast-queue.service";
import { MAIL_JOB } from "./mail-queue.service";
import { MailerService } from "./mailer.service";
import type { SentEmail } from "./mail.types";
import { invitationMailId } from "./notification-mail-id";

export { notificationMailId } from "./notification-mail-id";

export interface NotificationMailJob {
  trace?: JobTrace;
  deliveryId: string;
}

const RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 300_000;
const BATCH_SIZE = 100;
export const MAX_NOTIFICATION_ATTEMPTS = 8;

function smtpReplyCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("responseCode" in error))
    return undefined;
  return typeof error.responseCode === "number"
    ? error.responseCode
    : undefined;
}

/**
 * Redis dispatches ready letters to workers. The database remains authoritative
 * through lost enqueue replies, Redis resets and SMTP errors. The same worker
 * logic handles a self-host configured without Redis.
 */
@Injectable()
export class NotificationDeliveryService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(NotificationDeliveryService.name);
  private readonly loop = new ReconcileLoop(this.logger, () =>
    this.reconcile(),
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailer: MailerService,
    @Optional()
    @InjectQueue(QUEUE_NAMES.mail)
    private readonly mailQueue?: Queue<NotificationMailJob>,
    @Optional()
    @InjectQueue(QUEUE_NAMES.broadcast)
    private readonly broadcastQueue?: Queue<NotificationMailJob>,
    @Optional() private readonly journal?: JournalService,
  ) {}

  onModuleInit(): void {
    if (env.NODE_ENV !== "test") this.loop.start(5_000);
  }

  onModuleDestroy(): Promise<void> | undefined {
    return this.loop.stop();
  }

  /** Wake the dispatcher after a durable write. The periodic pass covers crashes. */
  kick(): Promise<void> {
    return this.loop.refresh();
  }

  private async reconcile(): Promise<void> {
    if (!this.mailer.enabled && env.NODE_ENV !== "test") return;
    const now = new Date();
    let after: { nextAttemptAt: Date; id: string } | undefined;
    for (;;) {
      const due = await this.prisma.notificationMail.findMany({
        where: {
          finishedAt: null,
          nextAttemptAt: { lte: now },
          ...(after && {
            OR: [
              { nextAttemptAt: { gt: after.nextAttemptAt } },
              { nextAttemptAt: after.nextAttemptAt, id: { gt: after.id } },
            ],
          }),
        },
        orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
        take: BATCH_SIZE,
        select: { id: true, kind: true, nextAttemptAt: true },
      });
      await this.dispatchPage(
        due.filter((row) => row.kind === "broadcast"),
        this.broadcastQueue,
        BROADCAST_JOB,
      );
      await this.dispatchPage(
        due.filter((row) => row.kind !== "broadcast"),
        this.mailQueue,
        MAIL_JOB,
      );
      if (due.length < BATCH_SIZE) return;
      after = due[due.length - 1];
    }
  }

  private async dispatchPage(
    rows: { id: string }[],
    queue: Queue<NotificationMailJob> | undefined,
    name: string,
  ): Promise<void> {
    if (rows.length === 0) return;
    if (queue) {
      await queue.addBulk(
        rows.map(({ id }) => ({
          name,
          data: { deliveryId: id },
          opts: { jobId: id, removeOnComplete: true, removeOnFail: true },
        })),
      );
      return;
    }
    if (queuesEnabled)
      throw new Error(`Notification queue unavailable for ${name}`);
    for (const { id } of rows) await this.deliver(id);
  }

  async deliver(id: string): Promise<void> {
    if (!this.mailer.enabled && env.NODE_ENV !== "test") return;
    const started = Date.now();
    const recorded = await this.prisma.$transaction(
      async (tx) => {
        // Account deletion locks the user before deleting their outbox rows.
        // Use the same lock order and hold eligibility stable through SMTP.
        const [broadcastRecipient] = await tx.$queryRaw<{ id: string }[]>`
          SELECT recipient.id
          FROM "NotificationMail" AS mail
          JOIN "User" AS recipient ON recipient.id = mail."userId"
          WHERE mail.id = ${id} AND mail.kind = 'broadcast'
            AND mail."finishedAt" IS NULL AND mail."nextAttemptAt" <= NOW()
            AND recipient."disabledAt" IS NULL
            AND recipient.email = mail.message->>'to'
          FOR SHARE OF recipient
        `;
        // Only one worker can send a row, even if a queue is reset during a send.
        const [row] = await tx.$queryRaw<NotificationMail[]>`
        SELECT * FROM "NotificationMail"
        WHERE id = ${id} AND "finishedAt" IS NULL AND "nextAttemptAt" <= NOW()
        FOR UPDATE SKIP LOCKED
      `;
        if (!row) return;
        const queue =
          row.kind === "broadcast" ? QUEUE_NAMES.broadcast : QUEUE_NAMES.mail;
        const trace = {
          ...persistedJobTrace(queue, row.id),
          ...(row.requestId ? { requestId: row.requestId } : {}),
        };
        recordJob(this.journal, queue, trace, "job_started");

        const eligible =
          row.kind === "broadcast"
            ? row.userId === null || broadcastRecipient?.id === row.userId
            : await this.eligible(tx, row);
        // An ineligible invitation was not sent: delete the row instead of
        // leaving a finished tombstone, so a later legitimate re-stage of the
        // same identity can deliver. Only an actual SMTP-accepted row dedupes.
        if (row.kind === "invitation" && !eligible) {
          await tx.notificationMail.delete({ where: { id } });
          return { queue, trace, code: "job_skipped" as const };
        }
        let failedAttempts = row.attempts;
        let terminalFailure = false;
        if (eligible) {
          try {
            const accepted = await this.mailer.send(
              row.message as unknown as SentEmail,
              `<${id}@janosik>`,
            );
            if (!accepted)
              return { queue, trace, code: "job_skipped" as const };
          } catch (error) {
            failedAttempts += 1;
            const code = smtpReplyCode(error);
            terminalFailure =
              (code !== undefined && code >= 500 && code < 600) ||
              failedAttempts >= MAX_NOTIFICATION_ATTEMPTS;
            if (terminalFailure) {
              this.logger.error({
                event: "notification_delivery_failed",
                attempts: failedAttempts,
                status: code,
              });
            } else {
              const delay = Math.min(
                MAX_RETRY_DELAY_MS,
                RETRY_DELAY_MS * 2 ** (failedAttempts - 1),
              );
              await tx.notificationMail.update({
                where: { id },
                data: {
                  attempts: failedAttempts,
                  nextAttemptAt: new Date(Date.now() + delay),
                },
              });
              this.logger.warn({
                event: "notification_delivery_retry",
                attempts: failedAttempts,
                status: code,
              });
              return { queue, trace, code: "job_retry" as const };
            }
          }
        }
        // A terminal invitation failure (550 or exhausted retries) was not
        // accepted by SMTP. Delete it rather than finishing it, so a later
        // legitimate resend of the same identity creates and delivers a fresh
        // letter; only an accepted row may dedupe.
        if (row.kind === "invitation" && terminalFailure) {
          await tx.notificationMail.delete({ where: { id } });
          return { queue, trace, code: "job_failed" as const };
        }
        const finishedAt = new Date();
        const delivered = eligible && !terminalFailure;
        if (row.kind === "attention" && delivered) {
          await tx.attentionNotification.updateMany({
            where: { attentionMailId: id, emailedAt: null },
            data: { emailedAt: finishedAt },
          });
        }
        // A terminal digest keeps its reservations until attention retention
        // removes them; otherwise the next run would retry the same events.
        if (row.kind === "digest" && !terminalFailure) {
          await tx.attentionNotification.updateMany({
            where: { digestMailId: id, digestedAt: null },
            data: {
              digestMailId: null,
              ...(delivered ? { digestedAt: finishedAt } : {}),
            },
          });
        }
        await tx.notificationMail.update({
          where: { id },
          data: {
            finishedAt,
            ...(terminalFailure
              ? { failedAt: finishedAt, attempts: failedAttempts }
              : {}),
            message: Prisma.DbNull,
            userId: null,
            requestId: null,
            boardIds: [],
          },
        });
        return {
          queue,
          trace,
          code: terminalFailure
            ? ("job_failed" as const)
            : delivered
              ? ("job_completed" as const)
              : ("job_skipped" as const),
        };
      },
      { timeout: 45_000 },
    );
    if (recorded)
      recordJob(
        this.journal,
        recorded.queue,
        recorded.trace,
        recorded.code,
        Date.now() - started,
      );
  }

  private async eligible(
    tx: Prisma.TransactionClient,
    row: NotificationMail,
  ): Promise<boolean> {
    if (row.userId === null) return true;
    const user = await tx.user.findUnique({
      where: { id: row.userId },
      select: {
        disabledAt: true,
        email: true,
        emailVerifiedAt: true,
        notifyAttention: true,
        notifyMentions: true,
        notifyDigest: true,
      },
    });
    if (
      !user ||
      user.disabledAt ||
      user.email !== (row.message as unknown as SentEmail).to
    )
      return false;
    if (row.kind === "invitation") {
      // INBOX-10: an invitation letter is transactional. It follows no
      // preference (`notifyAttention`/`notifyDigest`/`notifyMentions`) and
      // requires no current membership — only the verified account that owns
      // the mailbox, and a still-pending, unexpired invitation. A letter
      // queued before accept/decline is dropped here as well as cancelled
      // in the accept/decline transaction.
      if (user.emailVerifiedAt === null || row.boardIds.length !== 1) {
        return false;
      }
      const pending = await tx.boardMember.findFirst({
        where: {
          boardId: row.boardIds[0],
          userId: row.userId,
          acceptedAt: null,
          board: { deletedAt: null },
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        select: { id: true, role: true, expiresAt: true },
      });
      // A role/expiry edit stages a new outbox identity and cancels the old
      // pending one. This recomputation is the final guard: an older queued
      // row must not send stale copy even if the cancellation raced.
      return (
        pending !== null &&
        row.id === invitationMailId(pending.id, pending.role, pending.expiresAt)
      );
    }
    let enabled: boolean;
    if (row.kind === "attention") {
      // INBOX-08: mention letters follow notifyMentions even when the
      // preference changed after the letter was staged. The linked in-app row
      // also proves the event was not withdrawn (comment removed/edited).
      const notification = await tx.attentionNotification.findFirst({
        where: { attentionMailId: row.id },
        select: { type: true },
      });
      if (notification === null) return false;
      enabled =
        notification.type === "comment.mention"
          ? user.notifyMentions
          : user.notifyAttention;
    } else {
      enabled = user.notifyDigest;
    }
    if (!enabled) return false;
    if (row.boardIds.length === 0) return true;
    return (
      (await tx.boardMember.count({
        where: {
          boardId: { in: row.boardIds },
          userId: row.userId,
          board: { deletedAt: null },
          ...activeMembershipWhere(new Date()),
        },
      })) === row.boardIds.length
    );
  }
}

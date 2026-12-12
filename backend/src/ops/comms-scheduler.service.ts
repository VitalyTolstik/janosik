import { JournalService } from "@/common/journal.service";
import { execution } from "@/common/journal-runtime";
import {
  persistedJobTrace,
  runJob,
  jobTarget,
  recordJob,
} from "./queue-journal";
import { randomUUID } from "node:crypto";
import {
  Injectable,
  Logger,
  Optional,
  type OnModuleInit,
  type OnModuleDestroy,
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import {
  ATTENTION_NOTIFICATION_TYPES,
  type AttentionNotificationType,
} from "@janosik/shared";
import { env } from "@/config/env";
import { PrismaService } from "@/common/prisma/prisma.service";
import { activeMembershipWhere } from "@/common/membership";
import { privateCardUrl } from "@/common/private-card-url";
import {
  NotificationDeliveryService,
  notificationMailId,
} from "@/mailer/notification-delivery.service";
import type { MailLocale } from "@/mailer/mail.types";
import { ReconcileLoop } from "./reconcile-loop";
import {
  reconcileScheduler,
  SCHEDULE_RECONCILE_MS,
} from "./recurring-schedule";
import { escapeHtml, type DigestAttentionCount } from "@/mailer/templates";
import { EmailTemplateService } from "./email-template.service";
import { OpsSettingsService } from "./ops-settings.service";
import { QUEUE_NAMES, redisQueueStats, type QueueStats } from "./queue-core";

/**
 * TASK-72 — scheduled communications. A BullMQ **Job Scheduler** drives two
 * recurring jobs: a periodic **digest** (what changed on each board since the
 * last run) and **due reminders** (cards whose `dueDate` is within the lead
 * window). Recipients are accepted, non-disabled members who did not opt out
 * (`User.notifyDigest`); each letter is fanned out through the `mail` queue.
 * Cadence is configured from the Ops panel; without Redis a plain unref'd
 * timer stands in (skipped in tests).
 */
export const COMMS_QUEUE = QUEUE_NAMES.comms;
export const COMMS_JOB = "run";
/** setTimeout caps at 2^31-1 ms; cadences beyond it are chunked (TASK-83). */
const MAX_TIMER_MS = 2_147_483_647;
/** How many cards a due letter lists before “and N more”. */
const DUE_REMINDER_LIST_LIMIT = 10;
export const DIGEST_SCHEDULER_ID = "comms-digest";
export const REMINDERS_SCHEDULER_ID = "comms-reminders";

export type CommsJobKind = "digest" | "due-reminders";

export interface CommsJob {
  kind: CommsJobKind;
}

@Injectable()
export class CommsSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CommsSchedulerService.name);
  private readonly schedules = new ReconcileLoop(
    this.logger,
    () => this.applySchedule(),
    "comms",
  );
  private readonly timers = new Map<
    CommsJobKind,
    { interval: number; handle: NodeJS.Timeout }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly ops: OpsSettingsService,
    private readonly delivery: NotificationDeliveryService,
    private readonly templates: EmailTemplateService,
    @Optional()
    @InjectQueue(COMMS_QUEUE)
    private readonly queue?: Queue<CommsJob>,
    @Optional() private readonly journal?: JournalService,
  ) {}

  get usingRedis(): boolean {
    return this.queue !== undefined;
  }

  onModuleInit(): void {
    this.schedules.start(SCHEDULE_RECONCILE_MS);
  }

  async onModuleDestroy(): Promise<void> {
    await this.schedules.stop();
    for (const { handle } of this.timers.values()) clearTimeout(handle);
    this.timers.clear();
  }

  refreshSchedule(): void {
    void this.schedules.refresh();
  }

  /** (Re)installs both recurring jobs from the configured cadence. */
  async applySchedule(): Promise<void> {
    const digest = (await this.ops.digestIntervalHours()) ?? 0;
    const lead = (await this.ops.reminderLeadHours()) ?? 0;
    if (this.queue) {
      await Promise.all([
        reconcileScheduler<CommsJob>(
          this.queue,
          DIGEST_SCHEDULER_ID,
          digest * 3_600_000,
          {
            name: COMMS_JOB,
            data: { kind: "digest" },
          },
        ),
        reconcileScheduler<CommsJob>(
          this.queue,
          REMINDERS_SCHEDULER_ID,
          lead * 3_600_000,
          {
            name: COMMS_JOB,
            data: { kind: "due-reminders" },
          },
        ),
      ]);
      return;
    }
    if (env.NODE_ENV === "test") return;
    this.reconcileTimer("digest", digest * 3_600_000);
    this.reconcileTimer("due-reminders", lead * 3_600_000);
  }

  private reconcileTimer(kind: CommsJobKind, interval: number): void {
    const current = this.timers.get(kind);
    if (current?.interval === interval) return;
    if (current) clearTimeout(current.handle);
    if (interval <= 0) {
      this.timers.delete(kind);
      return;
    }

    // Keep the next tick intact across successful settings reads. Chunk
    // large intervals because setTimeout caps delays at 2^31-1 ms.
    const arm = (remaining: number): void => {
      const handle = setTimeout(
        () => {
          if (remaining > MAX_TIMER_MS) {
            arm(remaining - MAX_TIMER_MS);
            return;
          }
          void this.run(kind).catch(() => {
            this.logger.warn({ event: "comms_tick_failed", kind });
          });
          arm(interval);
        },
        Math.min(remaining, MAX_TIMER_MS),
      );
      handle.unref();
      this.timers.set(kind, { interval, handle });
    };
    arm(interval);
  }

  /** Runs one comms job (worker entry point + inline fallback). */
  async run(
    kind: CommsJobKind,
    runId: string = randomUUID(),
    worker?: {
      attemptsMade: number;
      opts: { attempts?: number };
      timestamp: number;
    },
  ): Promise<{ sent: number }> {
    const attempt = (worker?.attemptsMade ?? 0) + 1;
    const maxAttempts = worker?.opts.attempts ?? 1;
    const trace = {
      ...persistedJobTrace(COMMS_QUEUE, runId),
      queuedAt: worker?.timestamp ?? Date.now(),
      context: {
        backend: worker ? ("redis" as const) : ("memory" as const),
        trigger: "scheduler" as const,
        attempt,
        maxAttempts,
        job: kind,
      },
    };
    if (attempt === 1)
      recordJob(this.journal, COMMS_QUEUE, trace, "job_queued");
    return runJob(
      this.journal,
      COMMS_QUEUE,
      trace,
      async () => {
        const sent =
          kind === "digest"
            ? await this.sendDigests(runId)
            : await this.sendReminders();
        if (sent > 0) void this.delivery.kick();
        this.logger.log(`comms ${kind}: ${sent} letter(s) queued`);
        return { sent };
      },
      attempt < maxAttempts,
      (result) => (result.sent ? "job_completed" : "job_skipped"),
    );
  }

  /** Per-board summary of activity and undigested attention since the window. */
  private async sendDigests(runId: string): Promise<number> {
    const hours = (await this.ops.digestIntervalHours()) ?? 0;
    if (hours <= 0) return 0;
    const now = new Date();
    const since = new Date(now.getTime() - hours * 3_600_000);
    // Unreserved attention survives a missed schedule. Staged rows belong to
    // their durable letter until the worker delivers or cancels it.
    const attentionRows = await this.prisma.attentionNotification.findMany({
      where: {
        boardId: { not: null },
        digestedAt: null,
        digestMailId: null,
      },
      select: { id: true, userId: true, boardId: true, type: true },
    });
    const attentionBoardIds = [
      ...new Set(
        attentionRows
          .map((row) => row.boardId)
          .filter((boardId): boardId is string => boardId !== null),
      ),
    ];
    const boards = await this.prisma.board.findMany({
      where: {
        deletedAt: null,
        OR: [
          { activity: { some: { createdAt: { gte: since } } } },
          ...(attentionBoardIds.length > 0
            ? [{ id: { in: attentionBoardIds } }]
            : []),
        ],
      },
      select: {
        id: true,
        title: true,
        members: {
          where: activeMembershipWhere(now),
          select: {
            user: {
              select: {
                id: true,
                email: true,
                notifyDigest: true,
                locale: true,
                disabledAt: true,
              },
            },
          },
        },
        _count: {
          select: {
            activity: { where: { createdAt: { gte: since } } },
          },
        },
      },
    });
    let sent = 0;
    for (const board of boards) {
      const changes = board._count.activity;
      const memberIds = new Set(board.members.map((member) => member.user.id));
      const boardAttention = attentionRows.filter(
        (row) => row.boardId === board.id && memberIds.has(row.userId),
      );
      if (changes === 0 && boardAttention.length === 0) continue;
      for (const member of board.members) {
        const user = member.user;
        if (!user.notifyDigest || user.disabledAt !== null) continue;
        const mine = boardAttention.filter((row) => row.userId === user.id);
        // A board with content changes still goes to every member (existing
        // TASK-72 behaviour). With no changes, only members who actually have
        // an attention event get a letter — no empty "0 changes" digest.
        if (changes === 0 && mine.length === 0) continue;
        const locale = user.locale === "ru" ? "ru" : "en";
        const message = await this.templates.digestEmail(
          board.title,
          changes,
          hours,
          locale,
          digestCounts(mine),
        );
        const id = notificationMailId("digest", runId, board.id, user.id);
        try {
          await this.prisma.$transaction(async (tx) => {
            const inserted = await tx.notificationMail.createMany({
              data: [
                {
                  id,
                  kind: "digest",
                  requestId: execution.getStore()?.requestId,
                  userId: user.id,
                  boardIds: [board.id],
                  message: { to: user.email, ...message },
                },
              ],
              skipDuplicates: true,
            });
            if (inserted.count === 0) throw new ConcurrentMailReservation();
            if (mine.length > 0) {
              const reserved = await tx.attentionNotification.updateMany({
                where: {
                  id: { in: mine.map((row) => row.id) },
                  digestedAt: null,
                  digestMailId: null,
                },
                data: { digestMailId: id },
              });
              if (reserved.count !== mine.length)
                throw new ConcurrentMailReservation();
            }
          });
          jobTarget(
            { kind: "email", id, role: "returned" },
            { kind: "board", id: board.id, role: "scope" },
            { kind: "user", id: user.id, role: "target" },
          );
          sent += 1;
        } catch (error) {
          if (!(error instanceof ConcurrentMailReservation)) throw error;
        }
      }
    }
    return sent;
  }

  /** One letter per assignee listing cards due within the lead window. */
  private async sendReminders(): Promise<number> {
    const lead = (await this.ops.reminderLeadHours()) ?? 0;
    if (lead <= 0) return 0;
    const now = new Date();
    const until = new Date(now.getTime() + lead * 3_600_000);
    const cards = await this.prisma.card.findMany({
      where: {
        deletedAt: null,
        archivedAt: null,
        dueDate: { gte: now, lte: until },
        assigneeId: { not: null },
      },
      select: {
        id: true,
        title: true,
        issueKey: true,
        dueDate: true,
        column: {
          select: {
            boardId: true,
            board: { select: { title: true } },
          },
        },
        assignee: {
          select: {
            id: true,
            email: true,
            notifyDigest: true,
            locale: true,
            disabledAt: true,
          },
        },
      },
    });
    // B5 (TASK-147): only an *active* member may be reminded. A removed or
    // expired assignee still holds the card's `assigneeId`, so the address is
    // resolved against current membership in one batched query, not per card.
    const memberKeys = await this.activeMemberKeys(cards, now);
    const byUser = new Map<
      string,
      {
        email: string;
        locale: MailLocale;
        items: Array<{
          cardId: string;
          issueKey?: string | null;
          title: string;
          board: string;
          boardId: string;
          due: Date;
        }>;
      }
    >();
    for (const card of cards) {
      const assignee = card.assignee;
      if (!assignee || !assignee.notifyDigest || assignee.disabledAt !== null) {
        continue;
      }
      if (!card.dueDate) continue;
      if (!memberKeys.has(`${card.column.boardId}:${assignee.id}`)) continue;
      const entry = byUser.get(assignee.id) ?? {
        email: assignee.email,
        locale: assignee.locale === "ru" ? "ru" : "en",
        items: [],
      };
      entry.items.push({
        cardId: card.id,
        issueKey: card.issueKey,
        title: card.title,
        board: card.column.board.title,
        boardId: card.column.boardId,
        due: card.dueDate,
      });
      byUser.set(assignee.id, entry);
    }
    let sent = 0;
    for (const [userId, { email, locale, items }] of byUser.entries()) {
      // Persistent dedupe (TASK-83): never remind the same (card, user,
      // dueDate) twice, even across a restart or an overlapping run. A
      // rescheduled card has a new dueDate, so it re-arms naturally.
      const already = await this.prisma.reminderSent.findMany({
        where: { userId, cardId: { in: items.map((item) => item.cardId) } },
        select: { cardId: true, dueDate: true },
      });
      const reminded = new Set(
        already.map((row) => `${row.cardId}:${row.dueDate.getTime()}`),
      );
      const fresh = items.filter(
        (item) => !reminded.has(`${item.cardId}:${item.due.getTime()}`),
      );
      if (fresh.length === 0) continue;
      // A grouped letter must read chronologically even when the database
      // returned the cards in another order.
      fresh.sort((left, right) => left.due.getTime() - right.due.getTime());
      const date = new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
      });
      const tasksHtml = dueReminderTasks(fresh, locale, date);
      const message = await this.templates.dueReminderEmail(
        fresh.length,
        tasksHtml,
        locale,
      );
      const keys = fresh
        .map((item) => `${item.cardId}:${item.due.toISOString()}`)
        .sort();
      try {
        await this.prisma.$transaction(async (tx) => {
          const reserved = await tx.reminderSent.createMany({
            data: fresh.map((item) => ({
              cardId: item.cardId,
              userId,
              dueDate: item.due,
            })),
            skipDuplicates: true,
          });
          if (reserved.count !== fresh.length)
            throw new ConcurrentMailReservation();
          await tx.notificationMail.create({
            data: {
              id: notificationMailId("reminder", userId, ...keys),
              kind: "reminder",
              requestId: execution.getStore()?.requestId,
              userId,
              boardIds: [...new Set(fresh.map((item) => item.boardId))],
              message: { to: email, ...message },
            },
          });
        });
        jobTarget(
          {
            kind: "email",
            id: notificationMailId("reminder", userId, ...keys),
            role: "returned",
          },
          { kind: "user", id: userId, role: "target" },
        );
        for (const item of fresh)
          jobTarget({
            kind: "card",
            id: item.cardId,
            role: "target",
            boardId: item.boardId,
            key: item.issueKey ?? undefined,
          });
        sent += 1;
      } catch (error) {
        if (!(error instanceof ConcurrentMailReservation)) throw error;
      }
    }
    return sent;
  }

  /**
   * The `boardId:userId` pairs among `cards` that are still active members
   * (TASK-147, B5). One batched query for the whole due-reminder run; the
   * result is a Set so the per-card loop is O(1).
   */
  private async activeMemberKeys(
    cards: Array<{
      column: { boardId: string };
      assignee: { id: string } | null;
    }>,
    now: Date,
  ): Promise<Set<string>> {
    const boardIds = new Set<string>();
    const userIds = new Set<string>();
    for (const card of cards) {
      if (!card.assignee) continue;
      boardIds.add(card.column.boardId);
      userIds.add(card.assignee.id);
    }
    if (boardIds.size === 0 || userIds.size === 0) return new Set();
    const members = await this.prisma.boardMember.findMany({
      where: {
        boardId: { in: [...boardIds] },
        userId: { in: [...userIds] },
        ...activeMembershipWhere(now),
      },
      select: { boardId: true, userId: true },
    });
    return new Set(members.map((m) => `${m.boardId}:${m.userId}`));
  }

  async stats(): Promise<QueueStats> {
    if (this.queue) return redisQueueStats(this.queue);
    return { pending: 0, processed: 0, failed: 0, backend: "memory" };
  }
}

/** Absolute, escaped card links for a due letter; the list stays bounded. */
function dueReminderTasks(
  items: ReadonlyArray<{
    cardId: string;
    issueKey?: string | null;
    title: string;
    board: string;
    boardId: string;
    due: Date;
  }>,
  locale: MailLocale,
  date: Intl.DateTimeFormat,
): string {
  const dueLabel = locale === "ru" ? "срок" : "due";
  const shown = items.slice(0, DUE_REMINDER_LIST_LIMIT);
  const rows = shown.map((item) => {
    const href = escapeHtml(
      privateCardUrl(item.boardId, item.cardId, item.issueKey),
    );
    const label = [item.issueKey, item.title].filter(Boolean).join(" · ");
    return `<li><a href="${href}"><strong>${escapeHtml(label)}</strong></a> (${escapeHtml(item.board)}) — ${dueLabel} ${date.format(item.due)} UTC</li>`;
  });
  const more = items.length - shown.length;
  if (more > 0) {
    rows.push(
      `<li>${escapeHtml(locale === "ru" ? `и ещё ${more}` : `and ${more} more`)}</li>`,
    );
  }
  return rows.join("");
}

class ConcurrentMailReservation extends Error {}

const KNOWN_ATTENTION_TYPES = new Set<string>(ATTENTION_NOTIFICATION_TYPES);

/** Group undigested attention rows into the template's count list. */
function digestCounts(rows: Array<{ type: string }>): DigestAttentionCount[] {
  const counts = new Map<AttentionNotificationType, number>();
  for (const row of rows) {
    if (!KNOWN_ATTENTION_TYPES.has(row.type)) continue;
    const type = row.type as AttentionNotificationType;
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return [...counts.entries()].map(([type, count]) => ({ type, count }));
}

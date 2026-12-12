import { JournalService } from "@/common/journal.service";
import { persistedJobTrace, runJob } from "./queue-journal";
import { Injectable, Optional } from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { PrismaService } from "@/common/prisma/prisma.service";
import { MailerService } from "@/mailer/mailer.service";
import type { SentEmail } from "@/mailer/mail.types";
import { QUEUE_NAMES, redisQueueStats, type QueueStats } from "./queue-core";

export const BROADCAST_QUEUE = QUEUE_NAMES.broadcast;
export const BROADCAST_JOB = "broadcast";

/** Payload retained for jobs queued before the durable outbox migration. */
export type BroadcastJob = SentEmail;

@Injectable()
export class BroadcastQueueService {
  constructor(
    private readonly mailer: MailerService,
    private readonly prisma: PrismaService,
    @Optional()
    @InjectQueue(BROADCAST_QUEUE)
    private readonly queue?: Queue,
    @Optional() private readonly journal?: JournalService,
  ) {}

  async deliver(
    job: BroadcastJob,
    id?: string,
    worker?: {
      attemptsMade: number;
      opts: { attempts?: number };
      timestamp: number;
    },
  ): Promise<{ sent: number }> {
    const attempt = (worker?.attemptsMade ?? 0) + 1;
    const maxAttempts = worker?.opts.attempts ?? 1;
    return runJob(
      this.journal,
      BROADCAST_QUEUE,
      {
        ...persistedJobTrace(BROADCAST_QUEUE, id),
        queuedAt: worker?.timestamp,
        context: {
          backend: worker ? "redis" : undefined,
          trigger: "legacy",
          attempt,
          maxAttempts,
        },
      },
      async () => {
        const sent = await this.mailer.send(job);
        return { sent: sent ? 1 : 0 };
      },
      attempt < maxAttempts,
      (result) => (result.sent ? "job_completed" : "job_skipped"),
    );
  }

  async stats(): Promise<QueueStats> {
    const redis = this.queue ? await redisQueueStats(this.queue) : undefined;
    const [pending, processed, failed] = await Promise.all([
      this.prisma.notificationMail.count({
        where: { kind: "broadcast", finishedAt: null },
      }),
      this.prisma.notificationMail.count({
        where: { kind: "broadcast", finishedAt: { not: null }, failedAt: null },
      }),
      this.prisma.notificationMail.count({
        where: {
          kind: "broadcast",
          OR: [
            { finishedAt: null, attempts: { gt: 0 } },
            { failedAt: { not: null } },
          ],
        },
      }),
    ]);
    return {
      pending: Math.max(pending, redis?.pending ?? 0),
      processed: processed + (redis?.processed ?? 0),
      failed: failed + (redis?.failed ?? 0),
      backend: redis?.backend ?? "memory",
    };
  }
}

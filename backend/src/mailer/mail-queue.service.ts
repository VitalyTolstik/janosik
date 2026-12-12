import { JournalService } from "@/common/journal.service";
import {
  jobTrace,
  enqueueJob,
  runJob,
  type JobTrace,
} from "@/ops/queue-journal";
import { Injectable, Logger, Optional } from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import {
  DEFAULT_JOB_OPTIONS,
  QUEUE_NAMES,
  redisQueueStats,
  type QueueStats,
} from "@/ops/queue-core";
import { MailerService } from "./mailer.service";

/**
 * TASK-67 — transactional mail through the `mail` queue. Verification codes,
 * email-change notices and one-off letters are enqueued instead of sent
 * inline, so a slow or failing SMTP transport no longer fails the request
 * that triggered the mail (register/resend/change return immediately). On
 * Redis the job retries with backoff; without Redis it drains in-process
 * right away, which is also what keeps the e2e `outbox` populated before the
 * request returns (tests never need a container).
 */
export const MAIL_QUEUE = QUEUE_NAMES.mail;
export const MAIL_JOB = "send";

export interface MailJob {
  trace?: JobTrace;
  to: string;
  subject: string;
  text: string;
  html: string;
}

@Injectable()
export class MailQueueService {
  private readonly logger = new Logger(MailQueueService.name);
  private readonly pending: MailJob[] = [];
  private draining = false;
  private processed = 0;
  private failed = 0;

  constructor(
    private readonly mailer: MailerService,
    @Optional()
    @InjectQueue(MAIL_QUEUE)
    private readonly queue?: Queue<MailJob>,
    @Optional() private readonly journal?: JournalService,
  ) {}

  get usingRedis(): boolean {
    return this.queue !== undefined;
  }

  /** Queue one letter; resolves once accepted (not delivered). */
  async enqueue(job: MailJob): Promise<void> {
    const trace = jobTrace();
    job = { ...job, trace };
    if (this.queue) {
      try {
        await this.queue.add(MAIL_JOB, job, DEFAULT_JOB_OPTIONS);
        enqueueJob(this.journal, MAIL_QUEUE, trace, "redis");
        return;
      } catch {
        enqueueJob(this.journal, MAIL_QUEUE, trace, "fallback", "job_fallback");
        this.logger.warn({ event: "mail_queue_fallback" });
      }
    }
    this.pending.push(job);
    enqueueJob(
      this.journal,
      MAIL_QUEUE,
      trace,
      trace.context?.backend ?? "memory",
    );
    await this.drain();
  }

  /** Delivers one letter through the live transport (worker + fallback). */
  async deliver(job: MailJob): Promise<boolean> {
    try {
      const { to, subject, text, html } = job;
      const sent = await this.mailer.send({ to, subject, text, html });
      this.processed += 1;
      return sent;
    } catch (error) {
      this.failed += 1;
      throw error;
    }
  }

  async stats(): Promise<QueueStats> {
    if (this.queue) return redisQueueStats(this.queue);
    return {
      pending: this.pending.length,
      processed: this.processed,
      failed: this.failed,
      backend: "memory",
    };
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.length > 0) {
        const job = this.pending.shift();
        if (!job) continue;
        try {
          await runJob(
            this.journal,
            MAIL_QUEUE,
            job.trace ?? jobTrace(),
            () => this.deliver(job),
            false,
            (sent) => (sent ? "job_completed" : "job_skipped"),
          );
        } catch {
          // Best-effort in log/self-host mode: a failed letter must not fail
          // the caller. In Redis mode the worker owns retries instead.
          this.logger.warn({ event: "mail_queue_delivery_failed" });
        }
      }
    } finally {
      this.draining = false;
    }
  }
}

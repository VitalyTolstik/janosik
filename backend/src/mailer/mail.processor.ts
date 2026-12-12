import { Optional } from "@nestjs/common";
import { JournalService } from "@/common/journal.service";
import { runQueuedJob } from "@/ops/queue-journal";
import { Processor, WorkerHost } from "@nestjs/bullmq";
import type { Job } from "bullmq";
import {
  NotificationDeliveryService,
  type NotificationMailJob,
} from "@/mailer/notification-delivery.service";
import {
  MAIL_QUEUE,
  MailQueueService,
  type MailJob,
} from "./mail-queue.service";

/**
 * BullMQ worker for transactional mail (TASK-67) — registered only when
 * `REDIS_URL` is set. Delegates to the shared `deliver()`, the same code the
 * in-process fallback runs, so log-mode/`outbox` behave identically.
 */
@Processor(MAIL_QUEUE)
export class MailProcessor extends WorkerHost {
  constructor(
    private readonly notifications: NotificationDeliveryService,
    private readonly mail: MailQueueService,
    @Optional() private readonly journal?: JournalService,
  ) {
    super();
  }

  async process(job: Job<MailJob | NotificationMailJob>): Promise<unknown> {
    if ("deliveryId" in job.data) {
      return this.notifications.deliver(job.data.deliveryId, "mail", "redis");
    }
    return runQueuedJob(
      this.journal,
      MAIL_QUEUE,
      job,
      () => this.mail.deliver(job.data as MailJob),
      (sent) => (sent ? "job_completed" : "job_skipped"),
    );
  }
}

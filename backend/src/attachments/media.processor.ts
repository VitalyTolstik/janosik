import { Optional } from "@nestjs/common";
import { JournalService } from "@/common/journal.service";
import { runQueuedJob } from "@/ops/queue-journal";
import { Processor, WorkerHost } from "@nestjs/bullmq";
import type { Job } from "bullmq";
import { MEDIA_QUEUE, MediaService, type MediaJob } from "./media.service";

/**
 * BullMQ worker for media derivatives (TASK-70) — registered only when
 * `REDIS_URL` is set. Delegates to the shared `process()`, the same code the
 * in-process fallback runs.
 */
@Processor(MEDIA_QUEUE)
export class MediaProcessor extends WorkerHost {
  constructor(
    private readonly media: MediaService,
    @Optional() private readonly journal?: JournalService,
  ) {
    super();
  }

  async process(job: Job<MediaJob>): Promise<unknown> {
    await runQueuedJob(
      this.journal,
      MEDIA_QUEUE,
      job,
      () =>
        this.media.process(job.data.attachmentId, {
          attemptsMade: job.attemptsMade,
          attempts: job.opts.attempts ?? 1,
        }),
      (outcome) => outcome,
    );
    return { attachmentId: job.data.attachmentId };
  }
}

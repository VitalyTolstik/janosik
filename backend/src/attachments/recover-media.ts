import type { Job } from "bullmq";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { WritePolicyDenied } from "@/common/write-policy";
import type { JobOutcome } from "@/ops/queue-journal";

type RecoveryQueue = {
  getJob(id: string): Promise<Pick<Job, "getState" | "retry"> | undefined>;
};

/** Each queue owns its attempts. A preview refusal must not block transcoding. */
export class MediaAttempts {
  private readonly running = new Set<string>();
  private readonly denied = new Set<string>();

  constructor(
    private readonly status: "derivativeStatus" | "transcodeStatus",
  ) {}

  async run(id: string, work: () => Promise<JobOutcome>): Promise<JobOutcome> {
    if (this.running.has(id) || this.denied.has(id)) return "job_skipped";
    this.running.add(id);
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof WritePolicyDenied)) throw error;
      // The write rolled back. Leave a competing worker's result untouched
      // and suppress retries of this reservation until restart.
      this.denied.add(id);
      return "job_skipped";
    } finally {
      this.running.delete(id);
    }
  }

  async recover(
    prisma: PrismaService,
    cutoff: Date | undefined,
    queue: RecoveryQueue | undefined,
    available: (id: string) => boolean,
    enqueue: (id: string) => void,
  ): Promise<void> {
    // Include recent refusals solely to prune ids no longer pending. Only
    // retire entries observed before the query, as another job can finish
    // while this scan is in flight.
    const denied = [...this.denied];
    const age = cutoff ? { createdAt: { lte: cutoff } } : {};
    const rows = await prisma.attachment.findMany({
      where: {
        deletedAt: null,
        [this.status]: "pending",
        ...(cutoff && denied.length > 0
          ? { OR: [age, { id: { in: denied } }] }
          : age),
      },
      select: { id: true },
    });
    if (denied.length > 0) {
      const pending = new Set(rows.map(({ id }) => id));
      for (const id of denied) if (!pending.has(id)) this.denied.delete(id);
    }
    await recoverMedia(
      rows,
      queue,
      enqueue,
      (id) => available(id) && !this.running.has(id) && !this.denied.has(id),
    );
  }
}

/**
 * BullMQ retains terminal jobs for diagnostics. Re-adding their deterministic
 * id silently returns the old job, so a still-pending database row needs an
 * explicit retry. The board transaction fences concurrent recovery attempts.
 */
export async function recoverMedia(
  pending: readonly { id: string }[],
  queue: RecoveryQueue | undefined,
  enqueue: (id: string) => void,
  available: (id: string) => boolean,
): Promise<void> {
  for (const { id } of pending) {
    if (!available(id)) continue;
    if (queue) {
      try {
        const job = await queue.getJob(id);
        const state = await job?.getState();
        if (job && (state === "completed" || state === "failed")) {
          if (!available(id)) continue;
          await job.retry(state, { resetAttemptsMade: true });
          continue;
        }
        if (job && state !== "unknown") continue;
      } catch {
        // A concurrent retry/eviction or an offline queue goes through the
        // normal enqueue path, which also handles the local fallback.
      }
    }
    if (available(id)) enqueue(id);
  }
}

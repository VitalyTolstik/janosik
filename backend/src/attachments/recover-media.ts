import type { Job } from "bullmq";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { WritePolicyDenied } from "@/common/write-policy";
import type { JobOutcome } from "@/ops/queue-journal";

type RecoveryQueue = {
  getJob(id: string): Promise<Pick<Job, "getState" | "retry"> | undefined>;
};

// Reuse the recovery sweep. A persistent refusal should not run ffmpeg every five minutes.
const REFUSAL_BACKOFF_MINUTES = [5, 15, 30, 60];

/** Each queue owns its attempts. A preview refusal must not block transcoding. */
export class MediaAttempts {
  private readonly running = new Set<string>();
  private readonly denied = new Map<
    string,
    { failures: number; retryAt: number }
  >();

  constructor(
    private readonly status: "derivativeStatus" | "transcodeStatus",
  ) {}

  private blocked(id: string): boolean {
    return (
      this.running.has(id) || (this.denied.get(id)?.retryAt ?? 0) > Date.now()
    );
  }

  async run(id: string, work: () => Promise<JobOutcome>): Promise<JobOutcome> {
    if (this.blocked(id)) return "job_skipped";
    this.running.add(id);
    try {
      const outcome = await work();
      this.denied.delete(id);
      return outcome;
    } catch (error) {
      if (!(error instanceof WritePolicyDenied)) throw error;
      // The transaction rolled back. Leave the source and any competing
      // worker's result untouched until recovery rechecks the pending row.
      const failures = this.denied.get(id)?.failures ?? 0;
      const step = Math.min(failures, REFUSAL_BACKOFF_MINUTES.length - 1);
      const response = error.getResponse();
      const retryAfter =
        typeof response === "object" &&
        "retryAfter" in response &&
        typeof response.retryAfter === "number"
          ? response.retryAfter
          : 0;
      const seconds = Math.max(REFUSAL_BACKOFF_MINUTES[step] * 60, retryAfter);
      this.denied.set(id, {
        failures: failures + 1,
        retryAt: Date.now() + seconds * 1000,
      });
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
    const denied = new Map(this.denied);
    const age = cutoff ? { createdAt: { lte: cutoff } } : {};
    const rows = await prisma.attachment.findMany({
      where: {
        deletedAt: null,
        [this.status]: "pending",
        ...(cutoff && denied.size > 0
          ? { OR: [age, { id: { in: [...denied.keys()] } }] }
          : age),
      },
      select: { id: true },
    });
    if (denied.size > 0) {
      const pending = new Set(rows.map(({ id }) => id));
      for (const [id, refusal] of denied) {
        if (!pending.has(id) && this.denied.get(id) === refusal)
          this.denied.delete(id);
      }
    }
    await recoverMedia(
      rows,
      queue,
      enqueue,
      (id) => available(id) && !this.blocked(id),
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

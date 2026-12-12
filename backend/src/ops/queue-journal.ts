import { createHash, randomUUID } from "node:crypto";
import type { Job } from "bullmq";
import { currentRequestId } from "@/common/request-context";
import type { JournalService } from "@/common/journal.service";
import type { QueueName } from "./queue-core";

export interface JobTrace {
  runId: string;
  requestId?: string;
  context?: { attempt: number; maxAttempts: number };
}

export type JobOutcome =
  "job_completed" | "job_skipped" | "job_partial_failure" | "job_failed";
type JobPhase = JobOutcome | "job_queued" | "job_started" | "job_retry";

export function jobTrace(runId: string = randomUUID()): JobTrace {
  const requestId = currentRequestId();
  return requestId ? { runId, requestId } : { runId };
}

export function persistedJobTrace(
  queue: QueueName,
  id: string | undefined,
): JobTrace {
  const runId = id
    ? createHash("sha256")
        .update(queue + ":" + id)
        .digest("hex")
        .slice(0, 32)
    : randomUUID();
  return { runId };
}

export function recordJob(
  journal: JournalService | undefined,
  queue: QueueName,
  trace: JobTrace,
  code: JobPhase,
  durationMs?: number,
): void {
  journal?.push({
    event: `queue.${queue}`,
    runId: trace.runId,
    requestId: trace.requestId,
    context: trace.context,
    code,
    durationMs,
    level:
      code === "job_failed"
        ? "error"
        : code === "job_retry" || code === "job_partial_failure"
          ? "warn"
          : "info",
  });
}

export async function runJob<T>(
  journal: JournalService | undefined,
  queue: QueueName,
  trace: JobTrace,
  work: () => Promise<T>,
  retry = false,
  outcome?: (result: T) => JobOutcome,
): Promise<T> {
  const started = Date.now();
  recordJob(journal, queue, trace, "job_started");
  try {
    const result = await work();
    recordJob(
      journal,
      queue,
      trace,
      outcome?.(result) ?? "job_completed",
      Date.now() - started,
    );
    return result;
  } catch (error) {
    recordJob(
      journal,
      queue,
      trace,
      retry ? "job_retry" : "job_failed",
      Date.now() - started,
    );
    throw error;
  }
}

export function runQueuedJob<T>(
  journal: JournalService | undefined,
  queue: QueueName,
  job: Job<{ trace?: JobTrace }>,
  work: () => Promise<T>,
  outcome?: (result: T) => JobOutcome,
): Promise<T> {
  return runJob(
    journal,
    queue,
    {
      ...(job.data.trace ?? persistedJobTrace(queue, job.id)),
      context: {
        attempt: job.attemptsMade + 1,
        maxAttempts: Math.max(1, job.opts.attempts ?? 1),
      },
    },
    work,
    job.attemptsMade + 1 < (job.opts.attempts ?? 1),
    outcome,
  );
}

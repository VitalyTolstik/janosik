import { withinWorker } from "@/common/request-context";
import { createHash, randomUUID } from "node:crypto";
import type { Job } from "bullmq";
import { supportRequestId, type JournalContext } from "@janosik/shared";
import {
  execution,
  dependencyState,
  operationalEvent,
  parentContext,
  type OperationTarget,
} from "@/common/journal-runtime";
import type { JournalService } from "@/common/journal.service";
import { DEFAULT_JOB_OPTIONS, type QueueName } from "./queue-core";

type Backend = NonNullable<JournalContext["backend"]>;
type JobKind = NonNullable<JournalContext["job"]>;
const kinds: Record<QueueName, JobKind> = {
  mail: "send",
  broadcast: "broadcast",
  maintenance: "sweep",
  transcode: "transcode",
  demo: "demo",
  media: "media",
  exports: "export",
  comms: "digest",
};

export interface JobTrace {
  runId: string;
  // Old jobs use requestId for the ingress request. It is never the worker ID.
  requestId?: string;
  parentAttemptId?: string;
  operationId?: string;
  parentRunId?: string;
  queuedAt?: number;
  context?: Partial<JournalContext>;
  refs?: OperationTarget[];
  workerId?: string;
}

export type JobOutcome =
  "job_completed" | "job_skipped" | "job_partial_failure" | "job_failed";
type JobPhase =
  | JobOutcome
  | "job_queued"
  | "job_started"
  | "job_retry"
  | "job_fallback"
  | "job_enqueue_failed"
  | "job_duplicate"
  | "job_recovered";

export function jobTrace(runId: string = randomUUID()): JobTrace {
  const { parentRequestId, ...context } = parentContext();
  return {
    runId,
    requestId: parentRequestId,
    ...context,
    operationId: context.operationId ?? context.parentAttemptId ?? randomUUID(),
    queuedAt: Date.now(),
  };
}

/** Keep database-derived target references local. An old Redis payload may
 * have additional data; only explicit correlation fields cross the queue. */
export function wireTrace({
  runId,
  requestId,
  queuedAt,
  parentAttemptId,
  parentRunId,
  operationId,
}: JobTrace): JobTrace {
  return {
    runId,
    requestId,
    queuedAt,
    parentAttemptId,
    parentRunId,
    operationId,
  };
}

export function persistedJobTrace(
  queue: QueueName,
  id: string | undefined,
): JobTrace {
  return {
    runId: id
      ? createHash("sha256")
          .update(queue + ":" + id)
          .digest("hex")
          .slice(0, 32)
      : randomUUID(),
  };
}

function targets(queue: QueueName, trace: JobTrace) {
  const refs: OperationTarget[] = [
    { kind: "queue", id: queue, role: "scope" },
    { kind: "run", id: trace.runId, role: "target" },
    ...(trace.refs ?? []),
  ];
  if (queue === "exports" || queue === "demo")
    refs.push({
      kind: queue === "demo" ? "demo" : "export",
      id: trace.runId,
      role: "target",
    });
  return refs;
}

export function jobTarget(...refs: OperationTarget[]) {
  execution.getStore()?.refs.push(...refs);
}

export function jobFacts(
  facts: Pick<
    JournalContext,
    | "total"
    | "completed"
    | "skipped"
    | "removed"
    | "count"
    | "phase"
    | "byteCount"
  >,
) {
  const active = execution.getStore();
  if (active) Object.assign(active.context, facts);
}

export function workerTrace(
  trace: JobTrace,
  backend: Backend,
  attempt = 1,
  maxAttempts = 1,
): JobTrace {
  return {
    ...trace,
    workerId: randomUUID(),
    context: {
      ...trace.context,
      attemptId: randomUUID(),
      attempt,
      maxAttempts,
      backend,
      delayMs: trace.queuedAt
        ? Math.max(0, Date.now() - trace.queuedAt)
        : undefined,
    },
    refs: [...(trace.refs ?? [])],
  };
}

export function inWorker<T>(trace: JobTrace, work: () => T) {
  return execution.run(
    {
      requestId: trace.workerId!,
      attemptId: trace.context!.attemptId!,
      operationId: trace.operationId,
      runId: trace.runId,
      refs: trace.refs!,
      context: trace.context!,
      attempt: trace.context!.attempt!,
      maxAttempts: trace.context!.maxAttempts!,
    },
    () => withinWorker(trace.workerId!, trace.context!.attemptId!, work),
  );
}

export function recordJob(
  journal: JournalService | undefined,
  queue: QueueName,
  trace: JobTrace,
  code: JobPhase,
  durationMs?: number,
): void {
  if (!journal) return;
  const enqueue =
    code === "job_queued" ||
    code === "job_fallback" ||
    code === "job_enqueue_failed" ||
    (code === "job_duplicate" && !trace.workerId);
  const backend = trace.context?.backend ?? "memory";
  const context: JournalContext = {
    ...trace.context,
    stage: enqueue ? "enqueue" : "worker",
    dependency: "queue",
    backend,
    operationId: trace.operationId ?? trace.parentAttemptId,
    parentRequestId: trace.requestId,
    parentAttemptId: trace.parentAttemptId,
    parentRunId: trace.parentRunId,
    attemptId: trace.context?.attemptId ?? randomUUID(),
    job: trace.context?.job ?? kinds[queue],
    attempt: trace.context?.attempt ?? 1,
    maxAttempts: trace.context?.maxAttempts ?? 1,
    trigger:
      trace.context?.trigger ??
      (trace.parentRunId
        ? "worker"
        : trace.requestId
          ? "request"
          : "scheduler"),
  };
  if (queue === "exports") {
    const actor = trace.refs?.find((ref) => ref.role === "actor");
    if (actor) context.actor = actor.kind === "admin" ? "admin" : "human";
  }
  if (code === "job_skipped" || code === "job_duplicate") context.skipped ??= 1;
  if (code === "job_completed") context.count ??= 1;
  if (code === "job_failed" || code === "job_retry") context.count ??= 0;
  operationalEvent(
    {
      event: "queue." + queue,
      runId: trace.runId,
      requestId: trace.workerId ?? randomUUID(),
      context,
      code,
      durationMs,
      level:
        code === "job_failed" || code === "job_enqueue_failed"
          ? "error"
          : code === "job_retry" ||
              code === "job_partial_failure" ||
              code === "job_fallback"
            ? "warn"
            : "info",
    },
    targets(queue, trace),
  );
}

/** The publication attempt is distinct from execution, even when Redis
 * accepted a job and its acknowledgement was lost. */
export function enqueueJob(
  journal: JournalService | undefined,
  queue: QueueName,
  trace: JobTrace,
  backend: Backend,
  code: JobPhase = "job_queued",
) {
  if (journal && (backend === "redis" || code === "job_fallback")) {
    dependencyState(
      "queue",
      code === "job_fallback" || code === "job_enqueue_failed",
      trace.queuedAt ?? Date.now(),
      "publish:" + queue,
    );
  }
  trace.context = {
    ...trace.context,
    backend,
    maxAttempts:
      trace.context?.maxAttempts ??
      (backend === "redis" && queue !== "demo"
        ? DEFAULT_JOB_OPTIONS.attempts
        : 1),
  };
  recordJob(
    journal,
    queue,
    trace,
    code,
    trace.queuedAt ? Math.max(0, Date.now() - trace.queuedAt) : undefined,
  );
}

function resultCounts(result: unknown, context: JournalContext) {
  if (
    result &&
    typeof result === "object" &&
    "sent" in result &&
    typeof result.sent === "number"
  )
    context.count = result.sent;
  if (Array.isArray(result)) {
    context.count = result.length;
    context.skipped = result.filter((row) =>
      String(row.detail ?? "").startsWith("failed:"),
    ).length;
    context.affected = result.reduce(
      (sum, row) => sum + (Number.isInteger(row.removed) ? row.removed : 0),
      0,
    );
  }
}

export async function runJob<T>(
  journal: JournalService | undefined,
  queue: QueueName,
  queued: JobTrace,
  work: () => Promise<T>,
  retry = false,
  outcome?: (result: T) => JobOutcome,
): Promise<T> {
  if (!queued.context?.backend) enqueueJob(journal, queue, queued, "memory");
  const trace = workerTrace(
    queued,
    queued.context?.backend ?? "memory",
    queued.context?.attempt,
    queued.context?.maxAttempts,
  );
  const started = Date.now();
  recordJob(journal, queue, trace, "job_started");
  try {
    const result = await inWorker(trace, work);
    const code = outcome?.(result) ?? "job_completed";
    resultCounts(result, trace.context!);
    if (code === "job_completed" && (trace.context!.attempt ?? 0) > 1)
      recordJob(journal, queue, trace, "job_recovered", Date.now() - started);
    recordJob(journal, queue, trace, code, Date.now() - started);
    return result;
  } catch (error) {
    if (retry)
      trace.context!.delayMs =
        DEFAULT_JOB_OPTIONS.backoff.delay *
        2 ** ((trace.context!.attempt ?? 1) - 1);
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

interface QueuedData {
  trace?: JobTrace;
  attachmentId?: string;
  exportId?: string;
  runId?: string;
  exportUserId?: string;
  exportAdminId?: string;
  attribution?: { actorId?: string; actorType?: string; boardId?: string };
  kind?: string;
}

export function runQueuedJob<T>(
  journal: JournalService | undefined,
  queue: QueueName,
  job: Job<QueuedData>,
  work: () => Promise<T>,
  outcome?: (result: T) => JobOutcome,
): Promise<T> {
  const { trace: stored, attachmentId, attribution } = job.data;
  const maxAttempts = Math.max(1, job.opts.attempts ?? 1);
  const attempt = job.attemptsMade + 1;
  const runId =
    stored?.runId ??
    (queue === "exports"
      ? job.data.exportId
      : queue === "demo"
        ? job.data.runId
        : undefined);
  const scheduled = !stored && (!!job.repeatJobKey || queue === "comms");
  const trace: JobTrace = {
    runId:
      runId && /^(?:c[a-z0-9]{24}|[a-f0-9]{32}|[a-f0-9-]{36})$/i.test(runId)
        ? runId
        : persistedJobTrace(queue, job.id).runId,
    requestId: supportRequestId(stored?.requestId),
    operationId: supportRequestId(stored?.operationId),
    parentAttemptId: supportRequestId(stored?.parentAttemptId),
    parentRunId: supportRequestId(stored?.parentRunId),
    queuedAt: job.timestamp ?? stored?.queuedAt,
    refs: [],
    context: {
      backend: "redis",
      attempt,
      maxAttempts,
      trigger: !stored ? (scheduled ? "scheduler" : "legacy") : undefined,
      job:
        queue === "comms" && job.data.kind === "due-reminders"
          ? "due-reminders"
          : kinds[queue],
    },
  };
  if (attachmentId)
    trace.refs!.push({
      kind: "attachment",
      id: attachmentId,
      role: "target",
      boardId: attribution?.boardId,
    });
  if (queue === "exports") {
    // Older jobs used the data owner as their only "actor". Treat that
    // value as a target only; the true initiator cannot be reconstructed.
    const user = job.data.exportUserId ?? attribution?.actorId;
    if (user) trace.refs!.push({ kind: "user", id: user, role: "target" });
    if (job.data.exportUserId) {
      if (attribution?.actorType === "admin" && job.data.exportAdminId)
        trace.refs!.push({
          kind: "admin",
          id: job.data.exportAdminId,
          role: "actor",
        });
      else if (
        attribution?.actorType === "human" &&
        attribution.actorId === job.data.exportUserId
      )
        trace.refs!.push({
          kind: "user",
          id: job.data.exportUserId,
          role: "actor",
        });
    }
  } else if (attribution?.actorId)
    trace.refs!.push({ kind: "user", id: attribution.actorId, role: "actor" });
  if (attribution?.boardId)
    trace.refs!.push({ kind: "board", id: attribution.boardId, role: "scope" });
  if (scheduled && attempt === 1)
    recordJob(journal, queue, trace, "job_queued");
  return runJob(journal, queue, trace, work, attempt < maxAttempts, outcome);
}

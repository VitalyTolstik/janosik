import { Prisma } from "@prisma/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  JournalContext,
  JournalEntry,
  JournalEntityKind,
  JournalEntityRef,
} from "@janosik/shared";
import {
  currentAttempt,
  currentRequestId,
  currentJournalCapture,
} from "./request-context";
import { recordHistoryEvent } from "./journal-history.service";

export type OperationTarget = {
  kind: JournalEntityKind;
  id: string;
  role: JournalEntityRef["role"];
  boardId?: string;
  key?: string;
};

export const bootId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
  process.env.JANOSIK_BOOT_ID ?? "",
)
  ? process.env.JANOSIK_BOOT_ID!
  : randomUUID();
export const release = /^[a-f0-9]{7,40}$/.test(process.env.GIT_COMMIT ?? "")
  ? process.env.GIT_COMMIT
  : undefined;

interface Execution {
  requestId: string;
  attemptId: string;
  runId: string;
  refs: OperationTarget[];
  context: JournalContext;
  operationId?: string;
  attempt: number;
  maxAttempts: number;
}

// A pending in-process queue may be drained by the previous caller. Explicit
// worker scope takes precedence over any ambient HTTP context, also in Redis.
export const execution = new AsyncLocalStorage<Execution>();
export function parentContext() {
  const parent = execution.getStore();
  return parent
    ? {
        operationId: parent.operationId,
        parentRequestId: parent.requestId,
        parentAttemptId: parent.attemptId,
        parentRunId: parent.runId,
      }
    : {
        operationId: currentJournalCapture()?.facts.operationId,
        parentRequestId: currentRequestId(),
        parentAttemptId: currentAttempt(),
      };
}

export function operationalEvent(
  entry: Omit<JournalEntry, "source">,
  refs: OperationTarget[] = [],
) {
  const context = { bootId, attemptId: randomUUID(), ...entry.context };
  // Reuse a verified local attempt for autonomous operations. A caller's
  // operation hint is never used as the authorization or identity key.
  context.operationId ??= context.parentAttemptId ?? context.attemptId;
  const parents: OperationTarget[] = [];
  if (context.parentRequestId)
    parents.push({
      kind: "request",
      id: context.parentRequestId,
      role: "parent",
    });
  if (context.parentRunId)
    parents.push({ kind: "run", id: context.parentRunId, role: "parent" });
  if (context.dependency)
    parents.push({ kind: "service", id: context.dependency, role: "scope" });
  recordHistoryEvent(
    { source: "api", requestId: randomUUID(), release, ...entry, context },
    [...refs, ...parents],
  );
}

type Dependency = NonNullable<JournalContext["dependency"]>;
type Audit = Extract<
  Dependency,
  | "security_audit"
  | "admin_security_audit"
  | "password_reset_audit"
  | "audit"
  | "activity"
>;
const failures = new Map<string, number>();

/** One transition per component. Audit gaps must be counted individually. */
export function dependencyState(
  dependency: Dependency,
  failed: boolean,
  started: number,
  scope = "",
  audit?: { refs: OperationTarget[] },
) {
  const key = dependency + ":" + scope;
  const previous = failures.get(key) ?? 0;
  if (failed) failures.set(key, previous + 1);
  else failures.delete(key);
  if ((!previous && !failed) || (failed && previous && !audit)) return;
  operationalEvent(
    {
      event: audit ? "audit.write" : "runtime.dependency",
      level: failed ? "error" : "info",
      durationMs: Math.max(0, Date.now() - started),
      code: audit
        ? failed
          ? "audit_gap"
          : "audit_recovered"
        : failed
          ? "dependency_unavailable"
          : "dependency_recovered",
      context: {
        ...(dependency === "journal" ? {} : parentContext()),
        stage: audit ? "audit" : "service",
        dependency,
        count: failed ? previous + 1 : previous,
        attempt: previous + 1,
      },
    },
    dependency === "journal"
      ? undefined
      : audit?.refs.length
        ? audit.refs
        : execution.getStore()?.refs,
  );
}

export async function auditWrite<T>(
  dependency: Audit,
  write: () => Promise<T>,
  scope = "",
  refs: OperationTarget[] = [],
) {
  const started = Date.now();
  try {
    const result = await write();
    dependencyState(dependency, false, started, scope, { refs });
    return result;
  } catch (error) {
    dependencyState(dependency, true, started, scope, { refs });
    throw error;
  }
}

export function serviceLifecycle(
  dependency: Dependency,
  code: "dependency_ready" | "dependency_stopped" | "dependency_unavailable",
  started: number,
) {
  operationalEvent({
    event: "runtime.dependency",
    code,
    level: code === "dependency_unavailable" ? "error" : "info",
    runId: bootId,
    durationMs: Math.max(0, Date.now() - started),
    context: { stage: "service", dependency, ...parentContext() },
  });
}

// Prefix validation touches PostgreSQL before Nest's onModuleInit hooks.
// A failed bootstrap cannot drain the normal history backlog into that DB.
export function bootstrapFailures(
  error: unknown,
  started: number,
): Omit<JournalEntry, "source">[] {
  const rows: Omit<JournalEntry, "source">[] = [];
  const durationMs = Math.max(0, Date.now() - started);
  const failed = (
    dependency: "postgres" | "runtime",
    event: string,
    code: string,
  ) => {
    const attemptId = randomUUID();
    rows.push({
      event,
      code,
      level: "error",
      release,
      runId: bootId,
      durationMs,
      context: {
        stage: "service",
        dependency,
        bootId,
        attemptId,
        operationId: bootId,
      },
    });
  };
  if (error instanceof Prisma.PrismaClientInitializationError)
    failed("postgres", "runtime.dependency", "dependency_unavailable");
  failed("runtime", "runtime.api", "api_start_failed");
  return rows;
}

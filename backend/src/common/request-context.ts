import { randomUUID } from "node:crypto";
import { supportRequestId, journalFacts } from "@janosik/shared";
import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";
import { env } from "@/config/env";
import type { Role } from "@prisma/client";
import type { JournalLinks } from "./journal-entities";
import type { RequestActorType } from "./traffic.service";

/**
 * Per-request trace context (TASK-153). An incident report carries the
 * `X-Request-Id` from the response; slow-query warnings and error logs add
 * the same id, so the whole request can be followed through the log.
 */
import type {
  JournalContext,
  JournalEntityRef,
  JournalStep,
} from "@janosik/shared";
/** Internal evidence for replaying a deletion. Never serialize this to a client. */
export interface CapturedJournalStep extends JournalStep {
  removedLink?: { seq: string; ref: string; destination: string; key?: string };
}
export interface JournalCapture {
  /** Resolve verified identities after the guards have run, under the write lock. */
  actor?: (links: JournalLinks, boardId: string) => RequestActorType;
  workerEvent?: "demo.command" | "commands.create";
  persistedSteps?: number;
  facts: JournalContext;
  steps: CapturedJournalStep[];
  entities: Map<string, JournalEntityRef>;
}
export function currentJournalCapture() {
  return storage.getStore()?.capture;
}
interface RequestContext {
  capture?: JournalCapture;
  id: string;
  attempt?: string;
  boardWrite?: {
    boardId: string;
    userId: string;
    membershipId: string;
    role: Role;
  };
}
const storage = new AsyncLocalStorage<RequestContext>();

/** The id of the request currently being handled, if any. */
export function currentRequestId(): string | undefined {
  return storage.getStore()?.id;
}

export function currentAttempt(): string | undefined {
  return storage.getStore()?.attempt;
}

/** Capture the role authorized by the guard for revalidation under the lock. */
export function setBoardWriteContext(
  boardId: string,
  userId: string,
  membershipId: string,
  role: Role,
): void {
  const context = storage.getStore();
  if (context) context.boardWrite = { boardId, userId, membershipId, role };
}

export function currentBoardWriteContext(): RequestContext["boardWrite"] {
  return storage.getStore()?.boardWrite;
}

/** Give a background writer its own membership revalidation context. */
export function withBoardWriteContext<T>(
  boardWrite: NonNullable<RequestContext["boardWrite"]>,
  work: () => T,
): T {
  return storage.run(
    {
      id: currentRequestId() ?? randomUUID(),
      attempt: currentAttempt(),
      capture: currentJournalCapture(),
      boardWrite,
    },
    work,
  );
}

/** Header used both to accept a caller's id (proxy/tracing) and to echo it. */
export const REQUEST_ID_HEADER = "x-request-id";

/** Assign (or accept) a request id and run the rest of the stack inside it. */
export function requestContext(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const incoming = req.headers[REQUEST_ID_HEADER];
  // A caller-supplied id is only trusted behind a configured proxy/tracing
  // hop (TASK-156); otherwise anyone could poison the correlation id.
  const id =
    env.TRUST_PROXY > 0 &&
    typeof incoming === "string" &&
    /^[A-Za-z0-9._-]{1,64}$/.test(incoming) &&
    supportRequestId(incoming)
      ? incoming
      : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, id);
  storage.run(
    {
      id,
      attempt: randomUUID(),
      capture: {
        facts: journalFacts({
          operationId: req.headers["x-operation-id"] as string,
          attemptId: req.headers["x-attempt-id"] as string,
        }),
        steps: [],
        entities: new Map(),
      },
    },
    next,
  );
}

/** A worker can outlive the request that enqueued it, even in memory. */
export function withinWorker<T>(
  id: string,
  attempt: string,
  work: () => T,
  command?: {
    event: "demo.command";
    actor: NonNullable<JournalCapture["actor"]>;
  },
): T {
  return storage.run(
    {
      id,
      attempt,
      capture: {
        facts: {},
        steps: [],
        entities: new Map(),
        workerEvent: command?.event ?? "commands.create",
        actor: command?.actor,
      },
    },
    work,
  );
}

/** Isolate transient retries, including their links and tentative step facts. */
export function withinJournalCapture<T>(
  capture: JournalCapture,
  work: () => T,
): T {
  const parent = storage.getStore();
  return parent ? storage.run({ ...parent, capture }, work) : work();
}
export function outsideRequest<T>(work: () => T): T {
  return storage.exit(work);
}

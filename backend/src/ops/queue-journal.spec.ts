import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";
import { QUEUE_NAMES } from "./queue-core";
import {
  runQueuedJob,
  persistedJobTrace,
  runJob,
  jobTrace,
  enqueueJob,
  jobTarget,
} from "./queue-journal";
import type { JournalService } from "@/common/journal.service";
import { recordHistoryEvent } from "@/common/journal-events";
import {
  currentRequestId,
  currentAttempt,
  requestContext,
} from "@/common/request-context";
import { outboundSmtp } from "@/common/journal-outbound";
import { MailQueueService } from "@/mailer/mail-queue.service";
import { NotificationDeliveryService } from "@/mailer/notification-delivery.service";

jest.mock("@/common/journal-events", () => ({
  recordHistoryEvent: jest.fn(),
}));
const history = jest.mocked(recordHistoryEvent);
const journal = {} as JournalService;
type RedisJob = Parameters<typeof runQueuedJob>[2];
const events = () => history.mock.calls.map(([record]) => record);
beforeEach(() => history.mockClear());

it("keeps attempts linked across retries, restarts, skips and partial failures without job data", async () => {
  const job = (attemptsMade: number) =>
    ({
      data: { payload: "private" },
      id: "sensitive",
      attemptsMade,
      opts: { attempts: 2 },
    }) as unknown as RedisJob;
  await expect(
    runQueuedJob(journal, "mail", job(0), async () => {
      throw new Error("private");
    }),
  ).rejects.toThrow("private");
  await runQueuedJob(journal, "mail", job(1), async () => true);
  for (const code of ["job_skipped", "job_partial_failure"] as const) {
    await runQueuedJob(
      journal,
      "mail",
      job(0),
      async () => false,
      () => code,
    );
  }
  const rows = events();
  expect(rows.map((r) => r.code)).toEqual([
    "job_started",
    "job_retry",
    "job_started",
    "job_recovered",
    "job_completed",
    "job_started",
    "job_skipped",
    "job_started",
    "job_partial_failure",
  ]);
  expect(new Set(rows.map((r) => r.runId))).toEqual(
    new Set([persistedJobTrace("mail", "sensitive").runId]),
  );
  expect(rows[1].context).toMatchObject({
    attempt: 1,
    maxAttempts: 2,
    delayMs: 2000,
    trigger: "legacy",
  });
  expect(rows[3].context).toMatchObject({ attempt: 2, maxAttempts: 2 });
  expect(rows[1].context?.attemptId).not.toBe(rows[3].context?.attemptId);
  expect(rows[1].requestId).not.toBe(rows[3].requestId);
  expect(rows[3].requestId).toBe(rows[4].requestId);
  expect(JSON.stringify(rows)).not.toMatch(/private|sensitive/);
});

describe.each(Object.values(QUEUE_NAMES))("%s", (queue) => {
  it.each(["memory", "redis"] as const)(
    "keeps the initiating request and the scoped child with %s",
    async (backend) => {
      let parent: string | undefined;
      let attempt: string | undefined;
      let trace!: ReturnType<typeof jobTrace>;
      requestContext(
        { headers: {} } as Request,
        { setHeader: jest.fn() } as unknown as Response,
        () => {
          parent = currentRequestId();
          attempt = currentAttempt();
          trace = jobTrace();
        },
      );
      enqueueJob(journal, queue, trace, backend);
      const work = async () => {
        jobTarget({
          kind: "card",
          id: "verified",
          role: "target",
          boardId: "board",
        });
        await outboundSmtp(
          async () => ({ response: "250 accepted private" }),
          20000,
        );
        return { sent: 2 };
      };
      if (backend === "memory") await runJob(journal, queue, trace, work);
      else
        await runQueuedJob(
          journal,
          queue,
          JSON.parse(
            JSON.stringify({
              data: { trace },
              attemptsMade: 0,
              id: "private",
              opts: { attempts: 3 },
              timestamp: Date.now(),
            }),
          ),
          work,
        );
      const rows = events();
      const [queued, started, terminal] = rows.filter(
        (row) => row.event === "queue." + queue,
      );
      expect(rows).toHaveLength(4);
      expect(queued.code).toBe("job_queued");
      expect(started.context).toMatchObject({
        backend,
        stage: "worker",
        parentRequestId: parent,
        parentAttemptId: attempt,
      });
      expect(terminal.context).toMatchObject({
        count: 2,
        attemptId: started.context?.attemptId,
      });
      expect(terminal.requestId).not.toBe(parent);
      expect(terminal.runId).toBe(queued.runId);
      expect(terminal.status).toBeUndefined();
      const send = rows.find((row) => row.event === "outbound.smtp");
      expect(send?.context).toMatchObject({
        smtpStatus: 250,
        parentRequestId: started.requestId,
        parentAttemptId: started.context?.attemptId,
        parentRunId: trace.runId,
      });
      expect(send?.requestId).not.toBe(started.requestId);
      expect(history.mock.calls.at(-1)?.[1]).toContainEqual({
        kind: "card",
        id: "verified",
        role: "target",
        boardId: "board",
      });
      expect(JSON.stringify(rows)).not.toContain("private");
    },
  );
});

it("keeps Redis fallback and local completion under one operation", async () => {
  const mailer = { send: jest.fn().mockResolvedValue(true) };
  const queue = { add: jest.fn().mockRejectedValue(new Error("private")) };
  await new MailQueueService(mailer as never, queue as never, journal).enqueue({
    to: "private",
    text: "private",
    html: "private",
    subject: "private",
  });
  const rows = events().filter((row) => row.event === "queue.mail");
  expect(rows.map((row) => row.code)).toEqual([
    "job_fallback",
    "job_queued",
    "job_started",
    "job_completed",
  ]);
  expect(new Set(rows.map((row) => row.runId)).size).toBe(1);
  expect(rows[2].context?.backend).toBe("fallback");
  expect(mailer.send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(rows)).not.toContain("private");
});

it.each(["broadcast", "mail"] as const)(
  "recovers a %s delivery from the durable row and skips a duplicate",
  async (queue) => {
    const parent = randomUUID();
    const id = "notification-private";
    const row = {
      id,
      requestId: parent,
      attempts: 0,
      kind: queue === "broadcast" ? queue : "reminder",
      boardIds: ["board"],
      userId: null,
      message: { to: "private" },
    };
    const tx = {
      notificationMail: { update: jest.fn() },
      $queryRaw: jest.fn(),
    };
    const send = jest
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("private"), { responseCode: 450 }),
      )
      .mockResolvedValue(true);
    const service = () =>
      new NotificationDeliveryService(
        {
          $transaction: (cb: (tx: unknown) => unknown) =>
            Promise.resolve(cb(tx)),
        } as never,
        { enabled: true, send } as never,
        undefined,
        undefined,
        journal,
      );
    for (let i = 0; i < 3; i++) {
      tx.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(i === 2 ? [] : [{ ...row, attempts: i }]);
      await service().deliver(id, queue, "redis");
    }
    const rows = events();
    expect(rows.map((row) => row.code)).toEqual([
      "job_started",
      "job_retry",
      "job_started",
      "job_recovered",
      "job_completed",
      "job_duplicate",
    ]);
    expect(rows[1].context).toMatchObject({
      parentRequestId: parent,
      attempt: 1,
      delayMs: 2000,
      maxAttempts: 8,
    });
    expect(rows[3].context).toMatchObject({
      parentRequestId: parent,
      attempt: 2,
    });
    expect(rows[2].runId).toBe(rows[1].runId);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(rows)).not.toContain("private");
  },
);

it("does not count a stopped in-process demo as completed", async () => {
  const { DemoService } = await import("@/admin/demo.service");
  const run = {
    stop: false,
    done: 0,
    manifest: { boardId: "board" },
    columns: {},
    tasks: [] as Promise<void>[],
  };
  const updateMany = jest.fn().mockResolvedValue({ count: 0 });
  const comments = {
    create: jest.fn().mockResolvedValue({ id: "verified-comment" }),
  };
  const service = Object.assign(Object.create(DemoService.prototype), {
    prisma: { demoRun: { updateMany } },
    commands: { apply: jest.fn() },
    comments,
    demoQueue: { usingRedis: false },
    journal,
  });
  jest.useFakeTimers();
  try {
    service.launch(randomUUID(), run, [{ cardId: "card", worker: "worker" }]);
    await jest.advanceTimersByTimeAsync(1);
    expect(comments.create).toHaveBeenCalledTimes(1);
    run.stop = true;
    await jest.advanceTimersByTimeAsync(1000);
    await Promise.all(run.tasks);
    expect(run.done).toBe(0);
    expect(history.mock.calls.at(-1)?.[1]).toContainEqual({
      kind: "comment",
      id: "verified-comment",
      boardId: "board",
      role: "returned",
    });
    expect(events().at(-1)).toMatchObject({
      code: "job_skipped",
      context: { backend: "memory", total: 1, skipped: 1, completed: 0 },
    });
  } finally {
    jest.useRealTimers();
  }
});

it("reports completed and unfinished Redis demo cards independently", async () => {
  const { DemoService } = await import("@/admin/demo.service");
  const id = randomUUID();
  const demoRun = {
    findUnique: jest.fn().mockResolvedValue({
      status: "running",
      manifest: { boardId: "board", specs: [{}, {}, {}] },
    }),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const service = Object.assign(Object.create(DemoService.prototype), {
    prisma: { demoRun },
    logger: { warn: jest.fn() },
    processCardFromSpec: jest
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("private")),
  });
  await runQueuedJob(
    journal,
    "demo",
    {
      data: { runId: id },
      attemptsMade: 0,
      id,
      opts: { attempts: 1 },
    } as RedisJob,
    (): ReturnType<InstanceType<typeof DemoService>["executeRun"]> =>
      service.executeRun(id),
    (outcome) => outcome,
  );
  expect(events().at(-1)).toMatchObject({
    code: "job_partial_failure",
    context: { backend: "redis", total: 3, skipped: 2, completed: 1 },
  });
  expect(
    demoRun.update.mock.calls.every(([row]) => row.data.progress <= 1),
  ).toBe(true);
});

function exportDatabase(id: string) {
  const pending = {
    id,
    userId: "user",
    requestedByUserId: "user",
    requestedByAdminId: null,
    status: "pending",
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  };
  const tx = {
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(),
    user: { findUnique: jest.fn().mockResolvedValue({ id: "user" }) },
    dataExport: {
      findUnique: jest.fn().mockResolvedValue(pending),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn(),
    },
  };
  return {
    ...tx,
    $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  };
}

it("retains a superseded export only when the worker actually removed it", async () => {
  const { ExportsService } = await import("@/admin/exports.service");
  const old = randomUUID(),
    current = randomUUID();
  const prisma = exportDatabase(current);
  prisma.dataExport.findMany.mockResolvedValue([{ id: old }]);
  prisma.dataExport.deleteMany
    .mockResolvedValueOnce({ count: 1 })
    .mockResolvedValueOnce({ count: 0 });
  const dir = await mkdtemp(join(tmpdir(), "janosik-queue-cleanup-"));
  const service = new ExportsService(
    prisma as never,
    {
      buildUserBundle: async () => ({
        data: {},
        boardAccess: [],
        filename: "bundle",
      }),
    } as never,
    {
      ensureDirs: jest.fn(),
      attachmentPath: (name: string) => join(dir, name),
      remove: jest.fn().mockResolvedValue(undefined),
    } as never,
  );
  try {
    for (const removed of [1, 0]) {
      await runJob(journal, "exports", jobTrace(current), () =>
        service.build(current),
      );
      expect(events().at(-1)?.context?.removed).toBe(removed);
      expect(
        history.mock.calls
          .at(-1)?.[1]
          ?.some(
            (ref) =>
              ref.kind === "export" && ref.id === old && ref.role === "source",
          ),
      ).toBe(removed === 1);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "records committed export size (partial=%s) without its contents or storage path",
  async (partial) => {
    const { ExportsService } = await import("@/admin/exports.service");
    const dir = await mkdtemp(join(tmpdir(), "janosik-queue-export-"));
    const data = { private: "private", warnings: partial ? ["private"] : [] };
    const id = randomUUID();
    const service = Object.assign(Object.create(ExportsService.prototype), {
      prisma: exportDatabase(id),
      admin: {
        buildUserBundle: jest
          .fn()
          .mockResolvedValue({ data, boardAccess: [], filename: "private" }),
      },
      storage: {
        ensureDirs: jest.fn(),
        attachmentPath: (name: string) => join(dir, name),
        remove: jest.fn().mockResolvedValue(undefined),
      },
    });
    try {
      await runJob(
        journal,
        "exports",
        jobTrace(id),
        (): ReturnType<InstanceType<typeof ExportsService>["build"]> =>
          service.build(id),
        false,
        (outcome) => outcome,
      );
      expect(events().at(-1)).toMatchObject({
        code: partial ? "job_partial_failure" : "job_completed",
        context: {
          phase: partial ? "partial" : "ready",
          byteCount: Buffer.byteLength(JSON.stringify(data, null, 2)),
        },
      });
      expect(JSON.stringify(events())).not.toMatch(
        /private|janosik-queue-export/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.each(["admin", "human", "legacy"])(
  "keeps the data owner separate on export retries (%s)",
  async (mode) => {
    const target = randomUUID(),
      admin = randomUUID();
    const data = {
      exportId: randomUUID(),
      ...(mode === "legacy" ? {} : { exportUserId: target }),
      ...(mode === "admin" ? { exportAdminId: admin } : {}),
      attribution: {
        actorType: mode === "admin" ? "admin" : "human",
        actorId: mode === "admin" ? undefined : target,
      },
    };
    const job = {
      data,
      id: "export",
      attemptsMade: 0,
      opts: { attempts: 2 },
    } as unknown as RedisJob;
    await expect(
      runQueuedJob(journal, "exports", job, async () => {
        throw Error("test");
      }),
    ).rejects.toThrow("test");
    await runQueuedJob(
      journal,
      "exports",
      { ...job, attemptsMade: 1 } as RedisJob,
      async () => true,
    );
    expect(events().map((e) => e.code)).toEqual(
      expect.arrayContaining(["job_retry", "job_started", "job_completed"]),
    );
    for (const [, refs] of history.mock.calls) {
      expect(refs).toContainEqual({ kind: "user", id: target, role: "target" });
      expect(refs?.filter((ref) => ref.role === "actor")).toEqual(
        mode === "legacy"
          ? []
          : [
              {
                kind: mode === "admin" ? "admin" : "user",
                id: mode === "admin" ? admin : target,
                role: "actor",
              },
            ],
      );
    }
  },
);

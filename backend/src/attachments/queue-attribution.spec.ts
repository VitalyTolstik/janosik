import { MediaService } from "./media.service";
import { TranscodeService } from "./transcode.service";
import { recentQueueJobs, resetQueueJobLog } from "@/ops/queue-core";

function queueStub() {
  return { add: jest.fn().mockResolvedValue({ id: "job-1" }) };
}

/** TASK-166.10: media/transcode jobs carry request attribution. */
describe("attachment queue attribution", () => {
  beforeEach(() => resetQueueJobLog());

  it.each(["removed membership", "revoked token", "closed session"])(
    "skips both media workers before opening the source on every retry after a %s",
    async (reason) => {
      const source = {
        id: "attachment",
        boardId: "board",
        cardId: "card",
        mimeType: "video/quicktime",
        storedName: "clip.mov",
        transcodeStatus: "pending",
        derivativeStatus: "pending",
        uploadedById: "user",
        uploadedByTokenId: reason === "removed membership" ? null : "token",
        uploadedBySessionId: reason === "removed membership" ? null : "session",
      };
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        boardMember: {
          findFirst: async () =>
            reason === "removed membership" ? null : { id: "member" },
        },
        apiToken: {
          findUnique: async () => ({
            revokedAt: reason === "revoked token" ? new Date() : null,
          }),
          findFirst: async () => ({ id: "token" }),
        },
        board: { findUnique: async () => ({ agentsPausedAt: null }) },
        agentSession: {
          findUnique: async () => ({
            id: "session",
            apiTokenId: "token",
            boardId: "board",
            lastHeartbeatAt: new Date(),
            endedAt: reason === "closed session" ? new Date() : null,
          }),
        },
      };
      const prisma = {
        ...tx,
        attachment: { findFirst: async () => source },
        $transaction: (work: (client: typeof tx) => Promise<boolean>) =>
          work(tx),
      };
      const storage = {
        attachmentPath: jest.fn(() => {
          throw new Error("Worker accessed an unauthorized source");
        }),
      };
      const commits = { finish: jest.fn() };
      for (const Service of [MediaService, TranscodeService]) {
        const worker = new Service(
          prisma as never,
          storage as never,
          {} as never,
          commits as never,
        );
        await expect(worker.process(source.id)).resolves.toBe("job_skipped");
        await expect(worker.process(source.id)).resolves.toBe("job_skipped");
      }
      expect(storage.attachmentPath).not.toHaveBeenCalled();
      expect(commits.finish).not.toHaveBeenCalled();
    },
  );

  it.each([MediaService, TranscodeService])(
    "retries only terminal Redis jobs at startup and on later sweeps (%p)",
    async (Service) => {
      const retry = jest.fn().mockResolvedValue(undefined);
      const getState = jest
        .fn()
        .mockResolvedValueOnce("failed")
        .mockResolvedValueOnce("active")
        .mockResolvedValueOnce("completed");
      const queue = {
        ...queueStub(),
        getJob: jest.fn().mockResolvedValue({
          data: { trace: { runId: "previous" } },
          getState,
          retry,
        }),
      };
      const service = new Service(
        { attachment: { findMany: async () => [{ id: "recover" }] } } as never,
        {} as never,
        {} as never,
        {} as never,
        queue as never,
      );
      jest.useFakeTimers();
      try {
        service.onModuleInit();
        await jest.advanceTimersByTimeAsync(0);
        expect(queue.getJob).toHaveBeenCalledWith("recover");
        expect(retry).toHaveBeenCalledWith("failed", {
          resetAttemptsMade: true,
        });
        await jest.advanceTimersByTimeAsync(5 * 60_000);
        expect(retry).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(5 * 60_000);
        expect(retry).toHaveBeenCalledTimes(2);
        expect(retry).toHaveBeenLastCalledWith("completed", {
          resetAttemptsMade: true,
        });
        expect(queue.add).not.toHaveBeenCalled();
      } finally {
        service.onModuleDestroy();
        jest.useRealTimers();
      }
    },
  );

  it.each([MediaService, TranscodeService])(
    "runs one local fallback when duplicate submissions fail (%p)",
    async (Service) => {
      const queue = { add: jest.fn().mockRejectedValue(new Error("offline")) };
      const service = new Service(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        queue as never,
      );
      const process = jest
        .spyOn(service, "process")
        .mockResolvedValue("job_completed");
      service.enqueue("one");
      service.enqueue("one");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(process).toHaveBeenCalledTimes(1);
    },
  );

  it("puts token/session/board ids on a media job", async () => {
    const queue = queueStub();
    const service = new MediaService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      queue as never,
    );
    service.enqueue("att-1", {
      actorType: "agent",
      actorId: "user-1",
      boardId: "board-1",
      apiTokenId: "token-1",
      agentSessionId: "session-1",
      runId: "run-1",
    });
    await Promise.resolve();

    expect(queue.add).toHaveBeenCalledWith(
      "derive",
      {
        attachmentId: "att-1",
        trace: expect.objectContaining({
          runId: expect.any(String),
          queuedAt: expect.any(Number),
        }),
        attribution: {
          actorType: "agent",
          actorId: "user-1",
          boardId: "board-1",
          apiTokenId: "token-1",
          agentSessionId: "session-1",
          runId: "run-1",
        },
      },
      expect.objectContaining({ jobId: "att-1" }),
    );
    expect(recentQueueJobs()[0]).toMatchObject({
      queue: "media",
      attribution: { apiTokenId: "token-1", agentSessionId: "session-1" },
    });
  });

  it("leaves a boot-recovery job without an attribution field", async () => {
    const queue = queueStub();
    const service = new TranscodeService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      queue as never,
    );
    service.enqueue("att-2");
    await Promise.resolve();

    expect(queue.add).toHaveBeenCalledWith(
      "transcode",
      {
        attachmentId: "att-2",
        trace: expect.objectContaining({
          runId: expect.any(String),
          queuedAt: expect.any(Number),
        }),
      },
      expect.objectContaining({ jobId: "att-2" }),
    );
    expect(recentQueueJobs()[0]?.attribution).toBeUndefined();
  });
});

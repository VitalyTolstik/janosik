import { recordHistoryEvent } from "@/common/journal-history.service";
import { inWorker, jobTrace, workerTrace } from "@/ops/queue-journal";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { AccountDeletionService } from "./account-deletion.service";
import { ConflictException } from "@nestjs/common";

jest.mock("@/common/journal-history.service", () => ({
  recordHistoryEvent: jest.fn(),
}));

function makePrisma() {
  return {
    securityAuditLog: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: "marker-1", userId: "user-1", targetId: "board-1" },
        ]),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({}),
    },
    board: {
      findUnique: jest.fn().mockResolvedValue({ deletedAt: null }),
    },
    boardMember: { count: jest.fn().mockResolvedValue(0) },
  } as unknown as PrismaService & {
    securityAuditLog: {
      findMany: jest.Mock;
      deleteMany: jest.Mock;
      create: jest.Mock;
    };
    board: { findUnique: jest.Mock };
    boardMember: { count: jest.Mock };
  };
}

describe("AccountDeletionService orphan-board reaper (TASK-166.6)", () => {
  it("does not erase an account re-enabled after the sweep selected it", async () => {
    const deleteUser = jest.fn();
    const tx = {
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn(),
      user: {
        findUnique: jest.fn().mockResolvedValue({ disabledAt: null }),
        delete: deleteUser,
      },
      securityAuditLog: {
        findFirst: jest.fn().mockResolvedValue({ createdAt: new Date(0) }),
      },
    };
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "user-1" }) },
      attachment: { findMany: jest.fn().mockResolvedValue([]) },
      dataExport: { findMany: jest.fn().mockResolvedValue([]) },
      apiToken: { findMany: jest.fn().mockResolvedValue([]) },
      boardMember: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: async (fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
    };
    const service = new AccountDeletionService(
      prisma as unknown as PrismaService,
      {} as never,
      {} as never,
      { invalidatePat: jest.fn() } as never,
    );
    await expect(
      service.deleteAccount("user-1", {}, new Date()),
    ).resolves.toBeNull();
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it("does not delete a board that gains a member under the lock", async () => {
    const prisma = makePrisma();
    const boards = {
      deleteBoard: jest
        .fn()
        .mockRejectedValue(new ConflictException("Board is no longer empty")),
    };
    const service = new AccountDeletionService(
      prisma,
      {} as never,
      boards as never,
      { invalidatePat: jest.fn() } as never,
    );
    await expect(
      service.cleanupOrphanBoards("user-1", ["board-1"]),
    ).resolves.toBe(0);
    expect(prisma.securityAuditLog.create).not.toHaveBeenCalled();
  });
  it("writes board.cleanup_failed after two failed inline attempts", async () => {
    const prisma = makePrisma();
    const boards = {
      deleteBoard: jest.fn().mockRejectedValue(new Error("still busy")),
    };
    const service = new AccountDeletionService(
      prisma,
      {} as never,
      boards as never,
      { invalidatePat: jest.fn() } as never,
    );

    await expect(
      service.cleanupOrphanBoards("user-1", ["board-1"]),
    ).resolves.toBe(0);
    expect(boards.deleteBoard).toHaveBeenCalledTimes(2);
    expect(prisma.securityAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "board.cleanup_failed",
          targetId: "board-1",
        }),
      }),
    );
  });

  it("isolates failed cleanup audits and counts only committed board deletions", async () => {
    const prisma = makePrisma();
    const history = jest.mocked(recordHistoryEvent);
    history.mockClear();
    prisma.securityAuditLog.create
      .mockRejectedValueOnce(new Error("private marker"))
      .mockRejectedValueOnce(new Error("private recovery"));
    const boards = { deleteBoard: jest.fn().mockResolvedValue(undefined) };
    const service = new AccountDeletionService(
      prisma,
      {} as never,
      boards as never,
      { invalidatePat: jest.fn() } as never,
    );
    for (const i of [1, 2, 3, 4]) {
      const inline = i % 2 === 1;
      if (inline) {
        boards.deleteBoard
          .mockRejectedValueOnce(new Error("busy"))
          .mockRejectedValueOnce(new Error("busy"));
      }
      const trace = workerTrace(jobTrace(), "memory");
      trace.workerId = "req-" + i;
      trace.context!.attemptId = "attempt-" + i;
      trace.refs!.push({ kind: "board", role: "target", id: "other" });
      const result = await inWorker(trace, () =>
        inline
          ? service.cleanupOrphanBoards("user-1", ["board-2"])
          : service.reapOrphanBoards(),
      );
      expect(result).toBe(inline ? 0 : 1);
      expect(trace.refs!.map((ref) => ref.id)).toEqual(
        inline ? ["other"] : ["other", "board-1"],
      );
    }
    expect(prisma.securityAuditLog.deleteMany).toHaveBeenCalledTimes(2);
    expect(history).toHaveBeenCalledTimes(4);
    for (const [index, [event, refs]] of history.mock.calls.entries()) {
      expect(event).toMatchObject({
        event: "audit.write",
        code: index < 2 ? "audit_gap" : "audit_recovered",
        level: index < 2 ? "error" : "info",
        context: {
          dependency: "audit",
          stage: "audit",
          count: 1,
          parentRequestId: "req-" + (index + 1),
          parentAttemptId: "attempt-" + (index + 1),
        },
      });
      const id = index % 2 === 0 ? "board-2" : "board-1";
      expect(refs).toContainEqual({
        kind: "board",
        role: "target",
        id,
        boardId: id,
      });
    }
    expect(JSON.stringify(history.mock.calls)).not.toMatch(/private|other/);
  });

  it("keeps the marker when deletion still fails", async () => {
    const prisma = makePrisma();
    const boards = {
      deleteBoard: jest.fn().mockRejectedValue(new Error("still busy")),
    };
    const service = new AccountDeletionService(
      prisma,
      {} as never,
      boards as never,
      { invalidatePat: jest.fn() } as never,
    );

    await expect(
      service.reapOrphanBoards(new Date(Date.now() + 60_000)),
    ).resolves.toBe(0);
    expect(prisma.securityAuditLog.deleteMany).not.toHaveBeenCalled();
    expect(prisma.securityAuditLog.create).not.toHaveBeenCalled();
  });

  it("deletes the board, removes the failure marker and records recovery", async () => {
    const prisma = makePrisma();
    const boards = { deleteBoard: jest.fn().mockResolvedValue(undefined) };
    const service = new AccountDeletionService(
      prisma,
      {} as never,
      boards as never,
      { invalidatePat: jest.fn() } as never,
    );

    await expect(
      service.reapOrphanBoards(new Date(Date.now() + 60_000)),
    ).resolves.toBe(1);
    expect(boards.deleteBoard).toHaveBeenCalledWith(
      "board-1",
      "user-1",
      expect.objectContaining({ actorType: "human" }),
      undefined,
      false,
      true,
    );
    expect(prisma.securityAuditLog.deleteMany).toHaveBeenCalled();
    expect(prisma.securityAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: "board.cleanup_recovered" }),
      }),
    );
  });

  function scheduleTx() {
    return {
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn().mockResolvedValue(1),
      user: { update: jest.fn().mockResolvedValue({}) },
      apiToken: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: "token-1", userId: "user-1", boardId: "board-1" },
          ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      boardMember: { findMany: jest.fn().mockResolvedValue([]) },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      agentSession: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      approvalRequest: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      card: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      securityAuditLog: { create: jest.fn().mockResolvedValue({}) },
    };
  }

  it("does not invalidate inside a caller-owned deletion transaction", async () => {
    const invalidatePat = jest.fn();
    const tx = scheduleTx();
    const service = new AccountDeletionService(
      {} as never,
      {} as never,
      {} as never,
      { invalidatePat } as never,
    );

    await service.scheduleInTransaction(tx as never, "user-1", "user-1", {});

    expect(tx.apiToken.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["token-1"] }, revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    // TASK-200.10: the schedule path takes the token's board lock before the
    // claim cleanup; the old direct update had no lock at all.
    expect(tx.$executeRaw).toHaveBeenCalled();
    // Clearing before commit would let a concurrent read refill the old key.
    expect(invalidatePat).not.toHaveBeenCalled();
  });

  it("invalidates only after the schedule transaction commits", async () => {
    const tx = scheduleTx();
    let committed = false;
    let invalidatedBeforeCommit = false;
    const invalidatePat = jest.fn(() => {
      if (!committed) invalidatedBeforeCommit = true;
    });
    const prisma = {
      $transaction: jest.fn(
        async (fn: (client: unknown) => Promise<unknown>) => {
          const result = await fn(tx);
          committed = true;
          return result;
        },
      ),
    };
    const service = new AccountDeletionService(
      prisma as never,
      {} as never,
      {} as never,
      { invalidatePat } as never,
    );

    await service.schedule("user-1", "user-1", {});

    expect(invalidatedBeforeCommit).toBe(false);
    expect(invalidatePat).toHaveBeenCalledTimes(1);
  });
});

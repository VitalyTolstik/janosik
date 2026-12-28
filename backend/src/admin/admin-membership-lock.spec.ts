import { AdminService } from "./admin.service";

describe("AdminService.addBoardMember membership lock", () => {
  it("adds the accepted membership through the user-locked board writer", async () => {
    const prisma = {
      board: { findFirst: jest.fn().mockResolvedValue({ id: "board-1" }) },
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: "user-1", email: "m@example.com" }),
      },
      boardMember: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const create = jest.fn().mockResolvedValue({});
    const tx = {
      ...prisma,
      adminUser: { findUnique: jest.fn().mockResolvedValue({ id: "admin-1" }) },
      boardMember: {
        findUnique: jest.fn().mockResolvedValue(null),
        create,
      },
    };
    const run = jest.fn(
      async (
        _boardId: string,
        fn: (client: unknown) => Promise<unknown>,
        _pause?: unknown,
        _options?: unknown,
      ) => fn(tx),
    );
    const service: {
      addBoardMember: AdminService["addBoardMember"];
      prisma: unknown;
      boardWrite: unknown;
      realtime: unknown;
      audit: jest.Mock;
    } = Object.create(AdminService.prototype);
    service.prisma = prisma;
    service.boardWrite = { run };
    service.realtime = { publishInvalidation: jest.fn() };
    service.audit = jest.fn().mockResolvedValue(undefined);

    await service.addBoardMember(
      "board-1",
      { email: "m@example.com", role: "MEMBER" },
      { id: "admin-1" } as never,
    );

    expect(run).toHaveBeenCalledWith(
      "board-1",
      expect.any(Function),
      undefined,
      { lockUserId: "user-1" },
    );
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        boardId: "board-1",
        userId: "user-1",
        acceptedAt: expect.any(Date),
      }),
    });
  });

  it.each([false, true])(
    "updates a member through the user-locked board writer (accepted: %s)",
    async (accepted) => {
      const prisma = {
        boardMember: {
          findFirst: jest.fn().mockResolvedValue({
            id: "member-1",
            userId: "user-1",
            role: "MEMBER",
            expiresAt: null,
            acceptedAt: accepted ? new Date() : null,
          }),
        },
      };
      const update = jest.fn().mockResolvedValue({});
      const tx = {
        board: { findFirst: jest.fn().mockResolvedValue({ id: "board-1" }) },
        adminUser: {
          findUnique: jest.fn().mockResolvedValue({ id: "admin-1" }),
        },
        boardMember: { ...prisma.boardMember, update },
      };
      const run = jest.fn(
        async (
          _boardId: string,
          fn: (client: unknown) => Promise<unknown>,
          _pause?: unknown,
          _options?: unknown,
        ) => fn(tx),
      );
      const service: {
        updateBoardMember: AdminService["updateBoardMember"];
        prisma: unknown;
        boardWrite: unknown;
        realtime: unknown;
        audit: jest.Mock;
      } = Object.create(AdminService.prototype);
      service.prisma = prisma;
      service.boardWrite = { run };
      const publish = jest.fn();
      const publishInvalidation = jest.fn();
      service.realtime = { publish, publishInvalidation };
      service.audit = jest.fn().mockResolvedValue(undefined);

      const change = accepted
        ? { role: "VIEWER" as const }
        : { accepted: true };
      await service.updateBoardMember("board-1", "member-1", change, {
        id: "admin-1",
      } as never);

      expect(run).toHaveBeenCalledWith(
        "board-1",
        expect.any(Function),
        undefined,
        { lockUserId: "user-1" },
      );
      expect(update).toHaveBeenCalledWith({
        where: { id: "member-1" },
        data: expect.objectContaining(
          accepted ? { role: "VIEWER" } : { acceptedAt: expect.any(Date) },
        ),
      });
      if (accepted) {
        expect(publish).toHaveBeenCalledWith("board-1", {
          type: "membership",
          boardId: "board-1",
          userId: "user-1",
          change: "updated",
        });
        expect(publish.mock.invocationCallOrder[0]).toBeGreaterThan(
          service.audit.mock.invocationCallOrder[0],
        );
        expect(publishInvalidation).not.toHaveBeenCalled();
      } else {
        expect(publishInvalidation).toHaveBeenCalledTimes(1);
        expect(publish).not.toHaveBeenCalled();
      }
    },
  );
});

import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { EmailTemplateService } from "@/ops/email-template.service";
import type { NotificationDeliveryService } from "@/mailer/notification-delivery.service";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { AttentionService } from "./attention.service";

interface RowFixture {
  id: string;
  userId: string;
  type: string;
  boardId: string | null;
  cardId: string | null;
  title: string;
  body: string | null;
  data: Prisma.JsonValue | null;
  readAt: Date | null;
  createdAt: Date;
}

interface GroupFixture {
  type: string;
  _count: { _all: number };
}

function row(overrides: Partial<RowFixture> = {}): RowFixture {
  return {
    id: "notification-1",
    userId: "user-1",
    type: "comment.mention",
    boardId: "board-1",
    cardId: null,
    title: "Mention",
    body: null,
    data: null,
    readAt: new Date(Date.UTC(2026, 10, 30, 12, 0, 0)),
    createdAt: new Date(Date.UTC(2026, 10, 30, 11, 0, 0)),
    ...overrides,
  };
}

function makePrisma(options: {
  accessible?: string[];
  existing?: RowFixture | null;
  updated?: number;
  grouped?: GroupFixture[];
}) {
  const findFirst = jest.fn().mockResolvedValue(options.existing ?? null);
  const updateMany = jest
    .fn()
    .mockResolvedValue({ count: options.updated ?? 0 });
  const groupBy = jest.fn().mockResolvedValue(options.grouped ?? []);
  const boardMemberFindMany = jest
    .fn()
    .mockResolvedValue(
      (options.accessible ?? ["board-1"]).map((boardId) => ({ boardId })),
    );
  const prisma = {
    boardMember: { findMany: boardMemberFindMany },
    board: { findMany: jest.fn().mockResolvedValue([]) },
    card: { findMany: jest.fn().mockResolvedValue([]) },
    attentionNotification: { findFirst, updateMany, groupBy },
  } as unknown as PrismaService;
  return {
    prisma,
    findFirst,
    updateMany,
    groupBy,
    boardMemberFindMany,
  };
}

function makeService(prisma: PrismaService) {
  const delivery = {
    kick: jest.fn().mockResolvedValue(undefined),
  } as unknown as NotificationDeliveryService;
  const templates = {
    attentionEmail: jest.fn(),
  } as unknown as EmailTemplateService;
  const realtime = { publishUser: jest.fn() };
  return {
    service: new AttentionService(
      prisma,
      delivery,
      templates,
      realtime as never,
    ),
    realtime,
  };
}

describe("AttentionService read model v2 (INBOX-02)", () => {
  describe("markUnread", () => {
    it("clears readAt and returns the updated DTO", async () => {
      const { prisma, updateMany } = makePrisma({
        existing: row(),
        updated: 1,
        grouped: [{ type: "comment.mention", _count: { _all: 1 } }],
      });
      const { service, realtime } = makeService(prisma);

      const result = await service.markUnread("user-1", "notification-1");

      expect(result).toMatchObject({
        id: "notification-1",
        category: "mention",
        readAt: null,
      });
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: "notification-1",
          userId: "user-1",
          readAt: { not: null },
        },
        data: { readAt: null },
      });
      expect(realtime.publishUser).toHaveBeenCalledWith("user-1", {
        type: "notification.unread",
        id: "notification-1",
        unreadCount: 1,
      });
    });

    it("is idempotent when the row is already unread", async () => {
      const { prisma, updateMany } = makePrisma({
        existing: row({ readAt: null }),
      });
      const { service, realtime } = makeService(prisma);

      const first = await service.markUnread("user-1", "notification-1");
      const second = await service.markUnread("user-1", "notification-1");

      expect(first.readAt).toBeNull();
      expect(second.readAt).toBeNull();
      expect(updateMany).not.toHaveBeenCalled();
      expect(realtime.publishUser).not.toHaveBeenCalled();
    });

    it("returns 404 for another user's row", async () => {
      const { prisma, updateMany } = makePrisma({ existing: null });
      const { service } = makeService(prisma);

      await expect(
        service.markUnread("user-2", "notification-1"),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("returns 404 for a row on a board the user left", async () => {
      const { prisma, updateMany } = makePrisma({
        accessible: [],
        existing: row(),
      });
      const { service } = makeService(prisma);

      await expect(
        service.markUnread("user-1", "notification-1"),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("allows an account-level row without a board membership check", async () => {
      const { prisma, updateMany, boardMemberFindMany } = makePrisma({
        accessible: [],
        existing: row({ boardId: null, type: "quota.exceeded" }),
      });
      const { service } = makeService(prisma);

      const result = await service.markUnread("user-1", "notification-1");

      expect(result.category).toBe("system");
      expect(boardMemberFindMany).not.toHaveBeenCalled();
      expect(updateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe("markRead SSE frame (INBOX-09)", () => {
    it("publishes the row id and the global unread total", async () => {
      const { prisma } = makePrisma({
        existing: row({ readAt: null }),
        updated: 1,
        grouped: [{ type: "comment.mention", _count: { _all: 2 } }],
      });
      const { service, realtime } = makeService(prisma);

      await service.markRead("user-1", "notification-1");

      expect(realtime.publishUser).toHaveBeenCalledWith("user-1", {
        type: "notification.read",
        id: "notification-1",
        unreadCount: 2,
      });
    });

    it("does not publish when the row was already read", async () => {
      const { prisma } = makePrisma({ existing: row() });
      const { service, realtime } = makeService(prisma);

      await service.markRead("user-1", "notification-1");

      expect(realtime.publishUser).not.toHaveBeenCalled();
    });
  });

  describe("markAllRead", () => {
    it("scopes the update to board and category, then returns unread counts", async () => {
      const { prisma, updateMany, groupBy } = makePrisma({
        updated: 2,
        grouped: [{ type: "card.assigned", _count: { _all: 2 } }],
      });
      const { service } = makeService(prisma);

      const result = await service.markAllRead("user-1", "board-1", "mentions");

      expect(result).toEqual({
        updated: 2,
        counts: { all: 2, mentions: 0, approvals: 0, system: 2 },
      });
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          userId: "user-1",
          readAt: null,
          boardId: "board-1",
          type: { in: ["comment.mention"] },
        },
        data: { readAt: expect.any(Date) },
      });
      const countsQuery = groupBy.mock.calls[0]![0] as {
        where: Record<string, unknown>;
      };
      expect(countsQuery.where).toEqual({
        userId: "user-1",
        boardId: "board-1",
        readAt: null,
      });
    });

    it("applies the system exclusion filter for the system category", async () => {
      const { prisma, updateMany } = makePrisma({});
      const { service } = makeService(prisma);

      await service.markAllRead("user-1", "board-1", "system");

      const query = updateMany.mock.calls[0]![0] as {
        where: Record<string, unknown>;
      };
      expect(query.where.type).toEqual({
        notIn: expect.arrayContaining([
          "comment.mention",
          "approval.requested",
        ]),
      });
    });

    it("marks every visible board and account row when no board or category is given", async () => {
      const { prisma, updateMany, groupBy } = makePrisma({
        accessible: ["board-1", "board-2"],
        updated: 1,
        grouped: [{ type: "approval.requested", _count: { _all: 1 } }],
      });
      const { service } = makeService(prisma);

      const result = await service.markAllRead("user-1");

      expect(result).toEqual({
        updated: 1,
        counts: { all: 1, mentions: 0, approvals: 1, system: 0 },
      });
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          userId: "user-1",
          readAt: null,
          OR: [{ boardId: null }, { boardId: { in: ["board-1", "board-2"] } }],
        },
        data: { readAt: expect.any(Date) },
      });
      const countsQuery = groupBy.mock.calls[0]![0] as {
        where: Record<string, unknown>;
      };
      expect(countsQuery.where).toEqual({
        userId: "user-1",
        OR: [{ boardId: null }, { boardId: { in: ["board-1", "board-2"] } }],
        readAt: null,
      });
    });

    it("treats a repeated mark-all as an idempotent 0-update", async () => {
      const counts = { all: 1, mentions: 0, approvals: 1, system: 0 };
      const { prisma, updateMany, groupBy } = makePrisma({
        updated: 1,
        grouped: [{ type: "approval.requested", _count: { _all: 1 } }],
      });
      updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      groupBy
        .mockResolvedValueOnce([
          { type: "approval.requested", _count: { _all: 1 } },
        ])
        .mockResolvedValueOnce([
          { type: "approval.requested", _count: { _all: 1 } },
        ]);
      const { service } = makeService(prisma);

      const first = await service.markAllRead("user-1", "board-1", "all");
      const second = await service.markAllRead("user-1", "board-1", "all");

      expect(first).toEqual({ updated: 1, counts });
      expect(second).toEqual({ updated: 0, counts });
    });

    it("keeps an explicit inaccessible board at 403", async () => {
      const { prisma, updateMany, groupBy } = makePrisma({
        accessible: ["board-2"],
      });
      const { service } = makeService(prisma);

      await expect(
        service.markAllRead("user-1", "board-1", "all"),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(updateMany).not.toHaveBeenCalled();
      expect(groupBy).not.toHaveBeenCalled();
    });

    it("publishes the authoritative remaining counts after read-all", async () => {
      const counts = { all: 1, mentions: 0, approvals: 1, system: 0 };
      const { prisma } = makePrisma({
        updated: 1,
        grouped: [{ type: "approval.requested", _count: { _all: 1 } }],
      });
      const { service, realtime } = makeService(prisma);

      await service.markAllRead("user-1", undefined, "all");

      expect(realtime.publishUser).toHaveBeenCalledWith("user-1", {
        type: "notification.read_all",
        category: "all",
        updated: 1,
        counts,
      });
    });

    it.each(["approval", "", "bogus"])(
      "rejects an unknown category %p with 400",
      async (category) => {
        const { prisma, updateMany, groupBy } = makePrisma({});
        const { service } = makeService(prisma);

        await expect(
          service.markAllRead("user-1", "board-1", category as never),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(updateMany).not.toHaveBeenCalled();
        expect(groupBy).not.toHaveBeenCalled();
      },
    );
  });
});

import { BadRequestException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { EmailTemplateService } from "@/ops/email-template.service";
import type { NotificationDeliveryService } from "@/mailer/notification-delivery.service";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { AttentionService } from "./attention.service";

interface RowFixture {
  id: string;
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

function row(
  id: string,
  type: string,
  overrides: Partial<RowFixture> = {},
): RowFixture {
  return {
    id,
    type,
    boardId: "board-1",
    cardId: null,
    title: type,
    body: null,
    data: null,
    readAt: null,
    createdAt: new Date(Date.UTC(2026, 10, 30, 12, 0, 0)),
    ...overrides,
  };
}

function makePrisma(options: {
  accessible?: string[];
  rows?: RowFixture[];
  unread?: number;
  grouped?: GroupFixture[];
}) {
  const findMany = jest.fn().mockResolvedValue(options.rows ?? []);
  const count = jest.fn().mockResolvedValue(options.unread ?? 0);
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
    attentionNotification: { findMany, count, groupBy },
  } as unknown as PrismaService;
  return { prisma, findMany, count, groupBy, boardMemberFindMany };
}

function makeService(prisma: PrismaService): AttentionService {
  const delivery = {
    kick: jest.fn().mockResolvedValue(undefined),
  } as unknown as NotificationDeliveryService;
  const templates = {
    attentionEmail: jest.fn(),
  } as unknown as EmailTemplateService;
  return new AttentionService(prisma, delivery, templates, {
    publishUser: jest.fn(),
  } as never);
}

const BOARD_FILTER = {
  OR: [{ boardId: null }, { boardId: { in: ["board-1"] } }],
};

describe("AttentionService list categories and counts (INBOX-01)", () => {
  it("returns every visible row by default and derives categories", async () => {
    const { prisma, count } = makePrisma({
      rows: [
        row("n1", "comment.mention"),
        row("n2", "approval.requested"),
        row("n3", "quota.exceeded", { boardId: null }),
      ],
      unread: 4,
      grouped: [
        { type: "comment.mention", _count: { _all: 2 } },
        { type: "approval.requested", _count: { _all: 1 } },
        { type: "quota.exceeded", _count: { _all: 1 } },
      ],
    });
    const service = makeService(prisma);

    const page = await service.list("user-1", {});

    expect(page.items.map((item) => item.category)).toEqual([
      "mention",
      "approval",
      "system",
    ]);
    expect(page.items.map((item) => item.id)).toEqual(["n1", "n2", "n3"]);
    expect(page.counts).toEqual({
      all: 4,
      mentions: 2,
      approvals: 1,
      system: 1,
    });
    expect(page.unreadCount).toBe(4);
    expect(page.unreadCount).toBe(page.counts.all);
    expect(page.nextCursor).toBeNull();
    // The All tab derives unreadCount from groupBy instead of a second count.
    expect(count).not.toHaveBeenCalled();

    const query = (prisma.attentionNotification.findMany as jest.Mock).mock
      .calls[0]![0] as Prisma.AttentionNotificationFindManyArgs;
    expect(query.where).toEqual({
      userId: "user-1",
      AND: [BOARD_FILTER],
    });
    expect(query.take).toBe(51);
    expect(query.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
  });

  it.each([
    [
      "mentions",
      { type: { in: ["comment.mention"] } },
      "comment.mention",
      { all: 1, mentions: 1, approvals: 0, system: 0 },
    ],
    [
      "approvals",
      {
        type: {
          in: [
            "approval.requested",
            "approval.decided",
            "approval.cancelled",
            "approval.consumed",
            "approval.expired",
            "agent.blocked",
            "agent.needs_human",
          ],
        },
      },
      "approval.requested",
      { all: 1, mentions: 0, approvals: 1, system: 0 },
    ],
    [
      "system",
      {
        type: {
          notIn: [
            "comment.mention",
            "approval.requested",
            "approval.decided",
            "approval.cancelled",
            "approval.consumed",
            "approval.expired",
            "agent.blocked",
            "agent.needs_human",
          ],
        },
      },
      "card.assigned",
      { all: 1, mentions: 0, approvals: 0, system: 1 },
    ],
  ])(
    "applies the %s filter to items and unreadCount but not counts",
    async (category, expectedTypeFilter, rowType, expectedCounts) => {
      const { prisma, findMany, count, groupBy } = makePrisma({
        rows: [row("n1", rowType)],
        unread: 1,
        grouped: [{ type: rowType, _count: { _all: 1 } }],
      });
      const service = makeService(prisma);

      const page = await service.list("user-1", {
        category: category as "mentions" | "approvals" | "system",
      });

      const query = findMany.mock
        .calls[0]![0] as Prisma.AttentionNotificationFindManyArgs;
      expect(query.where?.AND).toEqual([BOARD_FILTER, expectedTypeFilter]);
      expect(page.counts).toEqual(expectedCounts);
      expect(page.unreadCount).toBe(1);

      const unreadQuery = count.mock.calls[0]![0] as {
        where: Record<string, unknown>;
      };
      expect(unreadQuery.where).toEqual({
        userId: "user-1",
        ...BOARD_FILTER,
        readAt: null,
        ...expectedTypeFilter,
      });

      const countsQuery = groupBy.mock.calls[0]![0] as {
        where: Record<string, unknown>;
      };
      expect(countsQuery.where).toEqual({
        userId: "user-1",
        ...BOARD_FILTER,
        readAt: null,
      });
      expect(countsQuery.where).not.toHaveProperty("type");
    },
  );

  it("treats an explicit all filter like the default", async () => {
    const { prisma, findMany, groupBy } = makePrisma({});
    const service = makeService(prisma);

    await service.list("user-1", { category: "all" });

    const query = findMany.mock
      .calls[0]![0] as Prisma.AttentionNotificationFindManyArgs;
    expect(query.where?.AND).toEqual([BOARD_FILTER]);
    const countsQuery = groupBy.mock.calls[0]![0] as {
      where: Record<string, unknown>;
    };
    expect(countsQuery.where).not.toHaveProperty("type");
  });

  it.each(["approval", ""])(
    "rejects an unknown category %s with 400",
    async (category) => {
      const { prisma, findMany, count, groupBy } = makePrisma({});
      const service = makeService(prisma);

      await expect(
        service.list("user-1", { category: category as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findMany).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect(groupBy).not.toHaveBeenCalled();
    },
  );

  it("refuses an explicit board the user cannot access", async () => {
    const { prisma, findMany, count, groupBy } = makePrisma({
      accessible: ["board-2"],
    });
    const service = makeService(prisma);

    await expect(
      service.list("user-1", { boardId: "board-1" }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(findMany).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(groupBy).not.toHaveBeenCalled();
  });

  it("returns no rows or counts for a user who left every board", async () => {
    const { prisma, count, groupBy } = makePrisma({
      accessible: [],
      rows: [],
      grouped: [],
    });
    const service = makeService(prisma);

    const page = await service.list("user-1", {});

    expect(page.items).toEqual([]);
    expect(page.unreadCount).toBe(0);
    expect(page.counts).toEqual({
      all: 0,
      mentions: 0,
      approvals: 0,
      system: 0,
    });
    expect(count).not.toHaveBeenCalled();
    const countsQuery = groupBy.mock.calls[0]![0] as {
      where: Record<string, unknown>;
    };
    expect(countsQuery.where).toEqual({
      userId: "user-1",
      OR: [{ boardId: null }, { boardId: { in: [] } }],
      readAt: null,
    });
  });

  it("keeps cursor pagination stable and unreadCount independent of it", async () => {
    const rows = [
      row("n3", "comment.mention", {
        createdAt: new Date(Date.UTC(2026, 10, 30, 12, 0, 3)),
      }),
      row("n2", "approval.requested", {
        createdAt: new Date(Date.UTC(2026, 10, 30, 12, 0, 2)),
      }),
      row("n1", "card.assigned", {
        createdAt: new Date(Date.UTC(2026, 10, 30, 12, 0, 1)),
      }),
    ];
    const { prisma, findMany, count, groupBy } = makePrisma({
      rows,
      unread: 7,
      grouped: [
        { type: "comment.mention", _count: { _all: 1 } },
        { type: "approval.requested", _count: { _all: 1 } },
        { type: "card.assigned", _count: { _all: 1 } },
      ],
    });
    const service = makeService(prisma);

    const page = await service.list("user-1", { limit: 2 });

    expect(page.items.map((item) => item.id)).toEqual(["n3", "n2"]);
    expect(page.nextCursor).toBe(`${Date.UTC(2026, 10, 30, 12, 0, 2)}:n2`);
    expect(page.unreadCount).toBe(3);
    expect(page.counts.all).toBe(3);
    expect(findMany.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ take: 3 }),
    );
    const countsQuery = groupBy.mock.calls[0]![0] as {
      where: Record<string, unknown>;
    };
    expect(countsQuery.where).not.toHaveProperty("AND");
    expect(count).not.toHaveBeenCalled();
  });

  it("keeps counts unread and unchanged by unreadOnly or category", async () => {
    for (const query of [
      { unreadOnly: true, category: "mentions" as const },
      { unreadOnly: false },
      {},
    ]) {
      const { prisma, groupBy } = makePrisma({
        unread: 1,
        grouped: [{ type: "comment.mention", _count: { _all: 1 } }],
      });

      const page = await makeService(prisma).list("user-1", query);

      const countsQuery = groupBy.mock.calls[0]![0] as {
        where: Record<string, unknown>;
      };
      expect(countsQuery.where).toEqual({
        userId: "user-1",
        ...BOARD_FILTER,
        readAt: null,
      });
      expect(countsQuery.where).not.toHaveProperty("type");
      expect(page.counts).toEqual({
        all: 1,
        mentions: 1,
        approvals: 0,
        system: 0,
      });
      expect(page.unreadCount).toBe(1);
    }
  });

  it("puts an unknown persisted type in system in both DTO and counts", async () => {
    const { prisma } = makePrisma({
      rows: [row("n1", "legacy.unknown")],
      unread: 1,
      grouped: [{ type: "legacy.unknown", _count: { _all: 1 } }],
    });
    const service = makeService(prisma);

    const page = await service.list("user-1", {});

    expect(page.items[0]!.category).toBe("system");
    expect(page.counts).toEqual({
      all: 1,
      mentions: 0,
      approvals: 0,
      system: 1,
    });
    expect(page.unreadCount).toBe(1);
  });
});

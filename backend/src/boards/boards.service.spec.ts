import { ConflictException, HttpException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { AuthConfigResponse } from "@janosik/shared";
import { DEFAULT_BOARD_AGENT_POLICY } from "@janosik/shared";
import { CommandsService } from "@/commands/commands.service";
import { translateException } from "@/common/api-error";
import type { PrismaService } from "@/common/prisma/prisma.service";
import {
  isGuaranteedRollback,
  rollbackOnThrow,
} from "@/common/rollback-certainty";
import { invitationMailId } from "@/invitations/invitation-mail";
import { BoardsService } from "./boards.service";

describe("BoardsService.updateAgentPolicy", () => {
  const defaults = DEFAULT_BOARD_AGENT_POLICY;
  const custom = { ...defaults, maxCardsPerRun: 3 };

  function setup(agentPolicy: unknown, hosted = true) {
    const tx = {
      board: {
        findFirst: jest.fn().mockResolvedValue({
          agentPolicy,
          agentPolicyVersion: 4,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      activity: { create: jest.fn() },
    };
    const run = (_boardId: string, fn: (tx: unknown) => Promise<unknown>) =>
      rollbackOnThrow(() => fn(tx));
    const direct = jest.fn();
    const record = jest.fn();
    const read = jest.fn().mockResolvedValue({
      agentPolicy: null,
      agentPolicyVersion: 5,
      agentsPausedAt: null,
    });
    const service = new BoardsService(
      {
        board: { findFirst: read },
        activity: { findFirst: jest.fn().mockResolvedValue(null) },
      } as never,
      { run } as never,
      {} as never,
      {} as never,
      { record } as never,
      {} as never,
      {} as never,
      {} as never,
      hosted ? ({ direct } as never) : undefined,
    );
    const update = (policy: unknown, version = 4) =>
      service.updateAgentPolicy("b1", "u1", { policy, version });
    return { update, tx, direct, record, read };
  }

  it("allows a self-hosted reset without a policy gate", async () => {
    const { update, tx, record } = setup(custom, false);
    await expect(update(null)).resolves.toMatchObject({
      version: 5,
      policy: null,
    });
    expect(tx.activity.create).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["explicit defaults", null, defaults],
    ["reset", defaults, null],
    ["changed limit", defaults, custom],
    ["changed actions", custom, { ...custom, requireApprovalFor: [] }],
    ["reset of malformed data", {}, null],
  ] as const)(
    "checks %s once after the versioned write",
    async (_, before, after) => {
      const { update, tx, direct, record } = setup(before);
      await update(after);
      expect(direct).toHaveBeenCalledTimes(1);
      expect(direct).toHaveBeenCalledWith(tx, {
        operation: "board.agent-policy.update",
        actorId: "u1",
        boardId: "b1",
        apiTokenId: null,
      });
      expect(tx.activity.create).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["absent policy", null, null],
    ["identical policy", custom, { ...custom }],
    [
      "reordered actions",
      custom,
      {
        ...custom,
        requireApprovalFor: [...custom.requireApprovalFor].reverse(),
      },
    ],
  ] as const)(
    "retains versioning and audit without charging for %s",
    async (_, before, after) => {
      const { update, tx, direct, record } = setup(before);
      await update(after);
      expect(direct).not.toHaveBeenCalled();
      expect(tx.board.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            agentPolicyVersion: { increment: 1 },
          }),
        }),
      );
      expect(tx.activity.create).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
    },
  );

  it.each([3, 4])(
    "skips admission on a version conflict with %i",
    async (version) => {
      const { update, tx, direct, record } = setup(defaults);
      tx.board.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(update(custom, version)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(tx.board.updateMany).toHaveBeenCalledTimes(version === 4 ? 1 : 0);
      expect(direct).not.toHaveBeenCalled();
      expect(tx.activity.create).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    },
  );

  it("rolls back a denied change before activity or audit", async () => {
    const { update, tx, direct, record, read } = setup(defaults);
    const denial = new HttpException("Policy declined", 429);
    direct.mockRejectedValueOnce(denial);
    await expect(update(custom)).rejects.toBe(denial);
    expect(isGuaranteedRollback(denial)).toBe(true);
    expect(tx.board.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.activity.create).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});

/** TASK-101: the board list must not run a per-board card count. */
describe("BoardsService.listBoards", () => {
  it("counts cards in a constant number of queries", async () => {
    const memberships = [
      {
        boardId: "b1",
        role: "ADMIN",
        board: {
          id: "b1",
          title: "A",
          archivedAt: null,
          _count: { columns: 2 },
        },
      },
      {
        boardId: "b2",
        role: "MEMBER",
        board: {
          id: "b2",
          title: "B",
          archivedAt: null,
          _count: { columns: 1 },
        },
      },
    ];
    const count = jest.fn();
    const groupBy = jest.fn().mockResolvedValue([
      { columnId: "c1", _count: { _all: 3 } },
      { columnId: "c2", _count: { _all: 2 } },
    ]);
    const prisma = {
      boardMember: { findMany: jest.fn().mockResolvedValue(memberships) },
      card: { groupBy, count },
      column: {
        findMany: jest.fn().mockResolvedValue([
          { id: "c1", boardId: "b1" },
          { id: "c2", boardId: "b2" },
        ]),
      },
    } as unknown as PrismaService;

    const service = new BoardsService(
      prisma,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { load: jest.fn(), loadWithRevision: jest.fn() } as never,
      { kick: jest.fn() } as never,
      {} as never,
    );
    const summaries = await service.listBoards("u1");

    expect(count).not.toHaveBeenCalled();
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(summaries.map((summary) => summary.counters.cards)).toEqual([3, 2]);
  });
});

/**
 * TASK-156 (item 37): a pending invite must not swallow a material change.
 * An expired one (invisible in the feed) and a re-invite with a different
 * role/TTL both revive the row in the same transaction; only a truly
 * identical pending invite stays an idempotent no-op.
 */
describe("BoardsService.inviteMember — reviving a pending invite", () => {
  const invitee = { id: "u-invitee", email: "invitee@example.com" };
  const actorId = "u-owner";

  function makeService(existing: Record<string, unknown> | null) {
    const update = jest.fn();
    const tx = {
      user: { findFirst: jest.fn().mockResolvedValue(invitee) },
      boardMember: {
        findUnique: jest.fn().mockResolvedValue(existing),
        update,
        create: jest.fn(),
      },
      activity: { create: jest.fn() },
    };
    const prisma = {
      user: { findFirst: jest.fn().mockResolvedValue(invitee) },
    } as unknown as PrismaService;
    const boardWrite = {
      run: jest.fn((_boardId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
    };
    const service = new BoardsService(
      prisma,
      boardWrite as never,
      {} as never,
      {} as never,
      {} as never,
      { load: jest.fn(), loadWithRevision: jest.fn() } as never,
      { kick: jest.fn() } as never,
      {} as never,
    );
    return { service, update };
  }

  const dto = (
    role: "ADMIN" | "MEMBER" | "VIEWER",
    expiresAt?: string | null,
  ) => ({
    email: "Invitee@Example.com",
    role,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  });

  it("updates role/inviter/TTL when the role changed", async () => {
    const { service, update } = makeService({
      id: "m-1",
      acceptedAt: null,
      role: "MEMBER",
      expiresAt: null,
    });

    await service.inviteMember(
      "board-1",
      actorId,
      dto("VIEWER", "2030-01-01T00:00:00.000Z"),
    );

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "m-1" },
        data: {
          role: "VIEWER",
          expiresAt: new Date("2030-01-01T00:00:00.000Z"),
          invitedById: actorId,
        },
      }),
    );
  });

  it("revives an expired pending invite with the fresh role and TTL", async () => {
    const { service, update } = makeService({
      id: "m-1",
      acceptedAt: null,
      role: "VIEWER",
      expiresAt: new Date(Date.now() - 60_000),
    });

    await service.inviteMember(
      "board-1",
      actorId,
      dto("VIEWER", "2030-01-01T00:00:00.000Z"),
    );

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "m-1" },
        data: {
          role: "VIEWER",
          expiresAt: new Date("2030-01-01T00:00:00.000Z"),
          invitedById: actorId,
        },
      }),
    );
  });

  it("updates the TTL of a still-pending, unexpired VIEWER invite", async () => {
    const { service, update } = makeService({
      id: "m-1",
      acceptedAt: null,
      role: "VIEWER",
      expiresAt: new Date("2029-01-01T00:00:00.000Z"),
    });

    await service.inviteMember(
      "board-1",
      actorId,
      dto("VIEWER", "2031-01-01T00:00:00.000Z"),
    );

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "m-1" },
        data: {
          role: "VIEWER",
          expiresAt: new Date("2031-01-01T00:00:00.000Z"),
          invitedById: actorId,
        },
      }),
    );
  });

  it("keeps a truly identical pending invite an idempotent no-op", async () => {
    const { service, update } = makeService({
      id: "m-1",
      acceptedAt: null,
      role: "MEMBER",
      expiresAt: null,
    });

    await service.inviteMember("board-1", actorId, dto("MEMBER"));

    expect(update).not.toHaveBeenCalled();
  });

  it("still 409s an already-accepted member", async () => {
    const { service } = makeService({
      id: "m-1",
      acceptedAt: new Date(),
      role: "MEMBER",
      expiresAt: null,
    });

    await expect(
      service.inviteMember("board-1", actorId, dto("MEMBER")),
    ).rejects.toThrow(ConflictException);
  });
});

describe("BoardsService.inviteMember — invitation letter (INBOX-10)", () => {
  type TestInvitee = {
    id: string;
    email: string;
    emailVerifiedAt: Date | null;
    disabledAt: Date | null;
    locale: string | null;
  };
  const verifiedInvitee: TestInvitee = {
    id: "u-invitee",
    email: "invitee@example.com",
    emailVerifiedAt: new Date(),
    disabledAt: null,
    locale: "en",
  };
  const inviter = { displayName: "Alice", email: "alice@example.com" };
  const board = { title: "Launch" };

  function makeService(
    user: TestInvitee | null,
    existing: Record<string, unknown> | null,
    created: Record<string, unknown> | null = null,
    registrationFlow?: AuthConfigResponse["registrationFlow"],
  ) {
    const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const update = jest.fn().mockImplementation(async () => ({
      id: "m-1",
      boardId: "board-1",
      userId: user?.id,
      role: "VIEWER",
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      board,
      invitedBy: inviter,
    }));
    const findUser = jest.fn(({ where }: { where: Prisma.UserWhereInput }) =>
      Promise.resolve(
        user === null ||
          (where.emailVerifiedAt !== undefined &&
            user.emailVerifiedAt === null) ||
          (where.disabledAt === null && user.disabledAt !== null)
          ? null
          : user,
      ),
    );
    const findPending = jest.fn().mockResolvedValue([]);
    const tx = {
      user: { findFirst: findUser },
      boardMember: {
        findUnique: jest.fn().mockResolvedValue(existing),
        update,
        create: jest.fn().mockResolvedValue(created),
      },
      activity: { create: jest.fn() },
      notificationMail: { deleteMany, createMany },
    };
    const prisma = {
      user: tx.user,
      boardMember: { findMany: findPending },
    } as unknown as PrismaService;
    const boardWrite = {
      run: jest.fn((_boardId: string, fn: (tx: unknown) => Promise<unknown>) =>
        rollbackOnThrow(() => fn(tx)),
      ),
    };
    const kick = jest.fn().mockResolvedValue(undefined);
    const publishUser = jest.fn();
    const direct = jest.fn().mockResolvedValue(undefined);
    const service = new BoardsService(
      prisma,
      boardWrite as never,
      { publish: jest.fn(), publishUser } as never,
      {} as never,
      {} as never,
      { load: jest.fn(), loadWithRevision: jest.fn() } as never,
      { kick } as never,
      {} as never,
      { direct } as never,
      registrationFlow,
    );
    return {
      service,
      deleteMany,
      createMany,
      update,
      kick,
      publishUser,
      direct,
      findUser,
      findPending,
      tx,
    };
  }

  it("stages one deterministic letter for an eligible hosted account", async () => {
    const created = {
      id: "m-new",
      boardId: "board-1",
      userId: verifiedInvitee.id,
      role: "VIEWER",
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      createdAt: new Date(),
      board,
      invitedBy: inviter,
    };
    const { service, deleteMany, createMany, kick, publishUser } = makeService(
      verifiedInvitee,
      null,
      created,
      "email-first",
    );

    await service.inviteMember("board-1", "u-owner", {
      email: verifiedInvitee.email,
      role: "VIEWER",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });

    const id = invitationMailId(
      "m-new",
      "VIEWER",
      new Date("2030-01-01T00:00:00.000Z"),
    );
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        kind: "invitation",
        userId: verifiedInvitee.id,
        boardIds: { has: "board-1" },
        finishedAt: null,
        id: { not: id },
      },
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          id,
          kind: "invitation",
          userId: verifiedInvitee.id,
          boardIds: ["board-1"],
          message: expect.objectContaining({ to: verifiedInvitee.email }),
        }),
      ],
      skipDuplicates: true,
    });
    expect(publishUser).toHaveBeenCalledWith(
      verifiedInvitee.id,
      expect.objectContaining({ type: "invitation.created" }),
    );
    // INBOX-10: wake the durable dispatcher after the commit.
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it("does not stage a letter for an unverified account", async () => {
    const { service, deleteMany, createMany, kick, tx } = makeService(
      { ...verifiedInvitee, emailVerifiedAt: null },
      null,
      {
        id: "m-new",
        boardId: "board-1",
        userId: verifiedInvitee.id,
        role: "MEMBER",
        expiresAt: null,
        board,
        invitedBy: inviter,
      },
    );

    await service.inviteMember("board-1", "u-owner", {
      email: verifiedInvitee.email,
      role: "MEMBER",
    });

    expect(tx.boardMember.create).toHaveBeenCalledTimes(1);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown", null],
    ["unverified", { ...verifiedInvitee, emailVerifiedAt: null }],
    ["disabled", { ...verifiedInvitee, disabledAt: new Date() }],
  ] as const)(
    "returns the same hosted no-op when the recipient is %s",
    async (_, user) => {
      const { service, createMany, kick, publishUser, direct, tx } =
        makeService(user, null, null, "email-first");
      const dto = { email: verifiedInvitee.email, role: "MEMBER" } as const;
      const response = {
        userId: "",
        displayName: null,
        email: verifiedInvitee.email,
        role: dto.role,
        expiresAt: null,
        avatarColor: null,
        avatarPath: null,
      };

      await expect(
        service.inviteMember("board-1", "u-owner", dto),
      ).resolves.toEqual({
        response,
        consumeApproval: true,
      });
      expect(direct).toHaveBeenCalledTimes(1);
      expect(direct).toHaveBeenCalledWith(tx, {
        operation: "member.invite",
        actorId: "u-owner",
        apiTokenId: null,
        boardId: "board-1",
        previousExpiry: "absent",
        expiresAt: null,
      });
      direct.mockRejectedValueOnce(new HttpException("Policy declined", 429));
      await expect(
        service.inviteMember("board-1", "u-owner", dto),
      ).resolves.toEqual({
        response,
        consumeApproval: false,
      });

      expect(tx.boardMember.findUnique).not.toHaveBeenCalled();
      expect(tx.boardMember.create).not.toHaveBeenCalled();
      expect(tx.activity.create).not.toHaveBeenCalled();
      expect(createMany).not.toHaveBeenCalled();
      expect(kick).not.toHaveBeenCalled();
      expect(publishUser).not.toHaveBeenCalled();
    },
  );

  it("rechecks hosted eligibility inside the board write transaction", async () => {
    const { service, findUser, tx } = makeService(
      verifiedInvitee,
      null,
      null,
      "email-first",
    );
    findUser.mockResolvedValueOnce(verifiedInvitee).mockResolvedValueOnce(null);

    await service.inviteMember("board-1", "u-owner", {
      email: verifiedInvitee.email,
      role: "MEMBER",
    });

    expect(findUser).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          id: verifiedInvitee.id,
          email: { equals: verifiedInvitee.email, mode: "insensitive" },
          emailVerifiedAt: { not: null },
          disabledAt: null,
        },
      }),
    );
    expect(tx.boardMember.create).not.toHaveBeenCalled();
  });

  it("lists hosted pending invites only for active verified accounts", async () => {
    const { service, findPending } = makeService(
      null,
      null,
      null,
      "email-first",
    );

    await service.listPendingInvitations("board-1");

    expect(findPending).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          boardId: "board-1",
          acceptedAt: null,
          user: { emailVerifiedAt: { not: null }, disabledAt: null },
        },
      }),
    );
  });

  it("uses the same identity for a repeated pending invitation", async () => {
    const existing = {
      id: "m-1",
      boardId: "board-1",
      userId: verifiedInvitee.id,
      role: "MEMBER",
      expiresAt: null,
      acceptedAt: null,
      board,
      invitedBy: inviter,
    };
    const { service, createMany, update } = makeService(
      verifiedInvitee,
      existing,
    );

    await service.inviteMember("board-1", "u-owner", {
      email: verifiedInvitee.email,
      role: "MEMBER",
    });

    expect(update).not.toHaveBeenCalled();
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0]![0].data[0].id).toBe(
      invitationMailId("m-1", "MEMBER", null),
    );
  });
});

describe("BoardsService.updateMember — invitation mail (INBOX-10)", () => {
  const user = {
    id: "u-1",
    email: "invitee@example.com",
    displayName: null,
    avatarColor: null,
    avatarPath: null,
    emailVerifiedAt: new Date(),
    disabledAt: null,
    locale: "en",
  };

  function makeService(
    member: Record<string, unknown>,
    updated: Record<string, unknown>,
  ) {
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      boardMember: {
        findUnique: jest.fn().mockResolvedValue(member),
        update: jest.fn().mockResolvedValue(updated),
      },
      activity: { create: jest.fn() },
      notificationMail: { deleteMany, createMany },
    };
    const kick = jest.fn().mockResolvedValue(undefined);
    const service = new BoardsService(
      {} as PrismaService,
      {
        run: jest.fn(
          (_boardId: string, fn: (client: unknown) => Promise<unknown>) =>
            fn(tx),
        ),
      } as never,
      { publish: jest.fn(), publishUser: jest.fn() } as never,
      {} as never,
      {} as never,
      { load: jest.fn(), loadWithRevision: jest.fn() } as never,
      { kick } as never,
      {} as never,
    );
    return { service, deleteMany, createMany, kick };
  }

  const base = {
    id: "m-1",
    boardId: "board-1",
    userId: "u-1",
    role: "MEMBER",
    expiresAt: null,
    invitedById: "owner",
    user,
    board: { title: "Launch" },
    invitedBy: { displayName: "Owner", email: "owner@example.com" },
  };

  it("re-stages and kicks for a pending invitation edit", async () => {
    const member = { ...base, acceptedAt: null, role: "MEMBER" };
    const updated = { ...member, role: "ADMIN" };
    const { service, deleteMany, createMany, kick } = makeService(
      member,
      updated,
    );

    await service.updateMember("board-1", "owner", "u-1", {
      role: "ADMIN",
    });

    expect(deleteMany).toHaveBeenCalled();
    expect(createMany).toHaveBeenCalled();
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it("does not stage or kick for an accepted member edit", async () => {
    const member = {
      ...base,
      acceptedAt: new Date(),
      role: "MEMBER",
    };
    const updated = { ...member, role: "VIEWER" };
    const { service, deleteMany, createMany, kick } = makeService(
      member,
      updated,
    );

    await service.updateMember("board-1", "owner", "u-1", {
      role: "VIEWER",
    });

    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
  });
});

describe("BoardsService.leaveBoard (TASK-177.2)", () => {
  function makeService(
    role: "ADMIN" | "MEMBER" | "VIEWER",
    otherAdmins = 0,
    options: { memberMissing?: boolean; boardMissing?: boolean } = {},
  ) {
    const member = {
      id: "m-1",
      boardId: "board-1",
      userId: "u-1",
      role,
      acceptedAt: new Date(),
      user: { email: "user@example.com" },
    };
    const remove = jest.fn().mockResolvedValue({});
    const activity = jest.fn().mockResolvedValue({});
    const count = jest.fn().mockResolvedValue(otherAdmins);
    const tx = {
      board: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            options.boardMissing === true ? null : { id: "board-1" },
          ),
      },
      boardMember: {
        findUnique: jest
          .fn()
          .mockResolvedValue(options.memberMissing === true ? null : member),
        count,
        delete: remove,
      },
      activity: { create: activity },
    };
    const boardWrite = {
      run: jest.fn((_boardId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
    };
    const realtime = { publish: jest.fn() };
    const service = new BoardsService(
      {} as unknown as PrismaService,
      boardWrite as never,
      realtime as never,
      {} as never,
      {} as never,
      { load: jest.fn(), loadWithRevision: jest.fn() } as never,
      { kick: jest.fn() } as never,
      {} as never,
    );
    return { service, remove, activity, realtime, count };
  }

  it("removes the membership, records member_left and publishes SSE", async () => {
    const { service, remove, activity, realtime } = makeService("MEMBER");

    await service.leaveBoard("board-1", "u-1");

    expect(remove).toHaveBeenCalledWith({ where: { id: "m-1" } });
    expect(activity).toHaveBeenCalledWith({
      data: expect.objectContaining({
        boardId: "board-1",
        type: "member_left",
        actorId: "u-1",
        details: {
          userId: "u-1",
          email: "user@example.com",
          role: "MEMBER",
        },
      }),
    });
    expect(realtime.publish).toHaveBeenCalledWith("board-1", {
      type: "membership",
      boardId: "board-1",
      userId: "u-1",
      change: "left",
    });
  });

  it("is idempotent and does not publish twice when the row is already gone", async () => {
    const { service, remove, activity, realtime } = makeService("MEMBER", 0, {
      memberMissing: true,
    });

    await expect(service.leaveBoard("board-1", "u-1")).resolves.toBeUndefined();

    expect(remove).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    expect(realtime.publish).not.toHaveBeenCalled();
  });

  it("counts only active admins in the last-admin guard", async () => {
    const { service, count } = makeService("ADMIN", 0);

    await expect(service.leaveBoard("board-1", "u-1")).rejects.toMatchObject({
      response: { code: "last_admin" },
    });

    expect(count).toHaveBeenCalledWith({
      where: {
        boardId: "board-1",
        role: "ADMIN",
        userId: { not: "u-1" },
        acceptedAt: { not: null },
        OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
      },
    });
  });

  it("404s a missing board even when the membership is absent", async () => {
    const { service } = makeService("MEMBER", 0, { boardMissing: true });

    await expect(service.leaveBoard("board-1", "u-1")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("refuses the last ADMIN with a clear last_admin code", async () => {
    const { service, remove, activity, realtime } = makeService("ADMIN", 0);

    await expect(service.leaveBoard("board-1", "u-1")).rejects.toMatchObject({
      response: { code: "last_admin", action: "leave" },
    });
    expect(remove).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    expect(realtime.publish).not.toHaveBeenCalled();
  });

  it("lets an ADMIN leave once another accepted admin exists", async () => {
    const { service, remove } = makeService("ADMIN", 1);

    await service.leaveBoard("board-1", "u-1");

    expect(remove).toHaveBeenCalled();
  });
});

describe("BoardsService.createBoard — transaction locks", () => {
  function setup() {
    const order: string[] = [];
    // Let the real starter writer reach PAT plan classification. No command
    // persistence is needed to observe all authorization reads.
    const stop = new Error("Reached command classification");
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{}]),
      apiToken: {
        findUnique: jest.fn().mockResolvedValue({ revokedAt: null }),
      },
      agentSession: { findUnique: jest.fn().mockResolvedValue(null) },
      $executeRaw: jest.fn(async (...args: unknown[]) => {
        order.push(`lock:${String(args[1])}`);
        return 1;
      }),
      boardMember: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(async () => {
          order.push("membership");
          return {};
        }),
      },
      board: {
        create: jest.fn().mockResolvedValue({ id: "board-1" }),
        findUnique: jest.fn().mockResolvedValue({ agentsPausedAt: null }),
        findFirst: jest.fn().mockRejectedValue(stop),
      },
      boardCardKeyNamespace: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: "ns-1",
          prefix: "BRD",
          boardId: "board-1",
          lastNumber: 0,
          backfillCompletedAt: new Date(),
        }),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
    } as unknown as PrismaService;
    const commands = new CommandsService(
      prisma,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const policy = { createBoards: jest.fn() };
    const service = new BoardsService(
      prisma,
      {} as never,
      {} as never,
      { notifyLimitExceeded: jest.fn() } as never,
      {} as never,
      { load: jest.fn(), loadWithRevision: jest.fn() } as never,
      { kick: jest.fn() } as never,
      commands,
      policy as never,
    );
    jest
      .spyOn(service, "getAggregate")
      .mockResolvedValue({ id: "board-1" } as never);
    return { service, order, tx, policy, stop };
  }

  it("checks a starter PAT once before the board policy and command plan", async () => {
    const { service, tx, policy, stop } = setup();
    await expect(
      service.createBoard(
        "user-1",
        { title: "Board", template: "starter" },
        {
          via: "pat",
          apiTokenId: "pat-1",
        },
      ),
    ).rejects.toBe(stop);
    expect(
      tx.$queryRaw.mock.calls.filter(([, id]) => id === "pat-1"),
    ).toHaveLength(1);
    expect(tx.apiToken.findUnique).toHaveBeenCalledTimes(1);
    expect(tx.board.findUnique).toHaveBeenCalledTimes(1);
    expect(policy.createBoards).toHaveBeenCalledTimes(1);
    expect(tx.board.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      policy.createBoards.mock.invocationCallOrder[0],
    );
  });

  it("rejects an unrelated agent session before the board policy", async () => {
    const { service, policy } = setup();
    await expect(
      service.createBoard(
        "user-1",
        { title: "Board", template: "starter" },
        {
          via: "pat",
          apiTokenId: "pat-1",
          agentSessionId: "old-session",
        },
      ),
    ).rejects.toMatchObject({ response: { code: "agent_session_invalid" } });
    expect(policy.createBoards).not.toHaveBeenCalled();
  });

  it("takes the user-membership lock before inserting the owner membership", async () => {
    const { service, tx, order } = setup();
    await service.createBoard("user-1", { title: "Board" });

    // Prefix reservation takes the global key-namespace lock before the
    // membership insert; neither lock may precede the user-membership key.
    expect(order).toEqual([
      "lock:user-memberships:user-1",
      "lock:janosik:board-card-key-prefix",
      "membership",
    ]);
    // A new board has no old cards to backfill, so live allocation must not
    // be blocked by a NULL completion marker.
    expect(tx.boardCardKeyNamespace.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        boardId: "board-1",
        backfillCompletedAt: expect.any(Date),
      }),
    });
  });
});

describe("BoardsService.createBoard — L24 rollback proof", () => {
  function setupTimeout() {
    const timeout = Object.assign(
      new Error("Transaction already closed after timeout"),
      { code: "P2028" },
    );
    const prisma = {
      $transaction: jest.fn().mockRejectedValue(timeout),
    } as unknown as PrismaService;
    const attention = { notifyLimitExceeded: jest.fn().mockResolvedValue(0) };
    const service = new BoardsService(
      prisma,
      {} as never,
      {} as never,
      attention as never,
      {} as never,
      { load: jest.fn(), loadWithRevision: jest.fn() } as never,
      { kick: jest.fn() } as never,
      {} as never,
    );

    return { service, timeout, attention };
  }

  it("marks a write-transaction P2028 as a guaranteed rollback", async () => {
    const { service, timeout, attention } = setupTimeout();
    await expect(service.createBoard("u1", { title: "Board" })).rejects.toBe(
      timeout,
    );
    expect(isGuaranteedRollback(timeout)).toBe(true);
    expect(attention.notifyLimitExceeded).toHaveBeenCalled();
  });

  it("marks the retryable starter timeout itself as a guaranteed rollback", async () => {
    const { service } = setupTimeout();
    const failure = await service
      .createBoard("u1", { title: "Board", template: "starter" })
      .catch((error: unknown) => error);
    expect(translateException(failure, "test")).toMatchObject({
      status: 503,
      body: { code: "board_write_timeout", retryable: true },
    });
    expect(isGuaranteedRollback(failure)).toBe(true);
  });
});

import { randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  AttentionNotificationPage,
  AttentionNotificationType,
  NotificationCategoryFilter,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

const OWNER_EMAIL = "inbox01-owner@example.com";
const MEMBER_EMAIL = "inbox01-member@example.com";
const OUTSIDER_EMAIL = "inbox01-outsider@example.com";
const PASSWORD = "correct horse battery";

/**
 * INBOX-01 — category filter, derived DTO category and one-query counts.
 *
 * The wire-type lists here are deliberately literal (not imported from the
 * shared map) so the suite pins the public contract independently of the
 * implementation under test.
 */
const MENTION_TYPES: AttentionNotificationType[] = ["comment.mention"];
const APPROVAL_TYPES: AttentionNotificationType[] = [
  "approval.requested",
  "approval.decided",
  "approval.cancelled",
  "approval.consumed",
  "approval.expired",
  "agent.blocked",
  "agent.needs_human",
];
const SYSTEM_TYPES: AttentionNotificationType[] = [
  "card.assigned",
  "claim.expired",
  "quota.exceeded",
  "token.revoked",
];
const ALL_TYPES = [...MENTION_TYPES, ...APPROVAL_TYPES, ...SYSTEM_TYPES];

describe("Inbox category counts (INBOX-01, e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ownerSession: string;
  let ownerId: string;
  let memberSession: string;
  let memberId: string;
  let outsiderSession: string;
  let boardId: string;
  let foreignBoardId: string;
  let seedSeq = 0;

  const server = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    await wipeAll(prisma);

    const owner = await register(OWNER_EMAIL, "Owner");
    ownerSession = owner.token;
    ownerId = owner.id;
    const member = await register(MEMBER_EMAIL, "Member");
    memberSession = member.token;
    memberId = member.id;
    outsiderSession = (await register(OUTSIDER_EMAIL, "Outsider")).token;

    boardId = await createBoard(ownerSession, "Inbox board");
    foreignBoardId = await createBoard(outsiderSession, "Foreign board");
    await inviteAndAccept(MEMBER_EMAIL, "MEMBER", memberSession);

    // One row per wire type on the owner's board, with distinct timestamps so
    // cursor pagination is deterministic.
    for (const type of ALL_TYPES) {
      await seed(ownerId, boardId, type);
    }
    // Account-level event: visible in the global inbox, excluded by boardId.
    await seed(ownerId, null, "quota.exceeded");
    // A board the owner cannot access must never leak into rows or counts.
    await seed(ownerId, foreignBoardId, "comment.mention");
  });

  afterAll(async () => {
    await wipeAll(prisma);
    await app.close();
  });

  async function register(
    email: string,
    displayName: string,
  ): Promise<{ token: string; id: string }> {
    const response = await server()
      .post("/api/v1/auth/register")
      .send({ email, password: PASSWORD, displayName })
      .expect(201);
    return {
      token: response.body.accessToken as string,
      id: response.body.user.id as string,
    };
  }

  async function createBoard(session: string, title: string): Promise<string> {
    return server()
      .post("/api/v1/boards")
      .set(auth(session))
      .send({ title })
      .expect(201)
      .then((res) => res.body.id as string);
  }

  async function inviteAndAccept(
    email: string,
    role: "ADMIN" | "MEMBER",
    inviteeSession: string,
  ): Promise<void> {
    await server()
      .post(`/api/v1/boards/${boardId}/members`)
      .set(auth(ownerSession))
      .send({ email, role })
      .expect(201);
    const invitation = await server()
      .get("/api/v1/invitations")
      .set(auth(inviteeSession))
      .expect(200)
      .then(
        (res) =>
          (res.body as Array<{ id: string; boardId: string }>).find(
            (row) => row.boardId === boardId,
          )!.id,
      );
    await server()
      .post(`/api/v1/invitations/${invitation}/accept`)
      .set(auth(inviteeSession))
      .expect(200);
  }

  async function seed(
    userId: string,
    scope: string | null,
    type: string,
    options: { readAt?: Date | null; createdAt?: Date } = {},
  ): Promise<void> {
    const createdAt =
      options.createdAt ?? new Date(Date.now() - seedSeq++ * 1_000);
    await prisma.attentionNotification.create({
      data: {
        userId,
        boardId: scope,
        type,
        dedupKey: `inbox01:${type}:${randomUUID()}`,
        title: `Title ${type}`,
        body: null,
        readAt: options.readAt ?? null,
        createdAt,
      },
    });
  }

  async function list(
    session: string,
    query: Record<string, string> = {},
  ): Promise<AttentionNotificationPage> {
    return server()
      .get("/api/v1/users/me/notifications")
      .set(auth(session))
      .query(query)
      .expect(200)
      .then((res) => res.body as AttentionNotificationPage);
  }

  it("derives a category for every type and filters rows per tab", async () => {
    const all = await list(ownerSession, { boardId, limit: "100" });

    expect(all.items).toHaveLength(ALL_TYPES.length);
    expect(new Set(all.items.map((row) => row.type))).toEqual(
      new Set(ALL_TYPES),
    );
    expect(
      Object.fromEntries(all.items.map((row) => [row.type, row.category])),
    ).toEqual({
      "approval.requested": "approval",
      "approval.decided": "approval",
      "approval.cancelled": "approval",
      "approval.consumed": "approval",
      "approval.expired": "approval",
      "agent.blocked": "approval",
      "agent.needs_human": "approval",
      "comment.mention": "mention",
      "card.assigned": "system",
      "claim.expired": "system",
      "quota.exceeded": "system",
      "token.revoked": "system",
    });
    expect(all.counts).toEqual({
      all: 12,
      mentions: 1,
      approvals: 7,
      system: 4,
    });
    expect(all.unreadCount).toBe(12);
    expect(all.counts.all).toBe(all.unreadCount);

    // Counts are a second, independent query over the same board scope and
    // are not narrowed by the selected tab.
    const cases: Array<{
      filter: NotificationCategoryFilter;
      types: AttentionNotificationType[];
      count: number;
    }> = [
      { filter: "mentions", types: MENTION_TYPES, count: 1 },
      { filter: "approvals", types: APPROVAL_TYPES, count: 7 },
      { filter: "system", types: SYSTEM_TYPES, count: 4 },
    ];
    for (const { filter, types, count } of cases) {
      const page = await list(ownerSession, { boardId, category: filter });
      expect(page.items.map((row) => row.type).sort()).toEqual(
        [...types].sort(),
      );
      expect(page.items.every((row) => row.boardId === boardId)).toBe(true);
      expect(page.counts).toEqual(all.counts);
      expect(page.unreadCount).toBe(count);
      expect(
        await prisma.attentionNotification.count({
          where: { userId: ownerId, boardId, type: { in: types } },
        }),
      ).toBe(count);
    }

    const explicitAll = await list(ownerSession, {
      boardId,
      category: "all",
    });
    expect(explicitAll.items).toEqual(all.items);
  });

  it.each([
    "approval",
    "mention",
    "bogus",
    "Mentions",
    "mentions,approvals",
    "system ",
  ])("rejects unknown category %s with 400", async (category) => {
    await server()
      .get("/api/v1/users/me/notifications")
      .set(auth(ownerSession))
      .query({ category })
      .expect(400);
  });

  it("rejects blank and repeated category parameters with 400", async () => {
    await server()
      .get("/api/v1/users/me/notifications")
      .set(auth(ownerSession))
      .query("category=")
      .expect(400);
    await server()
      .get("/api/v1/users/me/notifications")
      .set(auth(ownerSession))
      .query("category=mentions&category=mentions")
      .expect(400);
  });

  it("keeps cursor pagination stable across category counts", async () => {
    const seen = new Set<string>();
    const pages: AttentionNotificationPage[] = [];
    let cursor: string | null = null;
    do {
      const page = await list(ownerSession, {
        boardId,
        limit: "5",
        ...(cursor === null ? {} : { cursor }),
      });
      pages.push(page);
      for (const item of page.items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      expect(page.unreadCount).toBe(12);
      expect(page.counts).toEqual({
        all: 12,
        mentions: 1,
        approvals: 7,
        system: 4,
      });
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(pages.map((page) => page.items.length)).toEqual([5, 5, 2]);
    expect(seen.size).toBe(12);
    expect(pages.at(-1)!.nextCursor).toBeNull();
  });

  it("paginates a category filter without gaps", async () => {
    const seen = new Set<string>();
    const lengths: number[] = [];
    let cursor: string | null = null;
    do {
      const page = await list(ownerSession, {
        boardId,
        category: "approvals",
        limit: "3",
        ...(cursor === null ? {} : { cursor }),
      });
      lengths.push(page.items.length);
      for (const item of page.items) {
        expect(item.category).toBe("approval");
        expect(APPROVAL_TYPES).toContain(item.type);
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      expect(page.unreadCount).toBe(7);
      expect(page.counts).toEqual({
        all: 12,
        mentions: 1,
        approvals: 7,
        system: 4,
      });
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(lengths).toEqual([3, 3, 1]);
    expect(seen.size).toBe(7);
  });

  it("keeps counts unread and scopes them to live membership", async () => {
    // Read the mention and one approval: category-unread and page-unread
    // diverge, which is exactly what the tabs need to report honestly.
    await prisma.attentionNotification.updateMany({
      where: { userId: ownerId, boardId, type: "comment.mention" },
      data: { readAt: new Date() },
    });
    await prisma.attentionNotification.updateMany({
      where: { userId: ownerId, boardId, type: "approval.requested" },
      data: { readAt: new Date() },
    });

    const all = await list(ownerSession, { boardId, limit: "100" });
    expect(all.items).toHaveLength(12);
    expect(all.counts).toEqual({
      all: 10,
      mentions: 0,
      approvals: 6,
      system: 4,
    });
    expect(all.unreadCount).toBe(10);
    expect(all.counts.all).toBe(all.unreadCount);

    const unread = await list(ownerSession, {
      boardId,
      limit: "100",
      unreadOnly: "true",
    });
    expect(unread.items).toHaveLength(10);
    expect(unread.counts).toEqual(all.counts);
    expect(unread.unreadCount).toBe(10);
    expect(unread.counts.approvals).toBe(
      await prisma.attentionNotification.count({
        where: {
          userId: ownerId,
          boardId,
          readAt: null,
          type: { in: APPROVAL_TYPES },
        },
      }),
    );

    const unreadMentions = await list(ownerSession, {
      boardId,
      unreadOnly: "true",
      category: "mentions",
    });
    expect(unreadMentions.items).toHaveLength(0);
    expect(unreadMentions.unreadCount).toBe(0);
    expect(unreadMentions.counts).toEqual(all.counts);

    // Global scope: the quota row is visible, the foreign board is not.
    const global = await list(ownerSession, { limit: "100" });
    expect(global.items.every((row) => row.boardId !== foreignBoardId)).toBe(
      true,
    );
    expect(global.counts).toEqual({
      all: 11,
      mentions: 0,
      approvals: 6,
      system: 5,
    });
    expect(global.unreadCount).toBe(11);
  });

  it("returns prototype-key persisted types through the system filter", async () => {
    const inherited = ["constructor", "toString", "__proto__"];
    for (const type of inherited) {
      await seed(ownerId, boardId, type);
    }

    const system = await list(ownerSession, {
      boardId,
      category: "system",
      limit: "100",
    });

    expect(system.items).toHaveLength(7);
    expect(system.items.every((row) => row.category === "system")).toBe(true);
    expect(
      system.items.filter((row) => inherited.includes(row.type)),
    ).toHaveLength(3);
    expect(system.counts).toEqual({
      all: 13,
      mentions: 0,
      approvals: 6,
      system: 7,
    });
    expect(system.unreadCount).toBe(7);
  });

  it("hides rows and counts after membership removal", async () => {
    for (const type of MENTION_TYPES) {
      await seed(memberId, boardId, type);
    }
    await seed(memberId, boardId, "approval.requested");
    await seed(memberId, boardId, "card.assigned");

    const before = await list(memberSession, { boardId, limit: "100" });
    expect(before.items).toHaveLength(3);
    expect(before.counts).toEqual({
      all: 3,
      mentions: 1,
      approvals: 1,
      system: 1,
    });
    expect(before.unreadCount).toBe(3);

    await server()
      .delete(`/api/v1/boards/${boardId}/members/${memberId}`)
      .set(auth(ownerSession))
      .expect(200);

    const afterGlobal = await list(memberSession, { limit: "100" });
    expect(afterGlobal.items).toHaveLength(0);
    expect(afterGlobal.unreadCount).toBe(0);
    expect(afterGlobal.counts).toEqual({
      all: 0,
      mentions: 0,
      approvals: 0,
      system: 0,
    });

    await server()
      .get("/api/v1/users/me/notifications")
      .set(auth(memberSession))
      .query({ boardId })
      .expect(403);
  });
});

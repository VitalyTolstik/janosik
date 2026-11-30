import { randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  AttentionNotificationDto,
  AttentionNotificationPage,
  AttentionNotificationReadAllResponse,
  CreateUserTokenResponse,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

const OWNER_EMAIL = "inbox02-owner@example.com";
const MEMBER_EMAIL = "inbox02-member@example.com";
const OUTSIDER_EMAIL = "inbox02-outsider@example.com";
const PASSWORD = "correct horse battery";

/**
 * INBOX-02 — read model v2: unread undo, scoped read-all and mark-on-open
 * primitives. Rows are seeded directly so the suite can pin every category
 * and board scope without depending on fan-out timing.
 */
describe("Inbox read model v2 (INBOX-02, e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ownerSession: string;
  let ownerId: string;
  let memberSession: string;
  let memberId: string;
  let outsiderSession: string;
  let ownerPat: string;
  let boardId: string;
  let secondBoardId: string;
  let foreignBoardId: string;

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

    boardId = await createBoard(ownerSession, "Read model board");
    secondBoardId = await createBoard(ownerSession, "Second board");
    foreignBoardId = await createBoard(outsiderSession, "Foreign board");
    await inviteAndAccept(MEMBER_EMAIL, "MEMBER", memberSession);
    ownerPat = (await createToken("read-model-agent")).token;

    // Board A: one row per category.
    await seed(ownerId, boardId, "comment.mention");
    await seed(ownerId, boardId, "approval.requested");
    await seed(ownerId, boardId, "card.assigned");
    // Another accessible board and an account-level row.
    await seed(ownerId, secondBoardId, "comment.mention");
    await seed(ownerId, null, "quota.exceeded");
    // A row on a board the owner cannot access.
    await seed(ownerId, foreignBoardId, "comment.mention");
    // Member rows used for the removal contract.
    await seed(memberId, boardId, "comment.mention");
    await seed(memberId, boardId, "card.assigned");
  });

  beforeEach(async () => {
    await prisma.attentionNotification.updateMany({
      where: { userId: { in: [ownerId, memberId] } },
      data: { readAt: null },
    });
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

  async function createToken(name: string): Promise<CreateUserTokenResponse> {
    return server()
      .post("/api/v1/users/me/tokens")
      .set(auth(ownerSession))
      .send({ name, expiresAt: null, scopePreset: "worker", trustedCi: false })
      .expect(201)
      .then((res) => res.body as CreateUserTokenResponse);
  }

  async function seed(
    userId: string,
    scope: string | null,
    type: string,
    readAt: Date | null = null,
  ): Promise<string> {
    const created = await prisma.attentionNotification.create({
      data: {
        userId,
        boardId: scope,
        type,
        dedupKey: `inbox02:${type}:${randomUUID()}`,
        title: `Title ${type}`,
        body: null,
        readAt,
        createdAt: new Date(Date.now() - Math.random() * 1_000_000),
      },
    });
    return created.id;
  }

  async function idOf(
    userId: string,
    scope: string | null,
    type: string,
  ): Promise<string> {
    const found = await prisma.attentionNotification.findFirstOrThrow({
      where: { userId, boardId: scope, type },
      select: { id: true },
    });
    return found.id;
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

  async function readAll(
    session: string,
    body: { boardId?: string; category?: string },
  ): Promise<AttentionNotificationReadAllResponse> {
    return server()
      .post("/api/v1/users/me/notifications/read-all")
      .set(auth(session))
      .send(body)
      .expect(200)
      .then((res) => res.body as AttentionNotificationReadAllResponse);
  }

  it("toggles one row read/unread idempotently and rejects foreign/PAT callers", async () => {
    const id = await idOf(ownerId, boardId, "comment.mention");

    const read = await server()
      .post(`/api/v1/users/me/notifications/${id}/read`)
      .set(auth(ownerSession))
      .expect(200)
      .then((res) => res.body as AttentionNotificationDto);
    expect(read.readAt).toEqual(expect.any(Number));

    const unread = await server()
      .post(`/api/v1/users/me/notifications/${id}/unread`)
      .set(auth(ownerSession))
      .expect(200)
      .then((res) => res.body as AttentionNotificationDto);
    expect(unread).toMatchObject({
      id,
      category: "mention",
      readAt: null,
    });

    const repeated = await server()
      .post(`/api/v1/users/me/notifications/${id}/unread`)
      .set(auth(ownerSession))
      .expect(200)
      .then((res) => res.body as AttentionNotificationDto);
    expect(repeated.id).toBe(id);
    expect(repeated.readAt).toBeNull();

    await server()
      .post(`/api/v1/users/me/notifications/${id}/unread`)
      .set(auth(outsiderSession))
      .expect(404);
    await server()
      .post(`/api/v1/users/me/notifications/${id}/unread`)
      .set(auth(ownerPat))
      .expect(403);
    await server()
      .post("/api/v1/users/me/notifications/read-all")
      .set(auth(ownerPat))
      .send({ boardId })
      .expect(403);
  });

  it("covers the mark-on-open contract primitives", async () => {
    const id = await idOf(ownerId, boardId, "approval.requested");
    const untouched = await idOf(ownerId, boardId, "card.assigned");

    // Plain left click: mark read, then navigate. The row leaves the unread
    // list immediately; repeating the request keeps the original timestamp.
    const first = await server()
      .post(`/api/v1/users/me/notifications/${id}/read`)
      .set(auth(ownerSession))
      .expect(200)
      .then((res) => res.body as AttentionNotificationDto);
    const repeated = await server()
      .post(`/api/v1/users/me/notifications/${id}/read`)
      .set(auth(ownerSession))
      .expect(200)
      .then((res) => res.body as AttentionNotificationDto);
    expect(repeated.readAt).toBe(first.readAt);

    const unreadList = await list(ownerSession, {
      boardId,
      unreadOnly: "true",
    });
    expect(unreadList.items.some((row) => row.id === id)).toBe(false);
    // Cmd/Ctrl/middle click sends no read request: the other row stays unread.
    expect(unreadList.items.some((row) => row.id === untouched)).toBe(true);

    // Full-page undo: mark unread restores the row and the unread count.
    await server()
      .post(`/api/v1/users/me/notifications/${id}/unread`)
      .set(auth(ownerSession))
      .expect(200);
    const restored = await list(ownerSession, {
      boardId,
      unreadOnly: "true",
    });
    expect(restored.items.some((row) => row.id === id)).toBe(true);
  });

  it("scopes read-all by board and category and returns stable counts", async () => {
    const mentions = await readAll(ownerSession, {
      boardId,
      category: "mentions",
    });
    expect(mentions).toEqual({
      updated: 1,
      counts: { all: 2, mentions: 0, approvals: 1, system: 1 },
    });

    const repeated = await readAll(ownerSession, {
      boardId,
      category: "mentions",
    });
    expect(repeated).toEqual({ updated: 0, counts: mentions.counts });

    const afterMentions = await list(ownerSession, {
      boardId,
      unreadOnly: "true",
    });
    expect(afterMentions.counts).toEqual(mentions.counts);
    expect(afterMentions.unreadCount).toBe(2);

    const approvals = await readAll(ownerSession, {
      boardId,
      category: "approvals",
    });
    expect(approvals).toEqual({
      updated: 1,
      counts: { all: 1, mentions: 0, approvals: 0, system: 1 },
    });

    const system = await readAll(ownerSession, {
      boardId,
      category: "system",
    });
    expect(system).toEqual({
      updated: 1,
      counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
    });

    const explicitAll = await readAll(ownerSession, {
      boardId,
      category: "all",
    });
    expect(explicitAll).toEqual({ updated: 0, counts: system.counts });

    // The second board was outside the board-scoped calls and stays unread.
    const second = await list(ownerSession, { boardId: secondBoardId });
    expect(second.counts).toEqual({
      all: 1,
      mentions: 1,
      approvals: 0,
      system: 0,
    });
    expect(second.unreadCount).toBe(1);

    // Global read-all covers every visible board plus the account row, and
    // never the foreign board (otherwise updated would be 3).
    const global = await readAll(ownerSession, {});
    expect(global).toEqual({
      updated: 2,
      counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
    });
    const afterGlobal = await list(ownerSession, { unreadOnly: "true" });
    expect(afterGlobal.items).toHaveLength(0);
    expect(afterGlobal.counts).toEqual(global.counts);
  });

  it("rejects unknown categories and inaccessible board scopes", async () => {
    for (const category of ["approval", "mention", "bogus", ""]) {
      await server()
        .post("/api/v1/users/me/notifications/read-all")
        .set(auth(ownerSession))
        .send({ boardId, category })
        .expect(400);
    }
    await server()
      .post("/api/v1/users/me/notifications/read-all")
      .set(auth(ownerSession))
      .send({ boardId, category: ["mentions"] })
      .expect(400);

    await server()
      .post("/api/v1/users/me/notifications/read-all")
      .set(auth(ownerSession))
      .send({ boardId: foreignBoardId })
      .expect(403);
    await server()
      .post("/api/v1/users/me/notifications/read-all")
      .set(auth(outsiderSession))
      .send({ boardId })
      .expect(403);

    // Global rows/counts exclude the foreign-board row.
    const global = await list(ownerSession);
    expect(global.counts).toEqual({
      all: 5,
      mentions: 2,
      approvals: 1,
      system: 2,
    });
  });

  it("hides every read path after the member is removed", async () => {
    const memberRow = await idOf(memberId, boardId, "comment.mention");

    const before = await list(memberSession, { boardId });
    expect(before.counts).toEqual({
      all: 2,
      mentions: 1,
      approvals: 0,
      system: 1,
    });

    await server()
      .post(`/api/v1/users/me/notifications/${memberRow}/read`)
      .set(auth(memberSession))
      .expect(200);
    await server()
      .post(`/api/v1/users/me/notifications/${memberRow}/unread`)
      .set(auth(memberSession))
      .expect(200);

    await server()
      .delete(`/api/v1/boards/${boardId}/members/${memberId}`)
      .set(auth(ownerSession))
      .expect(200);

    await server()
      .post(`/api/v1/users/me/notifications/${memberRow}/read`)
      .set(auth(memberSession))
      .expect(404);
    await server()
      .post(`/api/v1/users/me/notifications/${memberRow}/unread`)
      .set(auth(memberSession))
      .expect(404);
    await server()
      .post("/api/v1/users/me/notifications/read-all")
      .set(auth(memberSession))
      .send({ boardId })
      .expect(403);

    const global = await readAll(memberSession, {});
    expect(global).toEqual({
      updated: 0,
      counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
    });
    const after = await list(memberSession);
    expect(after.items).toHaveLength(0);
    expect(after.counts).toEqual(global.counts);
  });
});

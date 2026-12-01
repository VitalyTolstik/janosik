import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { Board } from "@janosik/shared";
import { mentionMarkdown } from "@janosik/shared";
import type {
  AttentionNotificationDto,
  AttentionNotificationPage,
  CreateUserTokenResponse,
} from "@janosik/shared";

import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { MaintenanceService } from "@/ops/maintenance.service";
import { wipeAll } from "./support/wipe";

const OWNER_EMAIL = "inbox11-owner@example.com";
const MEMBER_EMAIL = "inbox11-member@example.com";
const OUTSIDER_EMAIL = "inbox11-outsider@example.com";
const PASSWORD = "correct horse battery";

/**
 * INBOX-11 — card lifecycle cleanup and legacy/deleted rendering context.
 *
 * One board holds every card-scoped attention type (mention, agent blocker,
 * claim expiry, single-card assignment). Deleting the card must remove all of
 * them and their queued letters in the same transaction, leave unrelated
 * rows alone, and never revive them on restore. The list DTO must distinguish
 * a live card, a deleted card and an archived board so the UI can render the
 * "Card deleted" / "Archived board" tags without a dead deep link.
 */
describe("Card lifecycle attention cleanup (INBOX-11, e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: { token: string; id: string };
  let member: { token: string; id: string };
  let outsider: { token: string; id: string };
  let boardId: string;
  let agentToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    await wipeAll(prisma);

    owner = await register(OWNER_EMAIL, "Owner");
    member = await register(MEMBER_EMAIL, "Member");
    outsider = await register(OUTSIDER_EMAIL, "Outsider");

    boardId = await server()
      .post("/api/v1/boards")
      .set(auth(owner.token))
      .send({ title: "Lifecycle board" })
      .expect(201)
      .then((res) => res.body.id as string);

    await invite(MEMBER_EMAIL, member.token);
    await command({
      type: "ADD_COLUMN",
      newColumnId: "col-1",
      title: "Todo",
    });
    agentToken = (await createToken("inbox11-agent")).token;
  });

  afterAll(async () => {
    await wipeAll(prisma);
    await app.close();
  });

  const server = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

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

  async function invite(email: string, inviteeSession: string): Promise<void> {
    await server()
      .post(`/api/v1/boards/${boardId}/members`)
      .set(auth(owner.token))
      .send({ email, role: "MEMBER" })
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
      .set(auth(owner.token))
      .send({ name, expiresAt: null, scopePreset: "worker", trustedCi: false })
      .expect(201)
      .then((res) => res.body as CreateUserTokenResponse);
  }

  async function command(
    action: Record<string, unknown>,
    token: string = owner.token,
    targetBoard = boardId,
  ): Promise<void> {
    await server()
      .post(`/api/v1/boards/${targetBoard}/commands`)
      .set(auth(token))
      .send({
        commandId: randomUUID(),
        action: { boardId: targetBoard, at: Date.now(), ...action },
      })
      .expect(200);
  }

  async function createCard(
    title: string,
    columnId = "col-1",
    targetBoard = boardId,
  ): Promise<string> {
    const cardId = randomUUID();
    await command(
      {
        type: "ADD_CARD",
        newCardId: cardId,
        columnId,
        title,
      },
      owner.token,
      targetBoard,
    );
    return cardId;
  }

  async function board(): Promise<Board> {
    return server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(owner.token))
      .expect(200)
      .then((res) => res.body as Board);
  }

  /** Poll the DB instead of assuming the fire-and-forget fan-out is done. */
  async function waitFor<T>(
    read: () => Promise<T | null>,
    timeoutMs = 5_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await read();
      if (value !== null) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("INBOX-11 e2e: timed out waiting for a row");
  }

  async function rowsForCard(cardId: string) {
    return prisma.attentionNotification.findMany({
      where: { cardId },
      select: { id: true, attentionMailId: true, type: true, userId: true },
    });
  }

  async function waitForCardRows(cardId: string) {
    return waitFor(async () => {
      const rows = await rowsForCard(cardId);
      const types = new Set(rows.map((row) => row.type));
      return types.has("comment.mention") &&
        types.has("agent.blocked") &&
        types.has("claim.expired") &&
        types.has("card.assigned")
        ? rows
        : null;
    });
  }

  async function inbox(
    token: string,
    query = "",
  ): Promise<AttentionNotificationPage> {
    return server()
      .get(`/api/v1/users/me/notifications${query}`)
      .set(auth(token))
      .expect(200)
      .then((res) => res.body as AttentionNotificationPage);
  }

  it("fills cardId for every new card-scoped row", async () => {
    const cardId = await createCard("Lifecycle target");
    await createLifecycleRows(cardId);

    const rows = await waitForCardRows(cardId);
    expect(new Set(rows.map((row) => row.type))).toEqual(
      new Set([
        "comment.mention",
        "agent.blocked",
        "claim.expired",
        "card.assigned",
      ]),
    );
    expect(rows.every((row) => row.attentionMailId !== null)).toBe(true);
  });

  async function createLifecycleRows(cardId: string): Promise<void> {
    await server()
      .post(`/api/v1/cards/${cardId}/comments`)
      .set(auth(owner.token))
      .send({
        text: `Lifecycle ${mentionMarkdown("Member", member.id)}`,
      })
      .expect(201);
    await server()
      .post(`/api/v1/cards/${cardId}/comments`)
      .set(auth(agentToken))
      .send({ text: "Blocked on lifecycle evidence", kind: "blocker" })
      .expect(201);
    await command(
      {
        type: "CLAIM_CARD",
        cardId,
        claimedBy: owner.id,
        leaseUntil: Date.now() + 60_000,
      },
      agentToken,
    );
    await prisma.card.update({
      where: { id: cardId },
      data: { leaseUntil: new Date(Date.now() - 1_000) },
    });
    await app.get(MaintenanceService).sweepClaims();
    await command({
      type: "SET_CARD_ASSIGN",
      cardId,
      assigneeId: member.id,
    });
  }

  it("deletes every card-scoped row and letter on DELETE_CARD, without reviving on restore", async () => {
    const cardId = await createCard("Deleted lifecycle target");
    const keepCardId = await createCard("Unrelated lifecycle target");
    await createLifecycleRows(cardId);
    // An unrelated card's assignment must survive the cleanup.
    await command({
      type: "SET_CARD_ASSIGN",
      cardId: keepCardId,
      assigneeId: member.id,
    });
    const keptRows = await waitFor(async () => {
      const rows = await rowsForCard(keepCardId);
      return rows.length > 0 ? rows : null;
    });
    const rows = await waitForCardRows(cardId);
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const mailIds = rows.flatMap((row) =>
      row.attentionMailId === null ? [] : [row.attentionMailId],
    );
    expect(mailIds).toHaveLength(rows.length);
    expect(
      await prisma.notificationMail.count({ where: { id: { in: mailIds } } }),
    ).toBe(mailIds.length);

    const snapshot = (await board()).cards[cardId];
    expect(snapshot).toBeDefined();
    const before = await inbox(member.token);
    expect(before.items.some((row) => row.cardId === cardId)).toBe(true);

    // A row written before the cardId column was populated is matched through
    // its `data.cardId` snapshot in the same delete transaction.
    const legacy = await prisma.attentionNotification.create({
      data: {
        userId: member.id,
        boardId,
        type: "comment.mention",
        dedupKey: `comment.mention:legacy-delete-${randomUUID()}:${member.id}`,
        title: "Legacy mention",
        body: null,
        data: { cardId, commentId: "legacy-delete" },
        attentionMailId: `inbox11-legacy-mail-${randomUUID()}`,
      },
    });

    await command({ type: "DELETE_CARD", cardId });

    // Rows and their queued letters are gone in the same transaction.
    await waitFor(async () =>
      (await rowsForCard(cardId)).length === 0 ? true : null,
    );
    expect(
      await prisma.attentionNotification.findUnique({
        where: { id: legacy.id },
      }),
    ).toBeNull();
    expect(
      await prisma.notificationMail.count({ where: { id: { in: mailIds } } }),
    ).toBe(0);
    // No leak across cards: the other card's assignment is untouched.
    expect(await rowsForCard(keepCardId)).toHaveLength(keptRows.length);

    const after = await inbox(member.token);
    expect(after.items.some((row) => row.cardId === cardId)).toBe(false);
    const unreadInDb = await prisma.attentionNotification.count({
      where: {
        userId: member.id,
        readAt: null,
        boardId,
      },
    });
    expect(after.counts.all).toBe(unreadInDb);

    // A restore brings the card back, never the notifications. The UI must
    // not show a stale "Card deleted" row after the card is live again.
    await command({
      type: "RESTORE_CARD",
      card: snapshot,
      columnId: "col-1",
      index: 0,
    });
    const restored = await prisma.card.findUniqueOrThrow({
      where: { id: cardId },
    });
    expect(restored.deletedAt).toBeNull();
    expect(await rowsForCard(cardId)).toHaveLength(0);
  });

  it("reports deleted legacy rows and archived boards without a card link target", async () => {
    const cardId = await createCard("Legacy deleted target");
    await command({ type: "DELETE_CARD", cardId });

    // Simulates a row written before the column/backfill existed: the card
    // reference lives only in the JSON snapshot.
    const legacy = await prisma.attentionNotification.create({
      data: {
        userId: member.id,
        boardId,
        type: "comment.mention",
        dedupKey: `comment.mention:legacy-${randomUUID()}:${member.id}`,
        title: "Mention",
        body: "Legacy mention",
        data: {
          cardId,
          commentId: "legacy-comment",
          cardTitle: "Legacy deleted target",
          boardTitle: "Lifecycle board",
        },
      },
    });
    // An even older row without any card id cannot be resolved at all.
    const unresolved = await prisma.attentionNotification.create({
      data: {
        userId: member.id,
        boardId,
        type: "agent.blocked",
        dedupKey: `agent.blocked:legacy-${randomUUID()}:${member.id}`,
        title: "Blocked",
        body: "Legacy blocker",
        data: { kind: "blocker" },
      },
    });

    const page = await inbox(member.token, "?limit=100");
    const byId = new Map(page.items.map((row) => [row.id, row]));
    expect(byId.get(legacy.id)).toMatchObject({
      cardId,
      cardState: "deleted",
      boardArchived: false,
    });
    expect(byId.get(unresolved.id)).toMatchObject({
      cardId: null,
      cardState: "deleted",
      boardArchived: false,
    });

    // Marking a legacy deleted-card row read must keep the same lifecycle
    // context; the client replaces its row with this DTO.
    const readLegacy = await server()
      .post(`/api/v1/users/me/notifications/${legacy.id}/read`)
      .set(auth(member.token))
      .expect(200)
      .then((res) => res.body as AttentionNotificationDto);
    expect(readLegacy).toMatchObject({
      cardId,
      cardState: "deleted",
      boardArchived: false,
    });

    // A live card on the same board reports the normal state.
    const liveCardId = await createCard("Live context card");
    await server()
      .post(`/api/v1/cards/${liveCardId}/comments`)
      .set(auth(owner.token))
      .send({ text: `Live ${mentionMarkdown("Member", member.id)}` })
      .expect(201);
    const live = await waitFor(async () => {
      const page = await inbox(member.token, "?limit=100");
      return page.items.find((row) => row.cardId === liveCardId) ?? null;
    });
    expect(live).toMatchObject({ cardState: "live", boardArchived: false });

    await command({ type: "ARCHIVE_BOARD" });
    const archived = await inbox(member.token, "?limit=100");
    const archivedRow = archived.items.find((row) => row.id === live.id);
    expect(archivedRow).toMatchObject({
      cardId: liveCardId,
      cardState: "live",
      boardArchived: true,
    });
    await command({ type: "UNARCHIVE_BOARD" });

    // Another user still cannot see the member's row.
    expect(
      (await inbox(outsider.token, "?limit=100")).items.some(
        (row) => row.id === legacy.id,
      ),
    ).toBe(false);
  });

  it("keeps an archived card live after DELETE_COLUMN moves it to the orphan column", async () => {
    await command({
      type: "ADD_COLUMN",
      newColumnId: "col-archive",
      title: "Archive source",
    });
    const cardId = await createCard("Archived card", "col-archive");
    await command({ type: "ARCHIVE_CARD", cardId });
    const row = await prisma.attentionNotification.create({
      data: {
        userId: member.id,
        boardId,
        type: "comment.mention",
        cardId,
        dedupKey: `comment.mention:archived-column-${randomUUID()}:${member.id}`,
        title: "Archived card mention",
        body: null,
        data: {
          cardId,
          commentId: "archived-column-comment",
          cardTitle: "Archived card",
          boardTitle: "Lifecycle board",
        },
      },
    });

    await command({ type: "DELETE_COLUMN", columnId: "col-archive" });

    const archived = await prisma.card.findUniqueOrThrow({
      where: { id: cardId },
      select: {
        archivedAt: true,
        deletedAt: true,
        column: { select: { deletedAt: true } },
      },
    });
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.deletedAt).toBeNull();
    expect(archived.column.deletedAt).not.toBeNull();

    const page = await inbox(member.token, "?limit=100");
    expect(page.items.find((item) => item.id === row.id)).toMatchObject({
      cardId,
      cardState: "live",
      boardArchived: false,
    });
  });

  it("clears every board row on soft-delete and does not revive them on restore", async () => {
    const secondBoardId = await server()
      .post("/api/v1/boards")
      .set(auth(owner.token))
      .send({ title: "Second lifecycle board" })
      .expect(201)
      .then((res) => res.body.id as string);
    await command(
      { type: "ADD_COLUMN", newColumnId: "col-b2", title: "Todo" },
      owner.token,
      secondBoardId,
    );
    const cardId = await createCard(
      "Board delete card",
      "col-b2",
      secondBoardId,
    );
    const mailId = `inbox11-board-mail-${randomUUID()}`;
    const row = await prisma.attentionNotification.create({
      data: {
        userId: owner.id,
        boardId: secondBoardId,
        type: "agent.blocked",
        cardId,
        dedupKey: `agent.blocked:board-delete-${randomUUID()}:${owner.id}`,
        title: "Blocked on board delete",
        body: null,
        data: { cardId, kind: "blocker" },
        attentionMailId: mailId,
      },
    });
    await prisma.notificationMail.create({
      data: {
        id: mailId,
        kind: "attention",
        userId: owner.id,
        boardIds: [secondBoardId],
        message: { to: OWNER_EMAIL, subject: "Board delete", html: "<p>x</p>" },
      },
    });

    await server()
      .delete(`/api/v1/boards/${secondBoardId}`)
      .set(auth(owner.token))
      .expect(200);

    expect(
      await prisma.attentionNotification.findUnique({ where: { id: row.id } }),
    ).toBeNull();
    expect(
      await prisma.notificationMail.findUnique({ where: { id: mailId } }),
    ).toBeNull();

    // A restore (admin path) clears the tombstone but cannot recreate a row
    // that was removed with the board. Simulate the restore at the row level
    // so the test stays independent from the master-admin contour.
    await prisma.board.update({
      where: { id: secondBoardId },
      data: { deletedAt: null },
    });
    const page = await inbox(owner.token, `?boardId=${secondBoardId}`);
    expect(page.items).toHaveLength(0);
    expect(page.counts.all).toBe(0);
  });

  it("cleans a deleted column's cards and purges leftover rows with the card", async () => {
    const columnCard = await createCard("Column cleanup card");
    const purgeCard = await createCard("Purge cleanup card");
    await server()
      .post(`/api/v1/cards/${columnCard}/comments`)
      .set(auth(owner.token))
      .send({ text: `Column ${mentionMarkdown("Member", member.id)}` })
      .expect(201);
    await waitFor(async () =>
      (await rowsForCard(columnCard)).length > 0 ? true : null,
    );

    // A row left over by a pre-INBOX-11 process must still disappear when the
    // card is hard-purged after the retention window.
    await command({ type: "DELETE_CARD", cardId: purgeCard });
    const leftover = await prisma.attentionNotification.create({
      data: {
        userId: member.id,
        boardId,
        type: "claim.expired",
        cardId: purgeCard,
        dedupKey: `claim.expired:leftover-${randomUUID()}:${member.id}`,
        title: "Claim expired",
        body: null,
        data: { cardId: purgeCard },
        attentionMailId: `inbox11-mail-${randomUUID()}`,
      },
    });
    await prisma.notificationMail.create({
      data: {
        id: leftover.attentionMailId!,
        kind: "attention",
        userId: member.id,
        boardIds: [boardId],
        message: { to: MEMBER_EMAIL, subject: "Leftover", html: "<p>x</p>" },
      },
    });

    await command({
      type: "DELETE_COLUMN",
      columnId: "col-1",
    });
    await waitFor(async () =>
      (await rowsForCard(columnCard)).length === 0 ? true : null,
    );

    await app.get(MaintenanceService).purgeSoftDeleted(0);

    expect(
      await prisma.attentionNotification.findUnique({
        where: { id: leftover.id },
      }),
    ).toBeNull();
    expect(
      await prisma.notificationMail.findUnique({
        where: { id: leftover.attentionMailId! },
      }),
    ).toBeNull();
  });
});

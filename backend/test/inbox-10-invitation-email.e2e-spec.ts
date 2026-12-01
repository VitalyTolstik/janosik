import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { invitationMailId } from "@/invitations/invitation-mail";
import { MailerService } from "@/mailer/mailer.service";
import { NotificationDeliveryService } from "@/mailer/notification-delivery.service";
import { wipeAll } from "./support/wipe";

const OWNER_EMAIL = "inbox10-owner@example.com";
const INVITEE_EMAIL = "inbox10-invitee@example.com";
const PASSWORD = "correct horse battery";
const LINK = "/inbox?tab=invitations";

/**
 * INBOX-10: transactional invitation e-mail.
 *
 * The letter is staged with the pending `BoardMember` row and sent only to an
 * existing, verified account. It follows no notification preference and needs
 * no current membership. The deterministic outbox id is the retry/resend
 * dedupe; accept/decline cancels anything still queued. The in-app invitation
 * feed is unchanged.
 */
describe("Invitation email (INBOX-10, e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let mailer: MailerService;
  let delivery: NotificationDeliveryService;
  /** Manual dispatch; the app's post-commit kick is stubbed in this suite. */
  let flushMail: () => Promise<void>;
  let ownerToken: string;
  let inviteeToken: string;
  let inviteeId: string;
  let inviteeVerifiedAt: Date;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    mailer = app.get(MailerService);
    delivery = app.get(NotificationDeliveryService);
    // Production wakes the dispatcher after staging. These tests need to
    // inspect the queued identity before it is sent, so the automatic kick is
    // a no-op here and each test flushes explicitly.
    const kick = delivery.kick.bind(delivery);
    flushMail = () => kick();
    jest.spyOn(delivery, "kick").mockResolvedValue(undefined);
    await wipeAll(prisma);
    // Registration is rate-limited per IP; one pair covers the suite. Each
    // test resets only the invitation/mail state it counts below.
    ownerToken = await register(OWNER_EMAIL, "Owner");
    inviteeToken = await register(INVITEE_EMAIL, "Invitee");
    const invitee = await prisma.user.findUniqueOrThrow({
      where: { email: INVITEE_EMAIL },
      select: { id: true, emailVerifiedAt: true },
    });
    inviteeId = invitee.id;
    inviteeVerifiedAt = invitee.emailVerifiedAt!;
  });

  beforeEach(async () => {
    mailer.outbox.length = 0;
    await prisma.notificationMail.deleteMany();
    await prisma.boardMember.deleteMany({
      where: { userId: inviteeId, acceptedAt: null },
    });
    // Restore the exact verification instant: changing it rotates the
    // security stamp and would invalidate the suite's access token.
    await prisma.user.update({
      where: { id: inviteeId },
      data: {
        emailVerifiedAt: inviteeVerifiedAt,
        disabledAt: null,
        locale: "en",
        notifyAttention: true,
        notifyDigest: true,
        notifyMentions: true,
      },
    });
  });

  afterAll(async () => {
    await wipeAll(prisma);
    await app.close();
  });

  const server = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  function register(email: string, displayName: string): Promise<string> {
    return server()
      .post("/api/v1/auth/register")
      .send({ email, password: PASSWORD, displayName })
      .expect(201)
      .then((res) => res.body.accessToken as string);
  }

  async function login(email: string): Promise<string> {
    const res = await server()
      .post("/api/v1/auth/login")
      .send({ email, password: PASSWORD })
      .expect(200);
    return res.body.accessToken as string;
  }

  async function createBoard(title: string): Promise<string> {
    const res = await server()
      .post("/api/v1/boards")
      .set(auth(ownerToken))
      .send({ title })
      .expect(201);
    return res.body.id as string;
  }

  async function invite(
    boardId: string,
    email: string,
    role: "ADMIN" | "MEMBER" | "VIEWER" = "MEMBER",
    expiresAt?: string,
  ) {
    return server()
      .post(`/api/v1/boards/${boardId}/members`)
      .set(auth(ownerToken))
      .send({ email, role, ...(expiresAt === undefined ? {} : { expiresAt }) })
      .expect(201);
  }

  async function updateMember(
    boardId: string,
    userId: string,
    dto: { role?: "ADMIN" | "MEMBER" | "VIEWER"; expiresAt?: string },
  ) {
    return server()
      .patch(`/api/v1/boards/${boardId}/members/${userId}`)
      .set(auth(ownerToken))
      .send(dto)
      .expect(200);
  }

  async function listInvitations(token: string) {
    const res = await server()
      .get("/api/v1/invitations")
      .set(auth(token))
      .expect(200);
    return res.body as Array<{ id: string; boardId: string; role: string }>;
  }

  const invitationLetters = (to: string) =>
    mailer.outbox.filter((message) => message.to === to);

  it("delivers one EN letter with board, inviter, viewer expiry and the inbox link", async () => {
    const boardId = await createBoard("Launch board");
    const expiry = "2030-01-01T00:00:00.000Z";
    await invite(boardId, INVITEE_EMAIL, "VIEWER", expiry);

    const before = await listInvitations(inviteeToken);
    expect(before).toHaveLength(1);

    await flushMail();

    const letters = invitationLetters(INVITEE_EMAIL);
    expect(letters).toHaveLength(1);
    expect(letters[0]!.subject).toContain("Launch board");
    expect(letters[0]!.text).toContain("Owner invited you");
    expect(letters[0]!.text).toContain('"Viewer"');
    expect(letters[0]!.text).toContain("Viewer access expires");
    expect(letters[0]!.text).toContain(LINK);
    expect(letters[0]!.html).toContain(LINK);
    expect(letters[0]!.text).not.toMatch(/token=|invite=|accept=/i);

    const row = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    const ledger = await prisma.notificationMail.findUniqueOrThrow({
      where: { id: invitationMailId(row.id, row.role, row.expiresAt) },
    });
    expect(ledger.finishedAt).toBeInstanceOf(Date);
    expect(ledger.attempts).toBe(0);

    // The in-app invitation is the same row before and after the letter.
    const after = await listInvitations(inviteeToken);
    expect(after).toEqual(before);
  });

  it("renders the RU letter for a RU account", async () => {
    await prisma.user.update({
      where: { id: inviteeId },
      data: { locale: "ru" },
    });
    const boardId = await createBoard("Запуск");
    await invite(boardId, INVITEE_EMAIL, "ADMIN");

    await flushMail();

    const letters = invitationLetters(INVITEE_EMAIL);
    expect(letters).toHaveLength(1);
    expect(letters[0]!.subject).toContain("приглашение на доску");
    expect(letters[0]!.text).toContain("«Запуск»");
    expect(letters[0]!.text).toContain("«Администратор»");
    expect(letters[0]!.text).toContain(LINK);
  });

  it("ignores the attention, digest and mention preferences", async () => {
    await prisma.user.update({
      where: { id: inviteeId },
      data: {
        notifyAttention: false,
        notifyDigest: false,
        notifyMentions: false,
      },
    });
    const boardId = await createBoard("Transactional board");
    await invite(boardId, INVITEE_EMAIL, "MEMBER");

    await flushMail();

    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(1);
  });

  it("does not send to an unknown address and keeps the masked 201", async () => {
    const boardId = await createBoard("Unknown board");
    const known = await invite(boardId, INVITEE_EMAIL, "MEMBER");
    const unknownEmail = "inbox10-nobody@example.com";
    const unknown = await invite(boardId, unknownEmail, "MEMBER");

    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual({ ...known.body, email: unknownEmail });

    await flushMail();

    expect(invitationLetters(unknownEmail)).toHaveLength(0);
    expect(
      await prisma.notificationMail.count({ where: { kind: "invitation" } }),
    ).toBe(1); // only the known, verified invitee
  });

  it("does not send to an unverified account and hides the invitation feed", async () => {
    await prisma.user.update({
      where: { id: inviteeId },
      data: { emailVerifiedAt: null },
    });
    // The verification change rotates the security stamp; sign in again for
    // a token that matches the unverified account.
    const unverifiedToken = await login(INVITEE_EMAIL);
    const boardId = await createBoard("Unverified board");
    await invite(boardId, INVITEE_EMAIL, "MEMBER");

    await flushMail();

    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(0);
    expect(
      await prisma.notificationMail.count({ where: { kind: "invitation" } }),
    ).toBe(0);
    expect(await listInvitations(unverifiedToken)).toEqual([]);
    // The pending row exists (the account can see it after verification).
    expect(
      await prisma.boardMember.count({
        where: { boardId, userId: inviteeId, acceptedAt: null },
      }),
    ).toBe(1);
  });

  it("does not send to a disabled account and keeps the masked 201", async () => {
    await prisma.user.update({
      where: { id: inviteeId },
      data: { disabledAt: new Date() },
    });
    const boardId = await createBoard("Disabled board");
    const response = await invite(boardId, INVITEE_EMAIL, "MEMBER");

    expect(response.body.userId).toBe("");
    await flushMail();

    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(0);
    expect(
      await prisma.notificationMail.count({ where: { kind: "invitation" } }),
    ).toBe(0);
    expect(
      await prisma.boardMember.count({
        where: { boardId, userId: inviteeId, acceptedAt: null },
      }),
    ).toBe(1);
  });

  it("sends once for a repeated enqueue and a second dispatcher pass", async () => {
    const boardId = await createBoard("Dedupe board");
    await invite(boardId, INVITEE_EMAIL, "MEMBER");
    await flushMail();
    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(1);

    // A repeat invite of the same pending identity stages the same outbox id;
    // the unique key skips it and the finished letter is not sent again.
    await invite(boardId, INVITEE_EMAIL, "MEMBER");
    await flushMail();
    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(1);

    // A concurrent/retried dispatcher pass finds a finished row and stops.
    await flushMail();
    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(1);
    expect(
      await prisma.notificationMail.count({ where: { kind: "invitation" } }),
    ).toBe(1);
    expect(await listInvitations(inviteeToken)).toHaveLength(1);
  });

  it("re-stages the letter when a pending invitation role is patched", async () => {
    const boardId = await createBoard("Role edit board");
    await invite(boardId, INVITEE_EMAIL, "MEMBER");
    const first = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    const firstId = invitationMailId(first.id, first.role, first.expiresAt);

    await updateMember(boardId, inviteeId, { role: "ADMIN" });
    const updated = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    expect(updated.role).toBe("ADMIN");
    const newId = invitationMailId(updated.id, updated.role, updated.expiresAt);
    expect(newId).not.toBe(firstId);
    expect(
      await prisma.notificationMail.findUnique({ where: { id: firstId } }),
    ).toBeNull();
    expect(
      await prisma.notificationMail.findUnique({ where: { id: newId } }),
    ).toMatchObject({ finishedAt: null, userId: inviteeId });

    await flushMail();
    const letters = invitationLetters(INVITEE_EMAIL);
    expect(letters).toHaveLength(1);
    expect(letters[0]!.text).toContain('"Administrator"');
    expect(letters[0]!.text).not.toContain('"Member"');
  });

  it("drops a stale queued identity at dispatch", async () => {
    const boardId = await createBoard("Stale identity board");
    await invite(boardId, INVITEE_EMAIL, "VIEWER", "2030-01-01T00:00:00.000Z");
    const first = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    const staleId = invitationMailId(first.id, first.role, first.expiresAt);

    await updateMember(boardId, inviteeId, {
      expiresAt: "2031-01-01T00:00:00.000Z",
    });
    // Simulate a missed cancellation / a racing writer: the old identity is
    // back in the outbox although the invitation already carries the new TTL.
    await prisma.notificationMail.create({
      data: {
        id: staleId,
        kind: "invitation",
        userId: inviteeId,
        boardIds: [boardId],
        message: {
          to: INVITEE_EMAIL,
          subject: "Stale invitation",
          text: "Stale invitation copy",
          html: "<p>Stale invitation copy</p>",
        },
      },
    });

    await flushMail();
    const letters = invitationLetters(INVITEE_EMAIL);
    expect(letters).toHaveLength(1);
    expect(letters[0]!.text).toContain("2031");
    expect(letters[0]!.text).not.toContain("Stale invitation");
    // Rejected (not sent) invitations leave no tombstone: a later stage of
    // that identity must be able to deliver.
    expect(
      await prisma.notificationMail.findUnique({ where: { id: staleId } }),
    ).toBeNull();
  });

  it("re-stages the letter when a pending VIEWER expiry is patched", async () => {
    const boardId = await createBoard("Expiry edit board");
    await invite(boardId, INVITEE_EMAIL, "VIEWER", "2030-01-01T00:00:00.000Z");
    const first = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    const firstId = invitationMailId(first.id, first.role, first.expiresAt);

    await updateMember(boardId, inviteeId, {
      expiresAt: "2031-01-01T00:00:00.000Z",
    });
    const updated = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    expect(updated.expiresAt?.toISOString()).toBe("2031-01-01T00:00:00.000Z");
    expect(
      await prisma.notificationMail.findUnique({ where: { id: firstId } }),
    ).toBeNull();

    await flushMail();
    const letters = invitationLetters(INVITEE_EMAIL);
    expect(letters).toHaveLength(1);
    expect(letters[0]!.text).toContain("2031");
    expect(letters[0]!.text).not.toContain("2030");
  });

  it("sends a new letter for a new VIEWER expiry and cancels the superseded one", async () => {
    const boardId = await createBoard("Resend board");
    await invite(boardId, INVITEE_EMAIL, "VIEWER", "2030-01-01T00:00:00.000Z");
    const first = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    const firstId = invitationMailId(first.id, first.role, first.expiresAt);

    await invite(boardId, INVITEE_EMAIL, "VIEWER", "2031-01-01T00:00:00.000Z");
    const second = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    const secondId = invitationMailId(second.id, second.role, second.expiresAt);
    expect(secondId).not.toBe(firstId);
    expect(
      await prisma.notificationMail.findUnique({ where: { id: firstId } }),
    ).toBeNull();

    await flushMail();
    const letters = invitationLetters(INVITEE_EMAIL);
    expect(letters).toHaveLength(1);
    expect(letters[0]!.text).toContain("2031");
  });

  it("re-stages a superseded identity before dispatch (A → B → A)", async () => {
    const boardId = await createBoard("Identity churn board");
    await invite(boardId, INVITEE_EMAIL, "VIEWER", "2030-01-01T00:00:00.000Z");
    const first = await prisma.boardMember.findFirstOrThrow({
      where: { boardId, userId: inviteeId },
    });
    const firstId = invitationMailId(first.id, first.role, first.expiresAt);

    await invite(boardId, INVITEE_EMAIL, "VIEWER", "2031-01-01T00:00:00.000Z");
    // The superseded A identity is gone so it can be staged again.
    expect(
      await prisma.notificationMail.findUnique({ where: { id: firstId } }),
    ).toBeNull();

    await invite(boardId, INVITEE_EMAIL, "VIEWER", "2030-01-01T00:00:00.000Z");
    const staged = await prisma.notificationMail.findMany({
      where: { kind: "invitation", finishedAt: null },
    });
    expect(staged).toHaveLength(1);
    expect(staged[0]!.id).toBe(firstId);

    await flushMail();
    const letters = invitationLetters(INVITEE_EMAIL);
    expect(letters).toHaveLength(1);
    expect(letters[0]!.text).toContain("2030");
    expect(letters[0]!.text).not.toContain("2031");
  });

  it("sends no letter for an invitation accepted before dispatch", async () => {
    const boardId = await createBoard("Accept first");
    await invite(boardId, INVITEE_EMAIL, "MEMBER");
    const [invitation] = await listInvitations(inviteeToken);

    await server()
      .post(`/api/v1/invitations/${invitation.id}/accept`)
      .set(auth(inviteeToken))
      .expect(200);
    await flushMail();

    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(0);
    expect(
      await prisma.notificationMail.count({ where: { kind: "invitation" } }),
    ).toBe(0);
  });

  it("sends no letter for an invitation declined before dispatch", async () => {
    const boardId = await createBoard("Decline first");
    await invite(boardId, INVITEE_EMAIL, "MEMBER");
    const [invitation] = await listInvitations(inviteeToken);

    await server()
      .post(`/api/v1/invitations/${invitation.id}/decline`)
      .set(auth(inviteeToken))
      .expect(200);
    await flushMail();

    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(0);
    expect(
      await prisma.notificationMail.count({
        where: { kind: "invitation", finishedAt: null },
      }),
    ).toBe(0);
  });

  it("deletes a queued letter when an admin removes a pending invitation", async () => {
    const boardId = await createBoard("Pending removal board");
    await invite(boardId, INVITEE_EMAIL, "MEMBER");
    expect(
      await prisma.notificationMail.count({
        where: { kind: "invitation", finishedAt: null },
      }),
    ).toBe(1);

    await server()
      .delete(`/api/v1/boards/${boardId}/members/${inviteeId}`)
      .set(auth(ownerToken))
      .expect(200);

    expect(
      await prisma.notificationMail.count({ where: { kind: "invitation" } }),
    ).toBe(0);
    await flushMail();
    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(0);
  });

  it("does not send another letter when an already-delivered invitation is accepted or declined", async () => {
    const acceptedBoard = await createBoard("Accepted board");
    await invite(acceptedBoard, INVITEE_EMAIL, "MEMBER");
    await flushMail();
    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(1);

    const [accepted] = (await listInvitations(inviteeToken)).filter(
      (row) => row.boardId === acceptedBoard,
    );
    await server()
      .post(`/api/v1/invitations/${accepted!.id}/accept`)
      .set(auth(inviteeToken))
      .expect(200);
    await flushMail();
    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(1);

    const declinedBoard = await createBoard("Declined board");
    await invite(declinedBoard, INVITEE_EMAIL, "MEMBER");
    await flushMail();
    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(2);
    const [declined] = (await listInvitations(inviteeToken)).filter(
      (row) => row.boardId === declinedBoard,
    );
    await server()
      .post(`/api/v1/invitations/${declined!.id}/decline`)
      .set(auth(inviteeToken))
      .expect(200);
    await flushMail();
    expect(invitationLetters(INVITEE_EMAIL)).toHaveLength(2);
  });
});

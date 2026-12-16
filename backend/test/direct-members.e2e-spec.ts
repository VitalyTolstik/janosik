import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  Decision,
  DirectIntent,
  SqlPort,
  WritePolicy,
} from "@janosik/sdk";
import request from "supertest";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { BoardWriteService } from "@/common/board-write.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { RealtimeService } from "@/realtime/realtime.service";
import { wipeAll } from "./support/wipe";

class Probe implements WritePolicy {
  readonly requires = {
    protocol: 4,
    boardCommands: 3,
    provisioning: 2,
    directOperations: 4,
  } as const;
  readonly calls: DirectIntent[] = [];
  decision: "allow" | "deny" | "error" = "allow";
  mailDecision: "allow" | "deny" | "error" = "allow";
  async check(): Promise<Decision> {
    return { kind: "allow" };
  }
  async provision(): Promise<Decision> {
    return { kind: "allow" };
  }
  async createBoards(): Promise<Decision> {
    return { kind: "allow" };
  }

  async direct(port: SqlPort, intent: DirectIntent): Promise<Decision> {
    this.calls.push(intent);
    if (intent.operation === "invitation.mail") {
      await port.query`INSERT INTO "MemberProbe" (operation)
        SELECT ${intent.operation} WHERE EXISTS (
          SELECT FROM "NotificationMail" WHERE kind = 'invitation'
            AND ${intent.boardId} = ANY("boardIds") AND "finishedAt" IS NULL
        )`;
    } else if (intent.operation === "member.invite") {
      await port.query`INSERT INTO "MemberProbe" (operation) VALUES (${intent.operation})`;
    } else if (intent.operation === "member.update") {
      await port.query`INSERT INTO "MemberProbe" (operation)
      SELECT ${intent.operation} FROM "BoardMember"
      WHERE id = ${intent.membershipId} AND "boardId" = ${intent.boardId}`;
    } else return { kind: "allow" };
    const decision =
      intent.operation === "invitation.mail" ||
      (intent.operation === "member.update" &&
        intent.invitationStaged &&
        this.decision === "allow")
        ? this.mailDecision
        : this.decision;
    if (decision === "error") throw new Error("Extension unavailable");
    return decision === "deny"
      ? { kind: "deny", code: "member_denied" }
      : { kind: "allow" };
  }
}

class Extension {}
let app: INestApplication;
let db: PrismaService;
let policy: Probe;
let boardId: string;
let owner: Awaited<ReturnType<typeof register>>;
let guest: typeof owner;
let agent: { id: string; headers: typeof owner.headers };
const api = () => request(app.getHttpServer());
const members = () => `/api/v1/boards/${boardId}/members`;
const membership = () =>
  db.boardMember.findUnique({
    where: { boardId_userId: { boardId, userId: guest.id } },
  });

async function register(email: string) {
  const { body } = await api()
    .post("/api/v1/auth/register")
    .send({ email, password: "correct horse battery" })
    .expect(201);
  return {
    id: body.user.id as string,
    email,
    headers: { Authorization: `Bearer ${body.accessToken}` },
  };
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [
      AppModule.register({
        mode: "extended",
        extension: { module: Extension, providers: [Probe], exports: [Probe] },
        policy: Probe,
      }),
    ],
  }).compile();
  app = moduleRef.createNestApplication();
  setupApp(app);
  await app.init();
  db = app.get(PrismaService);
  policy = app.get(Probe);
  await wipeAll(db);
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS "MemberProbe" (id serial PRIMARY KEY, operation text NOT NULL)`;
  owner = await register("owner@example.com");
  guest = await register("guest@example.com");
  const { body } = await api()
    .post("/api/v1/users/me/tokens")
    .set(owner.headers)
    .send({
      name: "Agent",
      scopePreset: "admin",
      expiresAt: null,
      trustedCi: false,
    })
    .expect(201);
  agent = {
    id: body.apiToken.id,
    headers: { Authorization: `Bearer ${body.token}` },
  };
});

afterAll(async () => {
  await db.$executeRaw`DROP TABLE "MemberProbe"`;
  await app.close();
});

beforeEach(async () => {
  const { body } = await api()
    .post("/api/v1/boards")
    .set(owner.headers)
    .send({ title: "Roster" })
    .expect(201);
  boardId = body.id;
  await db.$executeRaw`TRUNCATE "MemberProbe"`;
  policy.calls.length = 0;
  policy.decision = "allow";
  policy.mailDecision = "allow";
});

afterEach(() => {
  // Preserve the mail transport installed by setup-e2e for later registrations.
  jest.clearAllMocks();
});

async function committed() {
  const rows = await db.$queryRaw<{ operation: string }[]>`
    SELECT operation FROM "MemberProbe" ORDER BY id`;
  return rows.map(({ operation }) => operation);
}

/** Commit a competing change after the HTTP guards and before the board lock. */
function changeBeforeLock(change: () => Promise<unknown>) {
  const writer = app.get(BoardWriteService);
  const run = writer.run.bind(writer);
  jest.spyOn(writer, "run").mockImplementationOnce(async (...args) => {
    await change();
    return run(...args);
  });
}

it.each(["disabled account", "deleted board"])(
  "rejects a queued edit after access is lost through a %s",
  async (reason) => {
    await db.boardMember.create({
      data: { boardId, userId: guest.id, acceptedAt: new Date() },
    });
    changeBeforeLock(() =>
      reason === "disabled account"
        ? db.user.update({
            where: { id: owner.id },
            data: { disabledAt: new Date() },
          })
        : db.board.update({
            where: { id: boardId },
            data: { deletedAt: new Date() },
          }),
    );
    try {
      await api()
        .patch(`${members()}/${guest.id}`)
        .set(owner.headers)
        .send({ role: "VIEWER" })
        .expect(403);
      expect((await membership())?.role).toBe("MEMBER");
      expect(policy.calls).toEqual([]);
    } finally {
      if (reason === "disabled account")
        await db.user.update({
          where: { id: owner.id },
          data: { disabledAt: null },
        });
    }
  },
);

it.each(["address", "verification"])(
  "rechecks the invitee's %s under the board lock before notifying them",
  async (field) => {
    const recipient = await register(`change-${field}@example.com`);
    const events = jest.spyOn(app.get(RealtimeService), "publishUser");
    changeBeforeLock(() =>
      db.user.update({
        where: { id: recipient.id },
        data:
          field === "address"
            ? { email: "new-address@example.com" }
            : { emailVerifiedAt: null },
      }),
    );
    const response = await api()
      .post(members())
      .set(owner.headers)
      .send({ email: recipient.email, role: "MEMBER" })
      .expect(201);
    expect(response.body).toMatchObject({ email: recipient.email, userId: "" });
    const invitations = await db.boardMember.count({
      where: { boardId, userId: recipient.id, acceptedAt: null },
    });
    // An unverified mailbox can retain a pending invitation. A changed
    // mailbox no longer identifies the intended recipient.
    expect(invitations).toBe(field === "address" ? 0 : 1);
    expect(policy.calls).toHaveLength(1);
    expect(await committed()).toHaveLength(invitations);
    expect(
      await db.notificationMail.count({
        where: { userId: recipient.id, kind: "invitation" },
      }),
    ).toBe(0);
    expect(events).not.toHaveBeenCalled();
  },
);

it("masks refused invitations and charges only the winning concurrent invite", async () => {
  const events = jest.spyOn(app.get(RealtimeService), "publishUser");
  const invite = (email: string) =>
    api()
      .post(members())
      .set(owner.headers)
      .send({ email, role: "MEMBER" })
      .expect(201);
  const unknown = await invite("unknown@example.com");
  expect(policy.calls).toHaveLength(1);
  expect(await committed()).toEqual([]);
  policy.calls.length = 0;
  expect(unknown.body).toMatchObject({ userId: "", displayName: null });
  const masked = { ...unknown.body, email: guest.email };
  for (const decision of ["deny", "error"] as const) {
    policy.decision = decision;
    expect((await invite(guest.email)).body).toEqual(masked);
    expect(await membership()).toBeNull();
  }
  expect(policy.calls).toHaveLength(2);
  policy.decision = "allow";
  for (const decision of ["deny", "error"] as const) {
    policy.mailDecision = decision;
    expect((await invite(guest.email)).body).toEqual(masked);
    expect(policy.calls.at(-1)?.operation).toBe("invitation.mail");
    expect(await membership()).toBeNull();
  }
  expect(
    await db.activity.count({ where: { boardId, type: "member_invited" } }),
  ).toBe(0);
  expect(
    await db.notificationMail.count({
      where: { userId: guest.id, kind: "invitation" },
    }),
  ).toBe(0);
  expect(await committed()).toEqual([]);
  expect(events).not.toHaveBeenCalled();

  policy.mailDecision = "allow";
  policy.calls.length = 0;
  const replies = await Promise.all([invite(guest.email), invite(guest.email)]);
  expect(replies.map(({ body }) => body)).toEqual([masked, masked]);
  expect(policy.calls).toEqual([
    {
      operation: "member.invite",
      actorId: owner.id,
      apiTokenId: null,
      boardId,
      previousExpiry: "absent",
      expiresAt: null,
    },
    {
      operation: "invitation.mail",
      actorId: owner.id,
      apiTokenId: null,
      boardId,
      membershipChanged: true,
    },
  ]);
  expect(await committed()).toEqual(["member.invite", "invitation.mail"]);
  expect(events).toHaveBeenCalledTimes(1);
});

it("reports a fresh letter on an identical pending retry only once", async () => {
  // An invitation can predate verification or outlive a terminal mail error.
  await db.boardMember.create({
    data: { boardId, userId: guest.id, invitedById: owner.id, role: "MEMBER" },
  });
  const invite = () =>
    api()
      .post(members())
      .set(owner.headers)
      .send({ email: guest.email.toUpperCase(), role: "MEMBER" })
      .expect(201);
  const events = jest.spyOn(app.get(RealtimeService), "publishUser");
  policy.mailDecision = "deny";
  const refused = await invite();
  expect(await committed()).toEqual([]);
  policy.mailDecision = "allow";
  expect((await invite()).body).toEqual(refused.body);
  await invite();
  const mail = {
    operation: "invitation.mail",
    actorId: owner.id,
    apiTokenId: null,
    boardId,
    membershipChanged: false,
  };
  expect(policy.calls).toEqual([mail, mail]);
  expect(await committed()).toEqual(["invitation.mail"]);
  expect(events).not.toHaveBeenCalled();
});

it("keeps approval and replay outcomes independent of recipient existence", async () => {
  const invite = (email: string, approvalId?: string) =>
    api()
      .post(members())
      .set(agent.headers)
      .set(approvalId ? { "X-Approval-Id": approvalId } : {})
      .send({ email, role: "MEMBER" });
  async function approve(email: string) {
    const { body } = await invite(email).expect(409);
    expect(body.code).toBe("approval_required");
    await api()
      .post(`/api/v1/boards/${boardId}/approvals/${body.approvalId}/decision`)
      .set(owner.headers)
      .send({ decision: "approve", planHash: body.planHash })
      .expect(200);
    return body.approvalId as string;
  }
  const status = (id: string) =>
    db.approvalRequest.findUniqueOrThrow({
      where: { id },
      select: { status: true, consumedAt: true },
    });
  const missing = "absent@example.com";
  const unused = await approve(missing);
  const approved = await approve(guest.email);
  const unclaimed = { status: "approved", consumedAt: null };
  for (const decision of ["deny", "error"] as const) {
    policy.decision = decision;
    const masked = await invite(missing, unused).expect(201);
    expect(await status(unused)).toEqual(unclaimed);
    const reply = await invite(guest.email, approved).expect(201);
    expect(reply.body).toEqual({ ...masked.body, email: guest.email });
    expect(await status(approved)).toEqual(unclaimed);
    expect(await membership()).toBeNull();
    expect(await committed()).toEqual([]);
  }
  policy.decision = "allow";
  const masked = await invite(missing, unused).expect(201);
  policy.mailDecision = "deny";
  const denied = await invite(guest.email, approved).expect(201);
  expect(denied.body).toEqual({ ...masked.body, email: guest.email });
  expect(await status(approved)).toEqual(unclaimed);
  expect(await committed()).toEqual([]);
  policy.mailDecision = "allow";
  const success = await invite(guest.email, approved).expect(201);
  expect(success.body).toEqual({ ...masked.body, email: guest.email });
  expect((await status(unused)).status).toBe("consumed");
  expect((await status(approved)).status).toBe("consumed");
  await invite(missing, unused).expect(409);
  await invite(guest.email, approved).expect(409);
  expect(await committed()).toEqual(["member.invite", "invitation.mail"]);
  expect(policy.calls.at(-1)).toMatchObject({
    operation: "invitation.mail",
    actorId: owner.id,
    apiTokenId: agent.id,
    membershipChanged: true,
  });
});

it("counts a changed or revived invitation once and keeps cancellation available", async () => {
  const { id } = await db.boardMember.create({
    data: {
      boardId,
      userId: guest.id,
      role: "VIEWER",
      acceptedAt: new Date(0),
      expiresAt: new Date(1),
    },
  });
  const invite = (role: string, expiresAt?: string) =>
    api()
      .post(members())
      .set(owner.headers)
      .send({ email: guest.email, role, expiresAt })
      .expect(201);
  const past = new Date(2).toISOString();
  await invite("VIEWER", past);
  await invite("VIEWER", past);
  await invite("MEMBER");
  await invite("MEMBER");
  expect(await membership()).toMatchObject({
    id,
    acceptedAt: null,
    role: "MEMBER",
  });
  const patch = () =>
    api()
      .patch(`${members()}/${guest.id}`)
      .set(owner.headers)
      .send({ role: "VIEWER" });
  policy.decision = "deny";
  await patch().expect(409);
  expect((await membership())?.role).toBe("MEMBER");
  policy.decision = "allow";
  policy.mailDecision = "deny";
  await patch().expect(409);
  expect((await membership())?.role).toBe("MEMBER");
  policy.mailDecision = "allow";
  await patch().expect(200);
  await patch().expect(200);
  expect(await committed()).toEqual([
    "member.invite",
    "invitation.mail",
    "member.invite",
    "invitation.mail",
    "member.update",
  ]);
  const mail = { operation: "invitation.mail", membershipChanged: true };
  expect(policy.calls).toMatchObject([
    { operation: "member.invite", previousExpiry: 1, expiresAt: 2 },
    mail,
    { operation: "member.invite", previousExpiry: 2, expiresAt: null },
    mail,
    { operation: "member.update", invitationStaged: true },
    { operation: "member.update", invitationStaged: true },
    {
      operation: "member.update",
      membershipId: id,
      previousExpiry: null,
      state: "pending",
      invitationStaged: true,
    },
  ]);
  policy.decision = "deny";
  await api().delete(`${members()}/${guest.id}`).set(owner.headers).expect(200);
  expect(await membership()).toBeNull();
  expect(policy.calls).toHaveLength(7);
});

it("checks role and approval first and lets an approved agent retry a rolled-back update", async () => {
  const { id } = await db.boardMember.create({
    data: { boardId, userId: guest.id, acceptedAt: new Date() },
  });
  const patch = (headers: typeof owner.headers, approvalId?: string) =>
    api()
      .patch(`${members()}/${guest.id}`)
      .set(headers)
      .set(approvalId ? { "X-Approval-Id": approvalId } : {})
      .send({ role: "VIEWER" });
  await patch(guest.headers).expect(403);
  const { body } = await patch(agent.headers).expect(409);
  expect(body.code).toBe("approval_required");
  expect(policy.calls).toEqual([]);
  await api()
    .post(`/api/v1/boards/${boardId}/approvals/${body.approvalId}/decision`)
    .set(owner.headers)
    .send({ decision: "approve", planHash: body.planHash })
    .expect(200);
  policy.decision = "deny";
  await patch(agent.headers, body.approvalId).expect(409);
  expect(await committed()).toEqual([]);
  expect((await membership())?.role).toBe("MEMBER");
  policy.decision = "allow";
  await patch(agent.headers, body.approvalId).expect(200);
  await patch(agent.headers, body.approvalId).expect(409);
  const intent = {
    operation: "member.update",
    actorId: owner.id,
    apiTokenId: agent.id,
    boardId,
    membershipId: id,
    previousExpiry: null,
    state: "accepted",
    invitationStaged: false,
  };
  expect(policy.calls).toEqual([intent, intent]);
  expect(await committed()).toEqual(["member.update"]);
  policy.decision = "deny";
  await api().delete(`${members()}/me`).set(guest.headers).expect(200);
  await api().delete(`${members()}/me`).set(guest.headers).expect(200);
  expect(await membership()).toBeNull();
  expect(policy.calls).toEqual([intent, intent]);
});

import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type {
  Decision,
  DirectIntent,
  SqlPort,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { testAdminAccess } from "./support/admin-session";
import { wipeAll } from "./support/wipe";

class Probe implements WritePolicy {
  readonly requires = {
    protocol: 4,
    boardCommands: 4,
    provisioning: 2,
    directOperations: 7,
  } as const;
  readonly writes: DirectIntent[] = [];
  readonly commands: ValidatedIntent[] = [];
  deny = true;
  denyReady = false;

  async direct(port: SqlPort, intent: DirectIntent): Promise<Decision> {
    this.writes.push(intent);
    await port.query`INSERT INTO "AdminPolicyProbe" (operation) VALUES (${intent.operation})`;
    if (intent.operation === "export.finish" && intent.status === "ready") {
      const live = await port.query<{ id: string }>`
        SELECT id FROM "DataExport" WHERE "userId" = ${intent.userId} AND status = 'ready'`;
      expect(live).toEqual([{ id: intent.exportId }]);
      if (this.denyReady) return { kind: "deny", code: "probe_denied" };
    }
    return this.decision();
  }

  async check(_port: SqlPort, intent: ValidatedIntent): Promise<Decision> {
    this.commands.push(intent);
    return this.decision();
  }

  private decision(): Decision {
    return this.deny
      ? { kind: "deny", code: "probe_denied" }
      : { kind: "allow" };
  }

  async provision(): Promise<Decision> {
    return { kind: "allow" };
  }
  async createBoards(): Promise<Decision> {
    return { kind: "allow" };
  }
}

class Extension {}

let app: INestApplication;
let prisma: PrismaService;
let policy: Probe;
let actorId: string;
let ownerId: string;
let boardId: string;
let cardId: string;
let auth: { Authorization: string };
const api = () => request(app.getHttpServer());
const base = "/api/v1/admin";
const members = () => `${base}/boards/${boardId}/members`;
const restore = (type: string, id: string) =>
  api().post(`${base}/entities/${type}/${id}/restore`).set(auth);
const expectRestores = (entityType: string, entityId: string) =>
  expect(policy.writes).toEqual(
    Array(2).fill({
      operation: "admin.restore",
      actorId,
      boardId,
      entityType,
      entityId,
    }),
  );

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
  prisma = app.get(PrismaService);
  policy = app.get(Probe);
  await wipeAll(prisma);
  await prisma.$executeRaw`CREATE TABLE IF NOT EXISTS "AdminPolicyProbe" (operation text NOT NULL)`;
  const admin = await prisma.adminUser.create({
    data: {
      email: "master@example.com",
      role: "OWNER",
      passwordHash: "unused",
    },
  });
  actorId = admin.id;
  auth = {
    Authorization: `Bearer ${await testAdminAccess(prisma, app.get(JwtService), actorId)}`,
  };
  const owner = await prisma.user.create({
    data: { email: "owner@example.com", emailVerifiedAt: new Date() },
  });
  ownerId = owner.id;
});

afterAll(async () => {
  await prisma.$executeRaw`DROP TABLE "AdminPolicyProbe"`;
  await app.close();
});

beforeEach(async () => {
  policy.writes.length = 0;
  policy.commands.length = 0;
  policy.deny = true;
  policy.denyReady = false;
  await prisma.$executeRaw`TRUNCATE "AdminPolicyProbe"`;
  const board = await prisma.board.create({ data: { title: "Test" } });
  boardId = board.id;
  await prisma.boardMember.create({
    data: { boardId, userId: ownerId, acceptedAt: new Date(), role: "ADMIN" },
  });
  const column = await prisma.column.create({
    data: { id: randomUUID(), boardId, title: "List", position: 0 },
  });
  cardId = randomUUID();
  await prisma.card.create({
    data: { id: cardId, columnId: column.id, title: "Card", position: 0 },
  });
});

it("rolls back a direct grant and the extension write, and skips a duplicate", async () => {
  const user = await prisma.user.create({ data: { email: "new@example.com" } });
  const add = () =>
    api().post(members()).set(auth).send({ email: user.email, role: "MEMBER" });
  const where = { boardId, userId: user.id };
  await add().expect(409);
  expect(await prisma.boardMember.count({ where })).toBe(0);
  expect(await prisma.$queryRaw`SELECT * FROM "AdminPolicyProbe"`).toEqual([]);
  expect(
    await prisma.adminAuditLog.count({
      where: { action: "board.member_added", targetId: boardId },
    }),
  ).toBe(0);
  policy.deny = false;
  await add().expect(201);
  const { id } = await prisma.boardMember.findFirstOrThrow({ where });
  await add().expect(409);
  expect(policy.writes).toHaveLength(2);
  expect(policy.writes[1]).toEqual({
    operation: "admin.member.add",
    actorId,
    boardId,
    membershipId: id,
  });
  expect(await prisma.$queryRaw`SELECT * FROM "AdminPolicyProbe"`).toEqual([
    { operation: "admin.member.add" },
  ]);
});

it("checks acceptance, promotion and expiry extension, but leaves reductions and revocation available", async () => {
  const user = await prisma.user.create({
    data: { email: "pending@example.com" },
  });
  const expiresAt = new Date(Date.now() + 3_600_000);
  const { id } = await prisma.boardMember.create({
    data: { boardId, userId: user.id, role: "VIEWER", expiresAt },
  });
  const url = `${members()}/${id}`;
  const patch = (data: object) => api().patch(url).set(auth).send(data);
  const read = () => prisma.boardMember.findUniqueOrThrow({ where: { id } });
  await patch({ accepted: true }).expect(409);
  expect((await read()).acceptedAt).toBeNull();
  policy.deny = false;
  await patch({ accepted: true, role: "MEMBER" }).expect(200);
  const accepted = await read();
  policy.deny = true;
  await patch({
    accepted: true,
    expiresAt: expiresAt.getTime(),
    role: "MEMBER",
  }).expect(200);
  await patch({ role: "ADMIN" }).expect(409);
  await patch({ expiresAt: null }).expect(409);
  expect(await read()).toEqual(accepted);
  await patch({
    role: "VIEWER",
    expiresAt: expiresAt.getTime() - 60000,
  }).expect(200);
  await patch({ accepted: false }).expect(200);
  expect((await read()).acceptedAt).toBeNull();
  await api().delete(url).set(auth).expect(200);
  expect(await prisma.boardMember.count({ where: { id } })).toBe(0);
  expect(policy.writes).toEqual(
    Array(4).fill({
      operation: "admin.member.update",
      actorId,
      boardId,
      membershipId: id,
      previousExpiry: expiresAt.getTime(),
    }),
  );
});

it("rolls back both sides of an owner transfer", async () => {
  const user = await prisma.user.create({
    data: { email: "transfer@example.com" },
  });
  const { id } = await prisma.boardMember.create({
    data: { boardId, userId: user.id, acceptedAt: new Date(), role: "MEMBER" },
  });
  await api()
    .post(`${base}/boards/${boardId}/owner`)
    .set(auth)
    .send({ userId: user.id })
    .expect(409);
  expect(
    await prisma.boardMember.findMany({
      where: { boardId, role: "ADMIN" },
      select: { userId: true },
    }),
  ).toEqual([{ userId: ownerId }]);
  expect(policy.writes).toEqual([
    {
      operation: "admin.member.update",
      actorId,
      boardId,
      membershipId: id,
      previousExpiry: null,
    },
  ]);
});

it("preserves the current owner when the candidate is disabled or temporary", async () => {
  const user = await prisma.user.create({
    data: { email: "temporary@example.com", disabledAt: new Date() },
  });
  const { id } = await prisma.boardMember.create({
    data: { boardId, userId: user.id, acceptedAt: new Date(), role: "VIEWER" },
  });
  const transfer = () =>
    api()
      .post(`${base}/boards/${boardId}/owner`)
      .set(auth)
      .send({ userId: user.id });
  await transfer().expect(400);
  await prisma.user.update({
    where: { id: user.id },
    data: { disabledAt: null },
  });
  await prisma.boardMember.update({
    where: { id },
    data: { expiresAt: new Date(Date.now() + 60_000) },
  });
  await transfer().expect(400);
  expect(
    await prisma.boardMember.findMany({
      where: { boardId, role: "ADMIN" },
      select: { userId: true },
    }),
  ).toEqual([{ userId: ownerId }]);
  expect(policy.writes).toEqual([]);
});

it("allows concurrent share revocations and audits the winner only", async () => {
  const { id } = await prisma.boardShare.create({
    data: { boardId, token: randomUUID(), mode: "live", createdBy: ownerId },
  });
  const revoke = () =>
    api().post(`${base}/shares/${id}/revoke`).set(auth).expect(201);
  const [a, b] = await Promise.all([revoke(), revoke()]);
  expect(a.body.revokedAt).toEqual(expect.any(Number));
  expect(b.body.revokedAt).toBe(a.body.revokedAt);
  expect(
    await prisma.adminAuditLog.count({
      where: { targetId: id, action: "share.revoked" },
    }),
  ).toBe(1);
  expect(policy.writes).toEqual([]);
});

it("keeps live links revoked just before the board deletion timestamp", async () => {
  policy.deny = false;
  const revokedAt = new Date(Date.now() + 1000);
  const { id } = await prisma.boardShare.create({
    data: {
      boardId,
      token: randomUUID(),
      mode: "live",
      createdBy: ownerId,
      revokedAt,
    },
  });
  // Simulate a manual revocation and board deletion in the same clock tick.
  const clock = jest.spyOn(Date, "now").mockReturnValue(revokedAt.getTime());
  try {
    await api().delete(`${base}/boards/${boardId}`).set(auth).expect(200);
  } finally {
    clock.mockRestore();
  }
  const board = await prisma.board.findUniqueOrThrow({
    where: { id: boardId },
  });
  expect(board.deletedAt?.getTime()).toBeGreaterThan(revokedAt.getTime());
  await restore("boards", boardId).expect(201);
  const share = await prisma.boardShare.findUniqueOrThrow({ where: { id } });
  expect(share.revokedAt).toEqual(revokedAt);
});

it("keeps a manual revocation through board restore and never revives a snapshot", async () => {
  const { id } = await prisma.boardShare.create({
    data: { boardId, token: randomUUID(), mode: "live", createdBy: ownerId },
  });
  policy.deny = false;
  await api().delete(`${base}/boards/${boardId}`).set(auth).expect(200);
  const read = (shareId: string) =>
    prisma.boardShare.findUniqueOrThrow({ where: { id: shareId } });
  const stamp = (await read(id)).revokedAt;
  expect(stamp).not.toBeNull();
  const snapshot = await prisma.boardShare.create({
    data: {
      boardId,
      token: randomUUID(),
      mode: "snapshot",
      createdBy: ownerId,
      revokedAt: stamp,
    },
  });
  const revoke = () =>
    api().post(`${base}/shares/${id}/revoke`).set(auth).expect(201);
  const manual = (await revoke()).body.revokedAt;
  expect(manual).not.toBe(stamp?.getTime());
  expect((await revoke()).body.revokedAt).toBe(manual);
  await restore("boards", boardId).expect(201);
  expect((await read(id)).revokedAt?.getTime()).toBe(manual);
  expect((await read(snapshot.id)).revokedAt).toEqual(stamp);
  expect(
    await prisma.adminAuditLog.count({
      where: { targetId: id, action: "share.revoked" },
    }),
  ).toBe(1);
});

it("restores a board cascade as one decision, rolling back descendants on refusal", async () => {
  const deletedAt = new Date();
  await prisma.board.update({ where: { id: boardId }, data: { deletedAt } });
  const label = await prisma.label.create({
    data: { boardId, id: randomUUID(), name: "Test", color: "red", deletedAt },
  });
  await restore("boards", boardId).expect(409);
  expect(
    (await prisma.board.findUniqueOrThrow({ where: { id: boardId } }))
      .deletedAt,
  ).toEqual(deletedAt);
  expect(await prisma.label.findUnique({ where: { id: label.id } })).toEqual(
    label,
  );
  policy.deny = false;
  await restore("boards", boardId).expect(201);
  await restore("boards", boardId).expect(409);
  expectRestores("boards", boardId);
});

it("keeps a denied bulk restoration deleted and skips a live label on retry", async () => {
  const label = await prisma.label.create({
    data: {
      boardId,
      id: randomUUID(),
      name: "Test",
      color: "red",
      deletedAt: new Date(),
    },
  });
  const { body } = await api()
    .post(`${base}/entities/labels/bulk`)
    .set(auth)
    .send({ ids: [label.id], action: "restore" })
    .expect(201);
  expect(body).toMatchObject({ affected: 0, failed: [label.id] });
  expect(await prisma.label.findUnique({ where: { id: label.id } })).toEqual(
    label,
  );
  policy.deny = false;
  await restore("labels", label.id).expect(201);
  await restore("labels", label.id).expect(201);
  expect(
    await prisma.label.findUnique({ where: { id: label.id } }),
  ).toMatchObject({ version: label.version + 1, deletedAt: null });
  expectRestores("labels", label.id);
});

it("restores a retained upload and its badge atomically and allows removal during a denial", async () => {
  const attachment = await prisma.attachment.create({
    data: {
      boardId,
      cardId,
      uploadedById: ownerId,
      fileName: "file.txt",
      storedName: randomUUID(),
      mimeType: "text/plain",
      sizeBytes: 123,
      deletedAt: new Date(),
    },
  });
  const { id } = attachment;
  const read = () => prisma.attachment.findUniqueOrThrow({ where: { id } });
  const count = async () =>
    (await prisma.card.findUniqueOrThrow({ where: { id: cardId } }))
      .attachmentCount;
  await restore("attachments", id).expect(409);
  expect(await read()).toEqual(attachment);
  expect(await count()).toBe(0);
  policy.deny = false;
  await restore("attachments", id).expect(201);
  await restore("attachments", id).expect(201);
  expect(await count()).toBe(1);
  policy.deny = true;
  const remove = () => api().delete(`${base}/attachments/${id}`).set(auth);
  await remove().expect(200);
  const removed = await read();
  expect(removed.deletedAt).not.toBeNull();
  await remove().expect(200);
  expect(await read()).toEqual(removed);
  expect(await count()).toBe(0);
  expectRestores("attachments", id);
});

it("shows only the replacement in the transaction, then restores the previous downloadable export on denial", async () => {
  policy.deny = false;
  const create = () => api().post(`${base}/users/${ownerId}/export`).set(auth);
  const { body: previous } = await create().expect(201);
  expect(previous.status).toBe("ready");
  policy.denyReady = true;
  await create().expect(409);
  expect(
    await prisma.dataExport.findMany({
      where: { userId: ownerId, status: "ready" },
      select: { id: true },
    }),
  ).toEqual([{ id: previous.id }]);
  expect(
    await prisma.dataExport.count({
      where: { userId: ownerId, status: "failed" },
    }),
  ).toBe(1);
  await api()
    .get(`${base}/exports/${previous.id}/download`)
    .set(auth)
    .expect(200);
});

it("uses the board-command policy exactly once per fresh admin command", async () => {
  const commandId = randomUUID();
  const newChecklistId = randomUUID();
  const at = Date.now();
  const send = () =>
    api()
      .post(`${base}/boards/${boardId}/commands`)
      .set(auth)
      .send({
        commandId,
        action: {
          type: "ADD_CHECKLIST",
          cardId,
          newChecklistId,
          title: "Test",
          at,
        },
      });
  await send().expect(409);
  expect(await prisma.checklist.count({ where: { id: newChecklistId } })).toBe(
    0,
  );
  policy.deny = false;
  await send().expect(201);
  policy.deny = true;
  await send().expect(201);
  expect(policy.commands).toMatchObject(
    Array(2).fill({
      actorType: "admin",
      boardId,
      commands: [{ operation: "ADD_CHECKLIST", commandId }],
    }),
  );
  expect(policy.writes).toEqual([]);
});

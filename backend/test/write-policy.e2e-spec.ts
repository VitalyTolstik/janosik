import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type {
  Decision,
  SqlPort,
  ValidatedCommand,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import { AppModule } from "@/app.module";
import { CommandsService } from "@/commands/commands.service";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

class Probe implements WritePolicy {
  readonly requires = { protocol: 2, boardCommands: 1 } as const;
  readonly intents: ValidatedIntent[] = [];
  deny?: ValidatedCommand["operation"];
  cardCap?: number;
  unavailable = false;

  async check(port: SqlPort, intent: ValidatedIntent): Promise<Decision> {
    const rows = await port.query<{
      id: string;
    }>`SELECT ${intent.boardId}::text AS id`;
    expect(rows).toEqual([{ id: intent.boardId }]);
    this.intents.push(intent);
    if (this.unavailable) throw new Error("Policy test failure");
    if (
      intent.commands.some((command) => command.operation === this.deny) ||
      (this.cardCap !== undefined && intent.after.cards > this.cardCap)
    )
      return { kind: "deny", code: "probe_declined" };
    return { kind: "allow" };
  }
}

class Extension {}

let app: INestApplication;
let ownerId: string;
let auth: { Authorization: string };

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
  await wipeAll(app.get(PrismaService));
  const { body } = await request(app.getHttpServer())
    .post("/api/v1/auth/register")
    .send({
      email: "policy@example.com",
      password: "correct horse battery",
      displayName: "Owner",
    })
    .expect(201);
  auth = { Authorization: `Bearer ${body.accessToken}` };
  ownerId = body.user.id;
});

afterAll(async () => {
  await app.close();
});

async function setup() {
  const policy = app.get(Probe);
  policy.deny = undefined;
  policy.cardCap = undefined;
  policy.unavailable = false;
  policy.intents.length = 0;
  const api = request(app.getHttpServer());
  const board = await api
    .post("/api/v1/boards")
    .set(auth)
    .send({ title: "Policy" })
    .expect(201);
  const boardId: string = board.body.id;
  const endpoint = `/api/v1/boards/${boardId}/commands`;
  const send = (action: Record<string, unknown>) =>
    api
      .post(endpoint)
      .set(auth)
      .send({
        commandId: randomUUID(),
        action: { boardId, at: Date.now(), ...action },
      })
      .expect(200);

  const createToken = async () => {
    const { body } = await api
      .post("/api/v1/users/me/tokens")
      .set(auth)
      .send({
        name: randomUUID(),
        scopePreset: "worker",
        expiresAt: null,
        trustedCi: false,
      })
      .expect(201);
    return { Authorization: `Bearer ${body.token}` };
  };
  return {
    api,
    auth,
    boardId,
    endpoint,
    send,
    createToken,
    policy,
    prisma: app.get(PrismaService),
    ownerId,
  };
}

it("counts archived cards even when their original column no longer exists", async () => {
  const { boardId, send } = await setup();
  const archive = randomUUID();
  const target = randomUUID();
  const cardId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: archive, title: "Old" });
  await send({ type: "ADD_COLUMN", newColumnId: target, title: "New" });
  await send({
    type: "ADD_CARD",
    newCardId: cardId,
    columnId: archive,
    title: "Archived",
  });
  await send({ type: "ARCHIVE_CARD", cardId });
  await send({ type: "DELETE_COLUMN", columnId: archive });
  await send({
    type: "ADD_CARD",
    newCardId: randomUUID(),
    columnId: target,
    title: "Next",
  });

  const intents = app.get(Probe).intents;
  expect(
    intents.flatMap(({ commands }) => commands.map((c) => c.operation)),
  ).toEqual([
    "ADD_COLUMN",
    "ADD_COLUMN",
    "ADD_CARD",
    "ARCHIVE_CARD",
    "DELETE_COLUMN",
    "ADD_CARD",
  ]);
  expect(intents).toMatchObject([
    { before: { columns: 0 }, after: { columns: 1 } },
    { before: { columns: 1 }, after: { columns: 2 } },
    { boardId, before: { cards: 0 }, after: { cards: 1 } },
    { before: { archivedCards: 0 }, after: { archivedCards: 1, cards: 1 } },
    { after: { columns: 1, archivedCards: 1, cards: 1 } },
    { boardId, before: { cards: 1 }, after: { cards: 2, archivedCards: 1 } },
  ]);
});

it("keeps approved plans reusable after a policy denial and charges only the first success", async () => {
  const { api, auth, boardId, endpoint, send, createToken, policy, prisma } =
    await setup();
  const token = await createToken();
  const columnId = randomUUID();
  const cardId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "List" });
  await send({ type: "ADD_CARD", newCardId: cardId, columnId, title: "Task" });
  const command = {
    commandId: randomUUID(),
    action: { type: "DELETE_CARD", cardId },
  };
  const approvals = `/api/v1/boards/${boardId}/approvals`;
  const { body: approval } = await api
    .post(approvals)
    .set(token)
    .send({
      kind: "destructive",
      cardId,
      plan: { schemaVersion: 1, boardId, commands: [command] },
    })
    .expect(201);
  const apply = () =>
    api
      .post(endpoint)
      .set(token)
      .set("X-Approval-Id", approval.id)
      .send(command);
  const state = () =>
    prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } });
  await apply().expect(409);
  expect(policy.intents).toHaveLength(2);
  await api
    .post(`${approvals}/${approval.id}/decision`)
    .set(auth)
    .send({ decision: "approve", planHash: approval.planHash })
    .expect(200);
  policy.deny = "DELETE_CARD";
  const refused = await apply().expect(409);
  expect(refused.body).toMatchObject({
    code: "probe_declined",
    retryable: false,
  });
  expect(await state()).toMatchObject({ status: "approved", consumedAt: null });
  expect(
    await prisma.card.findUniqueOrThrow({ where: { id: cardId } }),
  ).toMatchObject({ deletedAt: null });
  expect(await prisma.command.count({ where: { id: command.commandId } })).toBe(
    0,
  );
  expect(policy.intents.at(-1)).toMatchObject({
    commands: [{ operation: "DELETE_CARD" }],
    actorType: "agent",
    apiTokenId: approval.requestedByTokenId,
    before: { cards: 1 },
    after: { cards: 0 },
  });
  policy.deny = undefined;
  const applied = await apply().expect(200);
  expect(await state()).toMatchObject({ status: "consumed" });
  const replay = await apply().expect(200);
  expect(replay.body.seq).toBe(applied.body.seq);
  expect(policy.intents).toHaveLength(4);
});

it("rejects session and key writes equally, including after a policy failure", async () => {
  const { api, auth, boardId, endpoint, createToken, policy, prisma } =
    await setup();
  const token = await createToken();
  const command = {
    commandId: randomUUID(),
    action: {
      type: "ADD_COLUMN",
      newColumnId: randomUUID(),
      boardId,
      title: "Private",
      at: Date.now(),
    },
  };
  const post = (headers: typeof auth) =>
    api.post(endpoint).set(headers).send(command);
  policy.deny = "ADD_COLUMN";
  for (const headers of [auth, token]) {
    const { body } = await post(headers).expect(409);
    expect(body).toMatchObject({ code: "probe_declined", retryable: false });
    expect(JSON.stringify(body)).not.toContain("Private");
  }
  policy.unavailable = true;
  await post(token).expect(500);
  expect(await prisma.column.count({ where: { boardId } })).toBe(0);
  policy.deny = undefined;
  policy.unavailable = false;
  await post(token).expect(200);
  await post(await createToken()).expect(409);
  await post(auth).expect(409);
  await post(token).expect(200);
  expect(policy.intents).toHaveLength(4);
});

it("keeps the original claim hash after rollback and binds targeted replays to the issuing key", async () => {
  const { api, auth, boardId, send, createToken, policy, prisma } =
    await setup();
  const columnId = randomUUID();
  const cardId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "List" });
  await send({ type: "ADD_CARD", newCardId: cardId, columnId, title: "Task" });
  const token = await createToken();
  const commandId = randomUUID();
  const claim = (headers: typeof auth) =>
    api
      .post(`/api/v1/boards/${boardId}/cards/${cardId}/claim`)
      .set(headers)
      .send({ commandId, leaseMs: 60_000 });
  policy.deny = "CLAIM_CARD";
  await claim(token).expect(409);
  const denied = policy.intents.at(-1)!.commands[0]!;
  policy.deny = undefined;
  const saved = await claim(token).expect(200);
  expect(policy.intents.at(-1)?.commands[0]).toMatchObject({
    operation: "CLAIM_CARD",
    requestHash: denied.requestHash,
  });
  const anotherKey = await createToken();
  await claim(anotherKey).expect(409);
  await claim(auth).expect(409);
  expect((await claim(token).expect(200)).body.seq).toBe(saved.body.seq);
  await prisma.commandDetail.deleteMany({ where: { commandId } });
  await claim(anotherKey).expect(409);
  expect(policy.intents).toHaveLength(4);
});

it("checks a net-zero replacement once and never exposes a partially invalid batch to the policy", async () => {
  const { api, auth, boardId, endpoint, send, policy } = await setup();
  const columnId = randomUUID();
  const oldCard = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "List" });
  await send({
    type: "ADD_CARD",
    newCardId: oldCard,
    columnId,
    title: "Before",
  });
  const command = (action: Record<string, unknown>) => ({
    commandId: randomUUID(),
    action: { ...action, boardId, at: Date.now() },
  });
  const post = (commands: unknown[]) =>
    api
      .post(endpoint + "/batch")
      .set(auth)
      .send({ commands });
  policy.cardCap = 1;
  const add = command({
    type: "ADD_CARD",
    newCardId: randomUUID(),
    columnId,
    title: "After",
  });
  const remove = command({ type: "DELETE_CARD", cardId: oldCard });
  await post([
    add,
    { ...remove, ifMatchVersions: { ["card:" + oldCard]: 999 } },
  ]).expect(409);
  expect(policy.intents).toHaveLength(2);
  await post([add, remove]).expect(200);
  expect(policy.intents).toHaveLength(3);
  expect(policy.intents.at(-1)).toMatchObject({
    actorType: "human",
    freshCommands: 2,
    before: { cards: 1 },
    after: { cards: 1 },
    commands: [
      { operation: "ADD_CARD", before: { cards: 1 }, after: { cards: 2 } },
      { operation: "DELETE_CARD", before: { cards: 2 }, after: { cards: 1 } },
    ],
  });
});

it("keeps a delegated master command distinct from an owner's session", async () => {
  const { boardId, endpoint, api, policy } = await setup();
  const command = {
    commandId: randomUUID(),
    action: {
      type: "ADD_COLUMN",
      newColumnId: randomUUID(),
      boardId,
      title: "List",
      at: Date.now(),
    },
  };
  await app
    .get(CommandsService)
    .apply(boardId, ownerId, command, { actorType: "admin" });
  expect(policy.intents).toMatchObject([
    { actorType: "admin", actorId: ownerId },
  ]);
  await api.post(endpoint).set(auth).send(command).expect(409);
  expect(policy.intents).toHaveLength(1);
});

it("rechecks the actor role after a command waits for the board lock", async () => {
  const { api, auth, boardId, endpoint, ownerId, policy, prisma } =
    await setup();
  let pending: Promise<request.Response> | undefined;
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${boardId},0))`;
      pending = api
        .post(endpoint)
        .set(auth)
        .send({
          commandId: randomUUID(),
          action: {
            type: "ADD_COLUMN",
            newColumnId: randomUUID(),
            boardId,
            title: "Queued",
            at: Date.now(),
          },
        })
        .then((response) => response);
      const deadline = Date.now() + 5000;
      for (;;) {
        const [row] = await tx.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT EXISTS (SELECT FROM pg_locks waiter JOIN pg_locks holder
          USING (locktype, database, classid, objid, objsubid)
          WHERE holder.pid = pg_backend_pid() AND holder.locktype = 'advisory'
          AND holder.granted AND NOT waiter.granted) AS waiting`;
        if (row?.waiting) break;
        if (Date.now() > deadline)
          throw new Error("Command did not reach the board lock");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await tx.boardMember.update({
        where: { boardId_userId: { boardId, userId: ownerId } },
        data: { role: "VIEWER" },
      });
    },
    { timeout: 10000 },
  );
  expect((await pending)?.status).toBe(403);
  expect(policy.intents).toHaveLength(0);
  expect(await prisma.column.count({ where: { boardId } })).toBe(0);
});

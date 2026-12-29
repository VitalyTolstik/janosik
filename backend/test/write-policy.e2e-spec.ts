import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { hash } from "argon2";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type {
  BatchAdmission,
  BoardCreation,
  BoardUsage,
  Decision,
  DirectIntent,
  QuotaAuditFact,
  SqlPort,
  ValidatedCommand,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import { AdminService } from "@/admin/admin.service";
import { ApiTokenService } from "@/auth/api-token.service";
import { AppModule } from "@/app.module";
import { ApprovalsService } from "@/approvals/approvals.service";
import { CommandsService } from "@/commands/commands.service";
import { setupApp } from "@/common/app-setup";
import { databaseNow } from "@/common/database-clock";
import { JournalHistoryService } from "@/common/journal-history.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { currentRequestId, withinWorker } from "@/common/request-context";
import { SecurityAuditService } from "@/common/security-audit/security-audit.service";
import { RealtimeService } from "@/realtime/realtime.service";
import { CommandAdmissions } from "./support/command-admissions";
import { wipeAll } from "./support/wipe";

class Probe extends CommandAdmissions implements WritePolicy {
  async direct(_port: SqlPort, _intent: DirectIntent): Promise<Decision> {
    return { kind: "allow" };
  }
  readonly creations: BoardCreation[] = [];
  denyCreation = false;
  readonly intents: ValidatedIntent[] = [];
  deny?: ValidatedCommand["operation"];
  refusal?: Extract<Decision, { kind: "deny" }>;
  cardCap?: number;
  itemCap?: number;
  unavailable = false;
  quotaAudit?: "observe" | "enforce";
  quotaAttempt = 0;
  quotaBarrier?: () => Promise<void>;

  override async admitBatch(
    port: SqlPort,
    _intent: BatchAdmission,
  ): Promise<Decision> {
    if (this.quotaAudit === "observe") {
      const fact: QuotaAuditFact = {
        version: 1,
        revision: ++this.quotaAttempt,
        metric: "cards",
        scope: "board",
        decision: "observed",
        before: 0,
        limit: 1,
      };
      port.recordQuotaAudit?.(fact);
      port.recordQuotaAudit?.(fact);
    }
    return { kind: "allow" };
  }

  async provision(): Promise<Decision> {
    return { kind: "allow" };
  }

  async createBoards(port: SqlPort, intent: BoardCreation): Promise<Decision> {
    this.creations.push(intent);
    expect(Object.isFrozen(intent)).toBe(true);
    expect(Object.isFrozen(intent.boards)).toBe(true);
    for (const board of intent.boards) {
      expect(Object.isFrozen(board)).toBe(true);
      expect(Object.isFrozen(board.usage)).toBe(true);
      const membership = await port.query<{ role: string }>`
        SELECT role::text FROM "BoardMember"
        WHERE "boardId" = ${board.boardId} AND "userId" = ${intent.ownerId}
        AND "acceptedAt" IS NOT NULL`;
      expect(membership).toEqual([{ role: "ADMIN" }]);
      await port.query`INSERT INTO "BoardCreationProbe" ("boardId", "ownerId")
        VALUES (${board.boardId}, ${intent.ownerId})`;
    }
    return this.denyCreation
      ? { kind: "deny", code: "probe_creation" }
      : { kind: "allow" };
  }

  async check(port: SqlPort, intent: ValidatedIntent): Promise<Decision> {
    // A starter batch must see the row inserted by createBoards on this transaction.
    const rows = await port.query<{ boardId: string }>`
      UPDATE "BoardCreationProbe" SET commands = commands + ${intent.freshCommands}
      WHERE "boardId" = ${intent.boardId} RETURNING "boardId"`;
    expect(rows).toEqual([{ boardId: intent.boardId }]);
    this.intents.push(intent);
    if (this.quotaBarrier) await this.quotaBarrier();
    else if (this.quotaAudit === "observe" && this.quotaAttempt === 1)
      throw Object.assign(new Error("Retry this test transaction"), {
        code: "P2034",
      });
    if (this.quotaAudit === "enforce") {
      const fact = {
        version: 1,
        revision: 3,
        metric: "cards",
        scope: "board",
        decision: "blocked",
        before: intent.before.cards,
        after: intent.after.cards,
        limit: 1,
        internal: "test-only policy data",
      } as const;
      port.recordQuotaAudit?.(fact);
    }
    if (this.refusal) return this.refusal;
    if (this.unavailable) throw new Error("Policy test failure");
    if (
      intent.commands.some((command) => command.operation === this.deny) ||
      (this.itemCap !== undefined &&
        intent.after.checklistItems > this.itemCap) ||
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
  const prisma = app.get(PrismaService);
  await wipeAll(prisma);
  await prisma.$executeRaw`CREATE TABLE IF NOT EXISTS "BoardCreationProbe" (
    "boardId" text PRIMARY KEY REFERENCES "Board" ("id"),
    "ownerId" text NOT NULL, commands integer NOT NULL DEFAULT 0
  )`;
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
  await app.get(PrismaService).$executeRaw`DROP TABLE "BoardCreationProbe"`;
  await app.close();
});

afterEach(() => {
  jest.restoreAllMocks();
});

beforeEach(() => {
  const policy = app.get(Probe);
  policy.deny = undefined;
  policy.refusal = undefined;
  policy.cardCap = undefined;
  policy.itemCap = undefined;
  policy.unavailable = false;
  policy.intents.length = 0;
  policy.quotaAudit = undefined;
  policy.quotaAttempt = 0;
  policy.quotaBarrier = undefined;
  policy.denyCreation = false;
  policy.creations.length = 0;
});

async function issueToken(scopePreset: "worker" | "admin", boardId?: string) {
  const { body } = await request(app.getHttpServer())
    .post("/api/v1/users/me/tokens")
    .set(auth)
    .send({
      name: randomUUID(),
      scopePreset,
      boardId,
      expiresAt: null,
      trustedCi: false,
    })
    .expect(201);
  return {
    headers: { Authorization: `Bearer ${body.token}` },
    id: body.apiToken.id as string,
  };
}

async function setup() {
  const policy = app.get(Probe);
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

  const createToken = async () => (await issueToken("worker")).headers;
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

it("applies the reviewed key subset for a live owner with atomic audit and targeted invalidation", async () => {
  const { api, policy, prisma } = await setup();
  const kept = await issueToken("worker");
  const selected = await issueToken("worker");
  const paused = await issueToken("worker");
  const expired = await issueToken("worker");
  const revoked = await issueToken("worker");
  const past = new Date(0);
  await prisma.apiToken.update({
    where: { id: paused.id },
    data: { stopAllPausedAt: past },
  });
  await prisma.apiToken.update({
    where: { id: expired.id },
    data: { expiresAt: past },
  });
  await prisma.apiToken.update({
    where: { id: revoked.id },
    data: { revokedAt: past },
  });

  const password = "test administrator passphrase";
  const passwordHash = await hash(password);
  async function master(role: "OWNER" | "OPERATOR") {
    const admin = await prisma.adminUser.create({
      data: { email: randomUUID() + "@example.test", role, passwordHash },
    });
    const login = await api
      .post("/api/v1/admin/auth/login")
      .send({ email: admin.email, password })
      .expect(200);
    return {
      id: admin.id,
      headers: { Authorization: `Bearer ${login.body.accessToken}` },
    };
  }
  const owner = await master("OWNER");
  const operator = await master("OPERATOR");
  const input = {
    userId: ownerId,
    expectedRevision: 7,
    expectedTokenIds: [selected.id, kept.id, paused.id],
    expectedUsableTokenIds: [selected.id, kept.id],
    keepTokenIds: [kept.id],
    reason: "Review of Free policy",
  };
  const send = (headers = owner.headers, body = input) =>
    api
      .put("/api/v1/admin/extensions/x-cloud/user-key-pause")
      .set(headers)
      .send(body);
  const direct = jest.spyOn(policy, "direct");
  const realtime = app.get(RealtimeService);
  const invalidate = jest.spyOn(realtime, "publishInvalidation");
  const state = () =>
    prisma.apiToken.findUniqueOrThrow({ where: { id: selected.id } });
  const audits = () =>
    prisma.securityAuditLog.findMany({
      where: { action: "token.paused", targetId: selected.id },
    });

  await send(auth).expect(401);
  await send(selected.headers).expect(401);
  await send(operator.headers).expect(403);
  await send(owner.headers, {
    ...input,
    expectedTokenIds: [selected.id, selected.id],
  }).expect(400);
  await send(owner.headers, {
    ...input,
    expectedTokenIds: [selected.id, kept.id],
  }).expect(409);
  await send(owner.headers, { ...input, keepTokenIds: [paused.id] }).expect(
    409,
  );
  expect(direct).not.toHaveBeenCalled();

  direct.mockResolvedValueOnce({
    kind: "deny",
    code: "rules_revision_changed",
  });
  await send()
    .expect(409)
    .expect(({ body }) => expect(body.code).toBe("rules_revision_changed"));

  const waitPast = (time: Date) => {
    const wait = jest.fn(async (port: SqlPort): Promise<Decision> => {
      await port.query`SELECT true FROM pg_sleep(
        greatest(0, extract(epoch FROM ${time}::timestamptz - clock_timestamp()))::float8 + 0.02
      )`;
      return { kind: "allow" };
    });
    direct.mockImplementationOnce(wait);
    return wait;
  };
  const keyExpiry = new Date((await databaseNow(prisma)).getTime() + 1_500);
  await prisma.apiToken.update({
    where: { id: selected.id },
    data: { expiresAt: keyExpiry },
  });
  const keyCheck = waitPast(keyExpiry);
  await send()
    .expect(409)
    .expect(({ body }) => expect(body.code).toBe("api_keys_changed"));
  expect(keyCheck).toHaveBeenCalledTimes(1);
  await prisma.apiToken.update({
    where: { id: selected.id },
    data: { expiresAt: null },
  });

  const shortSession = await master("OWNER");
  const sessionExpiry = new Date((await databaseNow(prisma)).getTime() + 1_500);
  await prisma.adminRefreshToken.updateMany({
    where: { adminId: shortSession.id },
    data: { expiresAt: sessionExpiry },
  });
  const sessionCheck = waitPast(sessionExpiry);
  await send(shortSession.headers).expect(401);
  expect(sessionCheck).toHaveBeenCalledTimes(1);

  const audit = jest.spyOn(
    app.get(SecurityAuditService),
    "recordInTransaction",
  );
  audit.mockRejectedValueOnce(new Error("Failed test audit insert"));
  await send().expect(500);
  expect((await state()).individualPausedAt).toBeNull();
  expect(await audits()).toEqual([]);
  expect(invalidate.mock.calls).not.toContainEqual([
    { kind: "pat", tokenId: selected.id, closeStreamsFor: ownerId },
  ]);

  await send().expect(200, { paused: 1 });
  expect(direct).toHaveBeenLastCalledWith(expect.anything(), {
    operation: "admin.tokens.pauseSelected",
    actorId: owner.id,
    extensionKey: "x-cloud",
    userId: ownerId,
    expectedRevision: 7,
    issuedCount: 3,
    keepCount: 1,
  });
  expect(await state()).toMatchObject({
    individualPausedAt: expect.any(Date),
    individualPausedBy: owner.id,
    individualPausedReason: input.reason,
    revokedAt: null,
  });
  expect(await audits()).toEqual([
    expect.objectContaining({
      userId: ownerId,
      actorId: owner.id,
      actorType: "admin",
      targetType: "api_token",
    }),
  ]);
  expect(
    invalidate.mock.calls.filter(([event]) => event.kind === "pat"),
  ).toEqual([
    [{ kind: "pat", tokenId: selected.id, closeStreamsFor: ownerId }],
  ]);
  const untouched = await prisma.apiToken.findMany({
    where: { id: { in: [kept.id, paused.id, expired.id, revoked.id] } },
    select: { individualPausedAt: true },
  });
  expect(untouched).toEqual(
    Array.from({ length: 4 }, () => ({ individualPausedAt: null })),
  );
  await send().expect(409);

  const service = app.get(ApiTokenService);
  const pause = service.pauseSelectedForMaster.bind(service);
  jest
    .spyOn(service, "pauseSelectedForMaster")
    .mockImplementationOnce(async (...args) => {
      // The guard has accepted this JWT. The refresh family is revoked before the service starts.
      await prisma.adminRefreshToken.updateMany({
        where: { adminId: owner.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return pause(...args);
    });
  await send(owner.headers, {
    ...input,
    expectedUsableTokenIds: [kept.id],
  }).expect(401);
});

it("journals the final quota check and a rolled-back refusal by support code for the master only", async () => {
  const { api, boardId, endpoint, policy, prisma, send } = await setup();
  const columnId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "Work" });
  const add = (cardId: string) =>
    api
      .post(endpoint)
      .set(auth)
      .send({
        commandId: randomUUID(),
        action: {
          boardId,
          at: Date.now(),
          type: "ADD_CARD",
          columnId,
          newCardId: cardId,
          title: "Private card contents",
        },
      });

  policy.quotaAudit = "observe";
  const addedCard = randomUUID();
  const observed = await add(addedCard).expect(200);
  expect(policy.quotaAttempt).toBe(2);
  expect(await prisma.card.count({ where: { id: addedCard } })).toBe(1);

  policy.quotaAudit = "enforce";
  policy.refusal = { kind: "deny", code: "limit_exceeded" };
  const deniedCard = randomUUID();
  const refused = await add(deniedCard).expect(409);
  expect(refused.body).toMatchObject({ code: "limit_exceeded" });
  expect(refused.body).not.toHaveProperty("quotaAudits");
  expect(await prisma.card.count({ where: { id: deniedCard } })).toBe(0);

  const email = "quota-audit-operator@example.test";
  const password = "test quota history password";
  await prisma.adminUser.create({
    data: { email, passwordHash: await hash(password), role: "OPERATOR" },
  });
  const login = await api
    .post("/api/v1/admin/auth/login")
    .send({ email, password })
    .expect(200);
  const audit = (requestId: string, authorization: string) =>
    api
      .get("/api/v1/admin/observability/logs/history")
      .set("Authorization", authorization)
      .query({ kind: "request", value: requestId });
  await app.get(JournalHistoryService).flush();
  const observedId = observed.headers["x-request-id"];
  const refusedId = refused.headers["x-request-id"];
  await audit(refusedId, auth.Authorization).expect(401);
  const master = `Bearer ${login.body.accessToken}`;
  const success = await audit(observedId, master).expect(200);
  expect(success.body.records).toEqual([
    expect.objectContaining({
      outcome: "changed",
      requestId: observedId,
      status: 200,
      quotaAudits: [
        {
          version: 1,
          revision: 2,
          metric: "cards",
          scope: "board",
          decision: "observed",
          before: 0,
          limit: 1,
        },
      ],
    }),
  ]);
  const denied = await audit(refusedId, master).expect(200);
  expect(denied.body.records).toEqual([
    expect.objectContaining({
      outcome: "failed",
      requestId: refusedId,
      code: "limit_exceeded",
      status: 409,
      quotaAudits: [
        {
          version: 1,
          revision: 3,
          metric: "cards",
          scope: "board",
          decision: "blocked",
          before: 1,
          after: 2,
          limit: 1,
        },
      ],
    }),
  ]);
});

it("keeps quota facts on the same HTTP attempt when the transaction commits after disconnect", async () => {
  const { api, boardId, endpoint, policy, prisma, send } = await setup();
  const columnId = randomUUID();
  const cardId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "Work" });

  let release!: () => void;
  let entered!: (requestId: string) => void;
  const barrier = new Promise<void>((resolve) => (release = resolve));
  const enteredCheck = new Promise<string>((resolve) => (entered = resolve));
  policy.quotaAudit = "observe";
  policy.quotaBarrier = () => {
    entered(currentRequestId()!);
    return barrier;
  };
  const pending = api
    .post(endpoint)
    .set(auth)
    .send({
      commandId: randomUUID(),
      action: {
        boardId,
        at: Date.now(),
        type: "ADD_CARD",
        columnId,
        newCardId: cardId,
        title: "Late commit",
      },
    });
  pending.end(() => undefined);
  const requestId = await enteredCheck;
  const attempts = () =>
    prisma.journalAttempt.findMany({ where: { requestId } });
  async function recorded(
    match: (row: Awaited<ReturnType<typeof attempts>>[number]) => boolean,
  ) {
    for (let retry = 0; retry < 100; retry++) {
      const rows = await attempts();
      const row = rows.find(match);
      if (row) return row;
      await sleep(20);
    }
    throw new Error("Quota audit did not reach the existing HTTP attempt");
  }
  pending.abort();
  try {
    const disconnected = await recorded(
      (row) => row.code === "client_disconnected",
    );
    expect(disconnected.quotaAudits).toBeNull();
    release();
    const committed = await recorded((row) => Array.isArray(row.quotaAudits));
    expect(committed.attempt).toBe(disconnected.attempt);
    expect(committed.quotaAudits).toEqual([
      expect.objectContaining({
        metric: "cards",
        revision: 1,
        decision: "observed",
      }),
    ]);
    expect(await attempts()).toHaveLength(1);
    expect(await prisma.card.count({ where: { id: cardId } })).toBe(1);
  } finally {
    release();
  }
});

it("preserves quota outcomes on existing background command attempts", async () => {
  const { boardId, ownerId, policy, prisma, send } = await setup();
  const columnId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "Work" });
  const commands = app.get(CommandsService);
  async function add(attempt: string, workerId: string) {
    return withinWorker(
      workerId,
      attempt,
      () =>
        commands.apply(boardId, ownerId, {
          commandId: randomUUID(),
          action: {
            boardId,
            at: Date.now(),
            type: "ADD_CARD",
            columnId,
            newCardId: randomUUID(),
            title: "Worker card",
          },
        }),
      {
        event: "demo.command",
        actor(links) {
          links.add("user", ownerId, "actor", boardId);
          return "agent";
        },
      },
    );
  }
  const workerId = randomUUID();
  const committed = randomUUID();
  const denied = randomUUID();
  policy.quotaAudit = "observe";
  await add(committed, workerId);

  policy.quotaAudit = "enforce";
  policy.refusal = { kind: "deny", code: "limit_exceeded" };
  await expect(add(denied, workerId)).rejects.toMatchObject({
    quotaStatus: 409,
  });
  await app.get(JournalHistoryService).flush();
  const rows = await prisma.journalAttempt.findMany({
    where: { requestId: workerId },
  });
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        attempt: committed,
        event: "demo.command",
        outcome: "changed",
        quotaAudits: [
          expect.objectContaining({ decision: "observed", revision: 2 }),
        ],
      }),
      expect.objectContaining({
        attempt: denied,
        event: "demo.command",
        outcome: "failed",
        code: "limit_exceeded",
        status: 409,
        quotaAudits: [
          expect.objectContaining({ decision: "blocked", revision: 3 }),
        ],
      }),
    ]),
  );
});

const emptyUsage: BoardUsage = {
  cards: 0,
  archivedCards: 0,
  columns: 0,
  epics: 0,
  checklists: 0,
  checklistItems: 0,
  attachments: 0,
};

const extensionRows = (boardId: string) =>
  app.get(PrismaService).$queryRaw`
    SELECT * FROM "BoardCreationProbe" WHERE "boardId" = ${boardId}`;

async function expectRollback(boardId: string) {
  const prisma = app.get(PrismaService);
  expect(await extensionRows(boardId)).toEqual([]);
  expect(await prisma.board.count({ where: { id: boardId } })).toBe(0);
  expect(await prisma.boardMember.count({ where: { boardId } })).toBe(0);
  expect(await prisma.boardCardKeyNamespace.count({ where: { boardId } })).toBe(
    0,
  );
  expect(await prisma.column.count({ where: { boardId } })).toBe(0);
  expect(await prisma.command.count({ where: { boardId } })).toBe(0);
  expect(await prisma.commandKey.count({ where: { boardId } })).toBe(0);
  expect(await prisma.agentRun.count({ where: { boardId } })).toBe(0);
}

it("checks account scope before a creation policy can run", async () => {
  const { api, boardId, policy } = await setup();
  for (const token of [
    await issueToken("worker"),
    await issueToken("admin", boardId),
  ]) {
    await api
      .post("/api/v1/boards")
      .set(token.headers)
      .send({ title: "Blocked" })
      .expect(403);
    await api
      .post("/api/v1/boards/import")
      .set(token.headers)
      .send({})
      .expect(403);
  }
  expect(policy.creations).toEqual([
    {
      ownerId,
      source: "blank",
      apiTokenId: null,
      adminId: null,
      boards: [{ boardId, createdObjects: 1, usage: emptyUsage }],
    },
  ]);
  expect(policy.intents).toEqual([]);
});

async function newMaster() {
  const master = await app.get(PrismaService).adminUser.create({
    data: {
      email: `${randomUUID()}@example.com`,
      role: "OWNER",
      passwordHash: "unused",
    },
  });
  return {
    ...master,
    createdAt: master.createdAt.getTime(),
    lastLoginAt: null,
  };
}

it("distinguishes the master from the board owner and rolls back denied creation", async () => {
  const prisma = app.get(PrismaService);
  const policy = app.get(Probe);
  const master = await newMaster();
  const create = () =>
    app
      .get(AdminService)
      .createBoard(
        { title: "Delegated", ownerEmail: "policy@example.com" },
        master,
      );
  policy.denyCreation = true;
  await expect(create()).rejects.toMatchObject({ status: 409 });
  await expectRollback(policy.creations[0].boards[0].boardId);
  expect(
    await prisma.adminAuditLog.count({ where: { action: "board.create" } }),
  ).toBe(0);
  policy.denyCreation = false;
  const board = await create();
  expect(policy.creations[1]).toEqual({
    ownerId,
    source: "admin",
    adminId: master.id,
    apiTokenId: null,
    boards: [{ boardId: board.id, createdObjects: 1, usage: emptyUsage }],
  });
  expect(await extensionRows(board.id)).toEqual([
    { boardId: board.id, ownerId, commands: 0 },
  ]);
});

it("rolls back both policy writes through the last starter item and publishes only the committed retry", async () => {
  const policy = app.get(Probe);
  const token = await issueToken("admin");
  const key = randomUUID();
  const create = () =>
    request(app.getHttpServer())
      .post("/api/v1/boards")
      .set(token.headers)
      .set("Idempotency-Key", key)
      .send({ title: "Project", template: "starter" });
  const publish = jest.spyOn(app.get(RealtimeService), "publish");
  try {
    policy.denyCreation = true;
    expect((await create().expect(409)).body.code).toBe("probe_creation");
    expect(policy.intents).toEqual([]);
    await expectRollback(policy.creations[0].boards[0].boardId);

    policy.denyCreation = false;
    policy.itemCap = 2;
    expect((await create().expect(409)).body.code).toBe("probe_declined");
    const refused = policy.intents[0];
    expect(refused.commands.at(-1)).toMatchObject({
      operation: "ADD_CHECKLIST_ITEM",
      before: { checklistItems: 2 },
      after: { checklistItems: 3 },
    });
    expect(refused.boardId).toBe(policy.creations[1].boards[0].boardId);
    await expectRollback(refused.boardId);
    expect(publish).not.toHaveBeenCalled();

    policy.itemCap = undefined;
    const first = await create().expect(201);
    const boardId: string = first.body.id;
    expect((await create().expect(201)).body).toEqual(first.body);
    expect(policy.creations).toHaveLength(3);
    expect(policy.creations[2]).toEqual({
      ownerId,
      source: "template",
      apiTokenId: token.id,
      adminId: null,
      boards: [{ boardId, createdObjects: 1, usage: emptyUsage }],
    });
    expect(policy.intents).toHaveLength(2);
    const committed = policy.intents[1];
    expect(committed).toMatchObject({
      boardId,
      adminId: null,
      initialBatch: true,
      actorId: ownerId,
      actorRole: "ADMIN",
      actorType: "agent",
      apiTokenId: token.id,
      freshCommands: 8,
      checklistChanges: [
        { scope: "card", id: expect.any(String), before: 0, after: 1 },
        { scope: "checklist", id: expect.any(String), before: 0, after: 3 },
      ],
      before: emptyUsage,
      after: {
        ...emptyUsage,
        cards: 1,
        columns: 3,
        checklists: 1,
        checklistItems: 3,
      },
    });
    expect(await extensionRows(boardId)).toEqual([
      { boardId, ownerId, commands: 8 },
    ]);
    expect(
      publish.mock.calls.flatMap(([id, event]) =>
        event.type === "command" ? [[id, event.commandId]] : [],
      ),
    ).toEqual(committed.commands.map(({ commandId }) => [boardId, commandId]));
  } finally {
    publish.mockRestore();
  }
});

it("checks the entire remapped import once, including a server-created archive column", async () => {
  const policy = app.get(Probe);
  const now = Date.now();
  const base = { createdAt: now, updatedAt: now, labels: [], columns: [] };
  const envelope = {
    app: "janosik",
    schemaVersion: 1,
    exportedAt: now,
    boards: [
      { ...base, id: "first", title: "Empty", cards: {} },
      {
        ...base,
        id: "second",
        title: "Archive",
        cards: {
          old: {
            id: "old",
            title: "Hidden",
            labelIds: [],
            archivedAt: now,
            createdAt: now,
            updatedAt: now,
            checklists: [
              {
                id: "list",
                title: "Steps",
                items: [{ id: "task", text: "One", done: true }],
              },
            ],
          },
        },
      },
    ],
  };
  const key = randomUUID();
  const send = (preview = false) =>
    request(app.getHttpServer())
      .post("/api/v1/boards/import")
      .query({ dryRun: preview })
      .set(auth)
      .set("Idempotency-Key", key)
      .send(envelope);
  await send(true).expect(200, {
    boards: 2,
    cards: 1,
    columns: 0,
    labels: 0,
    epics: 0,
    withinLimit: true,
  });
  expect(policy.creations).toEqual([]);
  policy.denyCreation = true;
  expect((await send().expect(409)).body.code).toBe("probe_creation");
  expect(policy.creations[0].boards).toHaveLength(2);
  for (const { boardId } of policy.creations[0].boards)
    await expectRollback(boardId);

  policy.denyCreation = false;
  const { body } = await send().expect(201);
  expect((await send().expect(201)).body).toEqual(body);
  expect(body).toHaveLength(2);
  expect(body[0].id).not.toBe("first");
  expect(body[1].id).not.toBe("second");
  expect(body[1].columns).toHaveLength(1);
  expect(policy.creations).toHaveLength(2);
  expect(policy.creations[1]).toEqual({
    ownerId,
    source: "import",
    apiTokenId: null,
    adminId: null,
    boards: [
      { boardId: body[0].id, createdObjects: 1, usage: emptyUsage },
      {
        boardId: body[1].id,
        createdObjects: 4,
        usage: {
          ...emptyUsage,
          columns: 1,
          cards: 1,
          archivedCards: 1,
          checklists: 1,
          checklistItems: 1,
        },
      },
    ],
  });
  expect(policy.intents).toEqual([]);
  for (const { boardId } of policy.creations[1].boards) {
    expect(await extensionRows(boardId)).toEqual([
      { boardId, ownerId, commands: 0 },
    ]);
  }
});

it("reports each parent when a batch keeps the same number of items on the board", async () => {
  const { api, auth, boardId, endpoint, send, policy } = await setup();
  const columnId = randomUUID();
  const cardId = randomUUID();
  const left = randomUUID();
  const right = randomUUID();
  const itemId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "Work" });
  await send({
    type: "ADD_CARD",
    columnId,
    newCardId: cardId,
    title: "Review",
  });
  for (const id of [left, right]) {
    await send({
      type: "ADD_CHECKLIST",
      cardId,
      newChecklistId: id,
      title: "Check",
    });
  }
  await send({
    type: "ADD_CHECKLIST_ITEM",
    cardId,
    checklistId: left,
    newItemId: itemId,
    text: "Before",
  });
  const commands = [
    { type: "DELETE_CHECKLIST_ITEM", checklistId: left, itemId },
    {
      type: "ADD_CHECKLIST_ITEM",
      checklistId: right,
      newItemId: randomUUID(),
      text: "After",
    },
  ].map((action) => ({
    commandId: randomUUID(),
    action: { boardId, cardId, at: Date.now(), ...action },
  }));
  const post = () =>
    api
      .post(endpoint + "/batch")
      .set(auth)
      .send({ commands })
      .expect(200);
  await post();
  const intent = policy.intents.at(-1)!;
  expect(intent.before.checklistItems).toBe(1);
  expect(intent.after.checklistItems).toBe(1);
  expect(intent.checklistChanges).toHaveLength(2);
  expect(intent.checklistChanges).toEqual(
    expect.arrayContaining([
      { scope: "checklist", id: left, before: 1, after: 0 },
      { scope: "checklist", id: right, before: 0, after: 1 },
    ]),
  );
  expect(Object.isFrozen(intent.checklistChanges)).toBe(true);
  expect(intent.checklistChanges.every(Object.isFrozen)).toBe(true);
  await post();
  expect(policy.intents.at(-1)).toBe(intent);
});

it("counts retained uploads when a card is restored and archived", async () => {
  const { api, boardId, send, prisma, policy } = await setup();
  const columnId = randomUUID();
  const cardId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "Work" });
  await send({ type: "ADD_CARD", columnId, newCardId: cardId, title: "Files" });
  // The client snapshot predates the files. Only one will appear on the badge.
  const { body } = await api
    .get(`/api/v1/boards/${boardId}`)
    .set(auth)
    .expect(200);
  const file = {
    boardId,
    cardId,
    uploadedById: ownerId,
    fileName: "report.txt",
    mimeType: "text/plain",
    sizeBytes: 123,
  };
  await prisma.attachment.createMany({
    data: [
      { ...file, storedName: randomUUID() },
      { ...file, storedName: randomUUID(), isInline: true },
      {
        ...file,
        storedName: randomUUID(),
        descriptionEmbed: true,
        descriptionDetached: true,
      },
      { ...file, storedName: randomUUID(), deletedAt: new Date() },
    ],
  });
  await send({ type: "DELETE_CARD", cardId });
  await send({
    type: "RESTORE_CARD",
    card: body.cards[cardId],
    columnId,
    index: 0,
  });
  expect(
    await prisma.card.findUniqueOrThrow({ where: { id: cardId } }),
  ).toMatchObject({ attachmentCount: 1 });
  await send({ type: "ARCHIVE_CARD", cardId });
  expect(policy.intents.slice(-3)).toMatchObject([
    { before: { attachments: 3 }, after: { attachments: 0 } },
    {
      before: { attachments: 0 },
      after: { attachments: 3 },
      commands: [{ operation: "RESTORE_CARD", after: { attachments: 3 } }],
    },
    { after: { archivedCards: 1, attachments: 3 } },
  ]);
});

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

it("admits a plan only after approval and compensates it under the executor's identity", async () => {
  const { api, boardId, send, policy, prisma } = await setup();
  const { headers } = await issueToken("admin");
  const columnId = randomUUID();
  const cardId = randomUUID();
  await send({ type: "ADD_COLUMN", newColumnId: columnId, title: "Work" });
  await send({ type: "ADD_CARD", columnId, newCardId: cardId, title: "Task" });
  const admit = jest.spyOn(policy, "admitExecution");
  const batch = jest.spyOn(policy, "admitBatch");
  const commands = [
    { commandId: randomUUID(), action: { type: "DELETE_CARD", cardId } },
  ];
  const root = `/api/v1/boards/${boardId}`;
  const { body: preview } = await api
    .post(root + "/plans")
    .set(headers)
    .send({ commands })
    .expect(200);
  const { planHash } = preview;
  const apply = (approvalId?: string) =>
    api
      .post(root + "/plans/apply")
      .set(headers)
      .set(approvalId ? { "X-Approval-Id": approvalId } : {})
      .send({ commands, planHash });
  const { body: pending } = await apply().expect(409);
  expect(pending.code).toBe("approval_required");
  const { approvalId } = pending;
  expect((await apply(approvalId).expect(409)).body.code).toBe(
    "approval_not_pending",
  );
  expect(admit).not.toHaveBeenCalled();
  expect(batch).not.toHaveBeenCalled();
  // The reviewer approves just after preflight saw a pending request.
  const approvals = app.get(ApprovalsService);
  const ready = approvals.readyForExecution.bind(approvals);
  jest
    .spyOn(approvals, "readyForExecution")
    .mockImplementationOnce(async (intent) => {
      const snapshot = await ready(intent);
      expect(snapshot).toBe(false);
      await api
        .post(root + "/approvals/" + approvalId + "/decision")
        .set(auth)
        .send({ decision: "approve", planHash })
        .expect(200);
      return snapshot;
    });
  expect((await apply(approvalId).expect(409)).body).toMatchObject({
    code: "execution_changed",
    retryable: true,
  });
  expect(admit).not.toHaveBeenCalled();
  expect(batch).not.toHaveBeenCalled();
  admit.mockResolvedValueOnce({ kind: "deny", code: "plan_busy" });
  expect((await apply(approvalId).expect(409)).body.code).toBe("plan_busy");
  expect(batch).not.toHaveBeenCalled();
  batch.mockResolvedValueOnce({
    kind: "deny",
    code: "batch_too_large",
    status: 413,
  });
  await apply(approvalId).expect(413);
  expect(await prisma.agentRun.count({ where: { boardId } })).toBe(0);
  expect(
    await prisma.approvalRequest.findUniqueOrThrow({
      where: { id: approvalId },
    }),
  ).toMatchObject({ status: "approved", consumedAt: null });
  const { body: result } = await apply(approvalId).expect(200);
  expect(policy.intents.at(-1)).toMatchObject({
    executionKind: "plan",
    submittedCommands: 1,
  });
  await apply(approvalId).expect(200);
  expect(admit).toHaveBeenCalledTimes(3);
  expect(admit.mock.calls[2]?.[1]).toEqual({
    actorId: ownerId,
    boardId,
    kind: "plan",
  });
  expect(batch).toHaveBeenCalledTimes(2);
  const revert = root + "/runs/" + result.runId + "/revert";
  await api
    .post(revert + "/preview")
    .set(auth)
    .send({})
    .expect(200);
  expect(admit).toHaveBeenCalledTimes(3);
  const commandId = randomUUID();
  await api.post(revert).set(auth).send({ commandId }).expect(200);
  await api.post(revert).set(auth).send({ commandId }).expect(200);
  expect(admit).toHaveBeenCalledTimes(4);
  expect(admit.mock.calls[3]?.[1]).toEqual({
    actorId: ownerId,
    boardId,
    kind: "revert",
  });
  expect(policy.intents.at(-1)).toMatchObject({
    executionKind: "revert",
    actorType: "human",
  });
});

it("classifies human plans independently of AgentRun history", async () => {
  const { api, boardId, policy, prisma } = await setup();
  const admit = jest.spyOn(policy, "admitExecution");
  const commands = [
    {
      commandId: randomUUID(),
      action: { type: "RENAME_BOARD", title: "Planned" },
    },
  ];
  const path = `/api/v1/boards/${boardId}/plans`;
  const { body: preview } = await api
    .post(path)
    .set(auth)
    .send({ commands })
    .expect(200);
  expect(admit).not.toHaveBeenCalled();
  const apply = () =>
    api
      .post(path + "/apply")
      .set(auth)
      .send({ commands, planHash: preview.planHash });
  await apply().expect(200);
  await apply().expect(200);
  expect(admit).toHaveBeenCalledTimes(1);
  expect(policy.intents.at(-1)).toMatchObject({
    executionKind: "plan",
    actorType: "human",
  });
  expect(await prisma.agentRun.count({ where: { boardId } })).toBe(0);
});

it("checks submitted width including replays before applying the first new command", async () => {
  const { api, boardId, endpoint, policy, prisma } = await setup();
  const admit = jest.spyOn(policy, "admitExecution");
  const batch = jest
    .spyOn(policy, "admitBatch")
    .mockImplementation(async (_port, facts) => {
      expect(Object.isFrozen(facts)).toBe(true);
      return facts.submittedCommands > 10
        ? { kind: "deny", status: 413, code: "batch_too_large" }
        : { kind: "allow" };
    });
  const commands = Array.from({ length: 11 }, (_, i) => ({
    commandId: randomUUID(),
    action: {
      type: "RENAME_BOARD",
      boardId,
      at: Date.now(),
      title: "Step " + i,
    },
  }));
  const post = (entries: typeof commands) =>
    api
      .post(endpoint + "/batch")
      .set(auth)
      .send({ commands: entries });
  await post(commands.slice(0, 10)).expect(200);
  await post(commands.slice(0, 10)).expect(200);
  expect(batch).toHaveBeenCalledTimes(1);
  await post(commands).expect(413);
  expect(batch.mock.calls[1]?.[1]).toEqual({
    actorId: ownerId,
    actorType: "human",
    boardId,
    submittedCommands: 11,
  });
  expect(await prisma.command.count({ where: { boardId } })).toBe(10);
  await post(commands.slice(-2)).expect(200);
  expect(policy.intents.at(-1)).toMatchObject({
    executionKind: null,
    submittedCommands: 2,
    freshCommands: 1,
  });
  expect(admit).not.toHaveBeenCalled();
});

it("advertises a delay only for temporary policy refusals and rolls back both", async () => {
  const { api, auth, boardId, endpoint, policy, prisma } = await setup();
  const command = {
    commandId: randomUUID(),
    action: {
      type: "ADD_COLUMN",
      newColumnId: randomUUID(),
      boardId,
      title: "Backlog",
      at: Date.now(),
    },
  };
  const send = () => api.post(endpoint).set(auth).send(command);
  const quota = {
    version: 1,
    scope: "board",
    metric: "columns",
    unit: "columns/board",
    used: 3,
    limit: 3,
    remaining: 0,
  } as const;
  const internal = { ...quota, boardId, ownerEmail: "private" };
  policy.refusal = { kind: "deny", code: "limit_exceeded", quota: internal };
  const refused = await send().expect(409).expect("X-Janosik-Quota", "1");
  expect(refused.body).toMatchObject({
    code: "limit_exceeded",
    retryable: false,
  });
  expect(refused.body.details).toEqual({ quota });
  expect(refused.body.conflict).toBeUndefined();
  expect(refused.headers["retry-after"]).toBeUndefined();
  policy.refusal = {
    kind: "deny",
    code: "window_full",
    status: 429,
    quota,
    retryAfter: 7,
  };
  const delayed = await send()
    .expect(429)
    .expect("Retry-After", "7")
    .expect("X-Janosik-Quota", "1");
  expect(delayed.body).toMatchObject({
    code: "window_full",
    retryable: true,
    retryAfter: 7,
    details: { quota },
  });
  policy.refusal = { kind: "deny", code: "busy", status: 429, retryAfter: 12 };
  const busy = await send().expect(429).expect("Retry-After", "12");
  expect(busy.headers["x-janosik-quota"]).toBeUndefined();
  expect(busy.body).toMatchObject({
    code: "busy",
    retryable: true,
    retryAfter: 12,
  });
  policy.refusal = { kind: "deny", code: "size", status: 413 };
  const large = await send().expect(413);
  expect(large.headers["retry-after"]).toBeUndefined();
  expect(large.body).toMatchObject({ code: "size", retryable: false });
  expect(await prisma.column.count({ where: { boardId } })).toBe(0);
  policy.refusal = undefined;
  await send().expect(200);
  expect(await prisma.column.count({ where: { boardId } })).toBe(1);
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
  const unavailable = await post(token).expect(503);
  expect(unavailable.body).toMatchObject({
    code: "service_unavailable",
    retryable: true,
  });
  expect(JSON.stringify(unavailable.body)).not.toContain("Policy test failure");
  expect(unavailable.body.details).toBeUndefined();
  expect(unavailable.headers["x-janosik-quota"]).toBeUndefined();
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
  const acquired = policy.intents.at(-1)?.claimChanges;
  expect(acquired).toEqual([
    {
      cardId,
      before: null,
      after: { holderId: ownerId, leaseUntil: expect.any(Number) },
    },
  ]);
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
  const release = () =>
    api
      .post(`/api/v1/boards/${boardId}/cards/${cardId}/claim`)
      .set(token)
      .send({ commandId: randomUUID(), release: true });
  await release().expect(200);
  expect(policy.intents.at(-1)?.claimChanges).toEqual([
    { cardId, before: acquired?.[0]?.after, after: null },
  ]);
  expect(policy.intents.at(-1)?.commands[0]).toMatchObject({
    operation: "CLAIM_CARD",
    releasesClaim: true,
    changed: true,
  });
  await release().expect(200);
  expect(policy.intents.at(-1)?.commands[0]?.releasesClaim).toBe(false);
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
  const master = await newMaster();
  const command = {
    commandId: randomUUID(),
    action: {
      type: "ADD_COLUMN" as const,
      newColumnId: randomUUID(),
      boardId,
      title: "List",
      at: Date.now(),
    },
  };
  await app.get(AdminService).applyBoardCommand(boardId, command, master);
  expect(policy.intents).toMatchObject([
    {
      actorType: "admin",
      actorId: ownerId,
      adminId: master.id,
      initialBatch: false,
    },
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

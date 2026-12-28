import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  Decision,
  DirectIntent,
  SqlPort,
  WritePolicy,
} from "@janosik/sdk";
import type {
  CreateUserTokenRequest,
  CreateUserTokenResponse,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { lockBoardWrites } from "@/common/board-locks";
import { PrismaService } from "@/common/prisma/prisma.service";
import { CommandAdmissions } from "./support/command-admissions";
import { wipeAll } from "./support/wipe";

class Probe extends CommandAdmissions implements WritePolicy {
  readonly calls: DirectIntent[] = [];
  deny = false;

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
    if (intent.operation === "token.create" && intent.replacedTokenId) {
      // The quota decision must see the final pair inside the open transaction.
      const rows =
        await port.query`SELECT id, "revokedAt" IS NOT NULL AS revoked
        FROM "ApiToken" WHERE "userId" = ${intent.actorId}
          AND id IN (${intent.tokenId}, ${intent.replacedTokenId})`;
      expect(rows).toEqual(
        expect.arrayContaining([
          { id: intent.replacedTokenId, revoked: true },
          { id: intent.tokenId, revoked: false },
        ]),
      );
    }
    return this.deny
      ? { kind: "deny", code: "issue_limit", status: 429, retryAfter: 30 }
      : { kind: "allow" };
  }
}

class Extension {}
let app: INestApplication;
let db: PrismaService;
let policy: Probe;
let owner: Awaited<ReturnType<typeof register>>;
let other: typeof owner;
let boardId: string;
const tokens = "/api/v1/users/me/tokens";
const api = () => request(app.getHttpServer());
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const replace = (id: string, headers = owner.headers) =>
  api().post(`${tokens}/${id}/replace`).set(headers);
const identify = (token: string) =>
  api().get("/api/v1/auth/me").set(auth(token));

async function register(email: string) {
  const { body } = await api()
    .post("/api/v1/auth/register")
    .send({ email, password: "correct horse battery" })
    .expect(201);
  return { id: body.user.id as string, headers: auth(body.accessToken) };
}

async function issue(settings: Partial<CreateUserTokenRequest> = {}) {
  const { body } = await api()
    .post(tokens)
    .set(owner.headers)
    .send({ name: "Build agent", boardId, expiresAt: null, ...settings })
    .expect(201);
  policy.calls.length = 0;
  return body as CreateUserTokenResponse;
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
  owner = await register("key-owner@example.com");
  other = await register("other-owner@example.com");
  const { body } = await api()
    .post("/api/v1/boards")
    .set(owner.headers)
    .send({ title: "Replacement", template: "starter" })
    .expect(201);
  boardId = body.id;
});

beforeEach(() => {
  policy.deny = false;
});

afterAll(async () => {
  await app.close();
});

it("keeps the existing key usable when replacement times out on the board lock", async () => {
  const previous = await issue();
  const id = previous.apiToken.id;
  const before = await db.apiToken.count({ where: { userId: owner.id } });
  let markBoardLocked!: () => void;
  const boardLocked = new Promise<void>((resolve) => {
    markBoardLocked = resolve;
  });
  const blocker = db.$transaction(
    async (tx) => {
      await lockBoardWrites(tx, [boardId]);
      markBoardLocked();
      await delay(6_000);
    },
    { timeout: 12_000 },
  );
  try {
    await Promise.race([boardLocked, blocker]);
    const response = await replace(id);
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: "board_write_timeout",
      retryable: true,
    });
  } finally {
    await blocker;
  }
  expect(await db.apiToken.count({ where: { userId: owner.id } })).toBe(before);
  expect(await db.apiToken.count({ where: { id, revokedAt: null } })).toBe(1);
  await identify(previous.token).expect(200);

  const { body } = await replace(id).expect(201);
  await identify(previous.token).expect(401);
  await identify(body.token as string).expect(200);
  expect(await db.apiToken.count({ where: { userId: owner.id } })).toBe(
    before + 1,
  );
});

it("rolls back a denied replacement including the session, then retires the old key atomically", async () => {
  const old = await issue({ trustedCi: true });
  const id = old.apiToken.id;
  const session = await api()
    .post(`/api/v1/boards/${boardId}/agent-sessions`)
    .set(auth(old.token))
    .send({})
    .expect(201);
  const currentSession = () =>
    db.agentSession.findUniqueOrThrow({ where: { id: session.body.id } });
  const changes = (newId: string) =>
    db.securityAuditLog.findMany({
      where: {
        userId: owner.id,
        OR: [
          { action: "token.created", targetId: newId },
          { action: "token.revoked", targetId: id },
        ],
      },
    });
  const fact = (tokenId: string) => ({
    operation: "token.create",
    actorId: owner.id,
    tokenId,
    replacedTokenId: id,
  });

  await identify(old.token).expect(200);
  policy.calls.length = 0;
  policy.deny = true;
  const denied = await replace(id).expect(429).expect("Retry-After", "30");
  expect(denied.body.code).toBe("issue_limit");
  expect(denied.body).not.toHaveProperty("token");
  const [attempt] = policy.calls;
  if (attempt?.operation !== "token.create")
    throw new Error("Missing issuance");
  expect(policy.calls).toEqual([fact(attempt.tokenId)]);
  expect(await db.apiToken.count({ where: { id: attempt.tokenId } })).toBe(0);
  expect(await changes(attempt.tokenId)).toHaveLength(0);
  expect((await currentSession()).endedAt).toBeNull();
  await identify(old.token).expect(200);

  policy.deny = false;
  policy.calls.length = 0;
  const { body } = await replace(id)
    .expect(201)
    .expect("Cache-Control", "no-store");
  const { token, apiToken } = body as CreateUserTokenResponse;
  expect(apiToken.id).not.toBe(id);
  expect(apiToken).toMatchObject({
    trustedCi: true,
    expiresAt: null,
    revokedAt: null,
  });
  expect(policy.calls).toEqual([fact(apiToken.id)]);
  const closed = await currentSession();
  expect(closed.endedAt).not.toBeNull();
  expect(closed).toMatchObject({
    status: "cancelled",
    endReason: "cancelled",
  });
  await identify(old.token).expect(401);
  await identify(token).expect(200);
  const audit = await changes(apiToken.id);
  expect(audit).toHaveLength(2);
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: "token.created",
        targetId: apiToken.id,
        details: expect.objectContaining({ replacedTokenId: id }),
      }),
      expect.objectContaining({
        action: "token.revoked",
        targetId: id,
        details: expect.objectContaining({ replacementId: apiToken.id }),
      }),
    ]),
  );
  const list = await api().get(tokens).set(owner.headers).expect(200);
  const publicData = JSON.stringify([audit, list.body, apiToken]);
  for (const secret of [old.token, token]) {
    expect(publicData.includes(secret)).toBe(false);
    expect(
      publicData.includes(createHash("sha256").update(secret).digest("hex")),
    ).toBe(false);
  }
});

it("preserves the exact expiry, restrictions and both independent pause sources", async () => {
  const expiresAt = Date.now() + 86_400_000;
  const {
    apiToken: { id },
  } = await issue({
    expiresAt: new Date(expiresAt).toISOString(),
    scopePreset: "reviewer",
    readOnly: true,
    rateLimitPerMinute: 120,
  });
  await api()
    .patch(`${tokens}/${id}`)
    .set(owner.headers)
    .send({ journalRead: true })
    .expect(200);
  const pause = await api()
    .post(`${tokens}/${id}/pause`)
    .set(owner.headers)
    .send({ reason: "Maintenance" })
    .expect(200);
  const stop = await api()
    .post("/api/v1/agents/pause-all")
    .set(owner.headers)
    .send({})
    .expect(200);
  const { body } = await replace(id).expect(201);
  expect(body.apiToken).toMatchObject({
    name: "Build agent",
    boardId,
    expiresAt,
    readOnly: true,
    scopePreset: "reviewer",
    effectiveTokenScope: "observer",
    rateLimitPerMinute: 120,
    trustedCi: false,
    journalRead: true,
    individualPausedAt: pause.body.individualPausedAt,
    individualPausedBy: owner.id,
    individualPausedReason: "Maintenance",
    stopAllPausedAt: stop.body.pausedAt,
    stopAllPausedBy: owner.id,
    paused: true,
  });
  await api()
    .post("/api/v1/agents/resume-all")
    .set(owner.headers)
    .send({})
    .expect(200);
  const resumed = await db.apiToken.findUniqueOrThrow({
    where: { id: body.apiToken.id },
  });
  expect(resumed.stopAllPausedAt).toBeNull();
  expect(resumed.individualPausedAt?.getTime()).toBe(
    pause.body.individualPausedAt,
  );
});

it("refuses PAT callers, foreign, missing, expired and revoked keys before issuance", async () => {
  const {
    token,
    apiToken: { id },
  } = await issue();
  await replace(id, auth(token)).expect(403);
  await replace(id, other.headers).expect(404);
  await replace("unknown").expect(404);
  await db.apiToken.update({ where: { id }, data: { expiresAt: new Date(0) } });
  expect((await replace(id).expect(409)).body.code).toBe("token_inactive");
  expect(
    (await db.apiToken.findUniqueOrThrow({ where: { id } })).revokedAt,
  ).toBeNull();
  await api().delete(`${tokens}/${id}`).set(owner.headers).expect(200);
  expect((await replace(id).expect(409)).body.code).toBe("token_inactive");
  expect(policy.calls).toHaveLength(0);
});

it("keeps the previous key when its board membership has expired", async () => {
  const { apiToken } = await issue();
  const where = { boardId_userId: { boardId, userId: owner.id } };
  await db.boardMember.update({
    where,
    data: { expiresAt: new Date(0) },
  });
  try {
    await replace(apiToken.id).expect(400);
    const previous = await db.apiToken.findUniqueOrThrow({
      where: { id: apiToken.id },
    });
    expect(previous.revokedAt).toBeNull();
    expect(policy.calls).toHaveLength(0);
  } finally {
    await db.boardMember.update({ where, data: { expiresAt: null } });
  }
});

it("issues only one successor for simultaneous requests on the same key", async () => {
  const {
    apiToken: { id },
  } = await issue();
  const [winner, loser] = (await Promise.all([replace(id), replace(id)])).sort(
    (a, b) => a.status - b.status,
  );
  expect([winner.status, loser.status]).toEqual([201, 409]);
  expect(loser.body.code).toBe("token_inactive");
  expect(loser.body).not.toHaveProperty("token");
  expect(policy.calls).toEqual([
    {
      operation: "token.create",
      actorId: owner.id,
      replacedTokenId: id,
      tokenId: winner.body.apiToken.id,
    },
  ]);
  await identify(winner.body.token).expect(200);
});

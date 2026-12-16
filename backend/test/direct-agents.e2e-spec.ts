import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  AGENT_SESSION_STALE_MS,
  type CreateUserTokenResponse,
} from "@janosik/shared";
import type {
  Decision,
  DirectIntent,
  SqlPort,
  WritePolicy,
} from "@janosik/sdk";
import request from "supertest";
import { AppModule } from "@/app.module";
import { touchAgentSessionAfterWrite } from "@/agent-sessions/agent-session-context";
import { AgentSessionsService } from "@/agent-sessions/agent-sessions.service";
import { setupApp } from "@/common/app-setup";
import * as locks from "@/common/board-locks";
import * as clock from "@/common/database-clock";
import { PolicyGate } from "@/common/write-policy";
import { PrismaService } from "@/common/prisma/prisma.service";
import { RealtimeService } from "@/realtime/realtime.service";
import { wipeAll } from "./support/wipe";

class Probe implements WritePolicy {
  readonly requires = {
    protocol: 4,
    boardCommands: 4,
    provisioning: 2,
    directOperations: 7,
  } as const;
  readonly calls: DirectIntent[] = [];
  deny = false;
  denyRenewal = false;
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
    // Inspect the uncommitted resource through the caller's transaction.
    switch (intent.operation) {
      case "token.create":
      case "token.update": {
        const rows = await port.query`SELECT "readOnly" FROM "ApiToken"
          WHERE id = ${intent.tokenId} AND "userId" = ${intent.actorId}`;
        expect(rows).toEqual([
          { readOnly: intent.operation === "token.update" },
        ]);
        break;
      }
      case "session.start":
      case "session.resume": {
        const rows = await port.query`SELECT "pausedAt" FROM "AgentSession"
          WHERE id = ${intent.sessionId} AND "apiTokenId" = ${intent.apiTokenId}
          AND "boardId" = ${intent.boardId} AND "endedAt" IS NULL
          AND "lastHeartbeatAt" >= ${new Date(Date.now() - AGENT_SESSION_STALE_MS)}`;
        expect(rows).toEqual([{ pausedAt: null }]);
        break;
      }
    }
    const deny =
      intent.operation === "session.heartbeat" ? this.denyRenewal : this.deny;
    return deny ? { kind: "deny", code: "agents_denied" } : { kind: "allow" };
  }
}

class Extension {}
let app: INestApplication;
let db: PrismaService;
let policy: Probe;
let admin: Awaited<ReturnType<typeof register>>;
let agent: typeof admin;
let boardId: string;
let columnId: string;
let cardId: string;
const api = () => request(app.getHttpServer());
const tokens = "/api/v1/users/me/tokens";
const sessions = () => `/api/v1/boards/${boardId}/agent-sessions`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const post = (
  url: string,
  headers: ReturnType<typeof auth>,
  data: object = {},
) => api().post(url).set(headers).send(data);
const readSession = (id: string) =>
  db.agentSession.findUniqueOrThrow({ where: { id } });

async function register(email: string) {
  const { body } = await api()
    .post("/api/v1/auth/register")
    .send({ email, password: "correct horse battery" })
    .expect(201);
  return { id: body.user.id as string, headers: auth(body.accessToken) };
}

function createToken() {
  return post(tokens, agent.headers, {
    name: "Private key label",
    boardId,
    expiresAt: null,
  });
}

async function token() {
  const { body } = await createToken().expect(201);
  const created = body as CreateUserTokenResponse;
  return { id: created.apiToken.id, headers: auth(created.token) };
}

async function staleSession(headers: ReturnType<typeof auth>) {
  const { body } = await post(sessions(), headers).expect(201);
  const stale = new Date(Date.now() - AGENT_SESSION_STALE_MS - 60_000);
  const { id } = await db.agentSession.update({
    where: { id: body.id },
    data: { lastHeartbeatAt: stale },
  });
  return { id, stale };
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
  admin = await register("direct-admin@example.com");
  agent = await register("direct-agent@example.com");
});

beforeEach(async () => {
  policy.deny = false;
  policy.denyRenewal = false;
  const { body } = await post("/api/v1/boards", admin.headers, {
    title: "Agents",
    template: "starter",
  }).expect(201);
  boardId = body.id;
  columnId = body.columns[0].id;
  cardId = Object.keys(body.cards)[0];
  await db.boardMember.create({
    data: { boardId, userId: agent.id, acceptedAt: new Date() },
  });
  policy.calls.length = 0;
});

afterEach(() => {
  jest.restoreAllMocks();
});
afterAll(async () => {
  await app.close();
});

it("checks only real key changes, excludes secrets and rolls back a denied edit with its audit", async () => {
  policy.deny = true;
  const refused = await createToken().expect(409);
  expect(refused.body).toMatchObject({ code: "agents_denied" });
  expect(refused.body).not.toHaveProperty("token");
  expect(policy.calls).toEqual([
    {
      operation: "token.create",
      actorId: agent.id,
      tokenId: expect.any(String),
    },
  ]);
  expect(await db.apiToken.count({ where: { boardId } })).toBe(0);
  const [denied] = policy.calls;
  if (denied.operation !== "token.create")
    throw new Error("Missing key decision");
  expect(
    await db.securityAuditLog.count({
      where: { action: "token.created", targetId: denied.tokenId },
    }),
  ).toBe(0);

  policy.deny = false;
  const key = await token();
  const url = `${tokens}/${key.id}`;
  const update = (headers = agent.headers) =>
    api().patch(url).set(headers).send({ readOnly: true });
  await update(admin.headers).expect(404);
  await update(key.headers).expect(403);
  expect(policy.calls).toHaveLength(2);
  policy.deny = true;
  await update().expect(409);
  expect(
    await db.apiToken.findUniqueOrThrow({ where: { id: key.id } }),
  ).toMatchObject({ readOnly: false });
  const edits = () =>
    db.securityAuditLog.count({
      where: { action: "token.updated", targetId: key.id },
    });
  expect(await edits()).toBe(0);
  policy.deny = false;
  await Promise.all([update().expect(200), update().expect(200)]);
  expect(await edits()).toBe(1);
  const change = {
    operation: "token.update",
    actorId: agent.id,
    tokenId: key.id,
  };
  expect(policy.calls.slice(1)).toEqual([
    { operation: "token.create", actorId: agent.id, tokenId: key.id },
    change,
    change,
  ]);
});

it("rolls back a denied start or resume and charges only the winning retry", async () => {
  const key = await token();
  const requestId = randomUUID();
  const start = () =>
    api()
      .post(sessions())
      .set(key.headers)
      .set("Idempotency-Key", requestId)
      .send({ name: "Private session", model: "Private model" });
  const events = jest.spyOn(app.get(RealtimeService), "publish");
  const activities = (type: string) =>
    db.activity.count({ where: { boardId, type } });
  policy.calls.length = 0;
  policy.deny = true;
  await start().expect(409);
  expect(await db.agentSession.count({ where: { boardId } })).toBe(0);
  expect(await activities("agent_session_started")).toBe(0);
  expect(events).not.toHaveBeenCalled();
  policy.deny = false;
  const {
    body: { id },
  } = await start().expect(201);
  policy.deny = true;
  expect((await start().expect(201)).body.id).toBe(id);
  const startIntent = {
    operation: "session.start",
    actorId: agent.id,
    boardId,
    apiTokenId: key.id,
    sessionId: id,
  };
  expect(policy.calls).toEqual([
    { ...startIntent, sessionId: expect.any(String) },
    startIntent,
  ]);
  expect(await activities("agent_session_started")).toBe(1);
  expect(events).toHaveBeenCalledTimes(1);

  const url = `${sessions()}/${id}`;
  const resume = (headers = admin.headers) =>
    post(url + "/resume", headers, { reason: "Private reason" });
  await post(url + "/pause", admin.headers).expect(200);
  policy.calls.length = 0;
  events.mockClear();
  await resume(agent.headers).expect(403);
  await resume(key.headers).expect(403);
  const service = app.get(AgentSessionsService);
  const original = service.resumeSession.bind(service);
  const role = (role: "ADMIN" | "MEMBER") =>
    db.boardMember.update({
      where: { boardId_userId: { boardId, userId: admin.id } },
      data: { role },
    });
  const queued = jest
    .spyOn(service, "resumeSession")
    .mockImplementationOnce(async (...args) => {
      await role("MEMBER");
      return original(...args);
    });
  await resume().expect(403);
  expect(queued).toHaveBeenCalledTimes(1);
  await role("ADMIN");
  expect(policy.calls).toEqual([]);
  await resume().expect(409);
  expect((await readSession(id)).pausedAt).not.toBeNull();
  expect(await activities("agent_session_resumed")).toBe(0);
  expect(events).not.toHaveBeenCalled();
  policy.deny = false;
  await Promise.all([resume().expect(200), resume().expect(200)]);
  const intent = {
    operation: "session.resume",
    reason: "explicit",
    actorId: admin.id,
    sessionOwnerId: agent.id,
    boardId,
    apiTokenId: key.id,
    sessionId: id,
  };
  expect(policy.calls).toEqual([intent, intent]);
  expect(await activities("agent_session_resumed")).toBe(1);
  expect(events).toHaveBeenCalledTimes(1);
});

it("does not revive a session that expired while waiting for its owner's lock", async () => {
  const key = await token();
  const { body } = await post(sessions(), key.headers).expect(201);
  const { id } = body;
  const lastHeartbeatAt = new Date(
    Date.now() - AGENT_SESSION_STALE_MS + 10_000,
  );
  await db.agentSession.update({ where: { id }, data: { lastHeartbeatAt } });
  const realtime = app.get(RealtimeService);
  const events = jest.spyOn(realtime, "publish");
  const lock = locks.lockUserMemberships;
  const delayed = jest
    .spyOn(locks, "lockUserMemberships")
    .mockImplementationOnce(async (tx, ids) => {
      await lock(tx, ids);
      jest
        .spyOn(clock, "databaseNow")
        .mockResolvedValueOnce(
          new Date(lastHeartbeatAt.getTime() + AGENT_SESSION_STALE_MS),
        );
    });
  await touchAgentSessionAfterWrite(db, realtime, id, app.get(PolicyGate));
  expect((await readSession(id)).lastHeartbeatAt).toEqual(lastHeartbeatAt);
  expect(delayed).toHaveBeenCalledWith(expect.anything(), [agent.id]);
  expect(events).not.toHaveBeenCalled();
});

it("requires explicit recovery for a stale session and renews concurrent heartbeats once", async () => {
  const key = await token();
  const other = await token();
  const { id, stale } = await staleSession(key.headers);
  const read = () => readSession(id);
  const heartbeat = (headers = key.headers) =>
    post(`${sessions()}/${id}/heartbeat`, headers, {
      summary: "Private status",
    });
  const realtime = app.get(RealtimeService);
  const events = jest.spyOn(realtime, "publish");
  await api()
    .post(`/api/v1/boards/${boardId}/commands`)
    .set(key.headers)
    .set("X-Agent-Session", id)
    .send({
      commandId: randomUUID(),
      action: {
        type: "ADD_CARD",
        boardId,
        columnId,
        newCardId: randomUUID(),
        title: "Write",
        at: Date.now(),
      },
    })
    .expect(200);
  expect(events).not.toHaveBeenCalledWith(
    boardId,
    expect.objectContaining({ type: "agent", op: "heartbeat" }),
  );
  expect((await read()).lastHeartbeatAt).toEqual(stale);
  events.mockClear();
  policy.calls.length = 0;
  policy.deny = true;
  await heartbeat(other.headers).expect(403);
  expect(policy.calls).toEqual([]);
  await heartbeat().expect(409);
  expect(await read()).toMatchObject({
    lastHeartbeatAt: stale,
    lastHeartbeatPublishedAt: null,
    summary: null,
  });
  expect(events).not.toHaveBeenCalled();

  policy.deny = false;
  await Promise.all([heartbeat().expect(200), heartbeat().expect(200)]);
  policy.denyRenewal = true;
  await heartbeat().expect(409);
  const intent = {
    operation: "session.resume",
    reason: "heartbeat",
    actorId: agent.id,
    sessionOwnerId: agent.id,
    boardId,
    apiTokenId: key.id,
    sessionId: id,
  };
  const renewal = {
    operation: "session.heartbeat",
    source: "heartbeat",
    actorId: agent.id,
    boardId,
    apiTokenId: key.id,
    sessionId: id,
    previousHeartbeatAt: expect.any(Number),
  };
  expect(policy.calls).toEqual([intent, intent, renewal, renewal]);
  expect((await read()).lastHeartbeatAt.getTime()).toBeGreaterThan(
    stale.getTime(),
  );
  expect(events).toHaveBeenCalledTimes(1);

  // Standalone still allows implicit liveness recovery after a committed write.
  await db.agentSession.update({
    where: { id },
    data: { lastHeartbeatAt: stale },
  });
  await touchAgentSessionAfterWrite(db, realtime, id, undefined);
  expect((await read()).lastHeartbeatAt.getTime()).toBeGreaterThan(
    stale.getTime(),
  );
});

it("revalidates token expiry after the heartbeat guard and before recovery", async () => {
  const key = await token();
  const { id, stale } = await staleSession(key.headers);
  const service = app.get(AgentSessionsService);
  const heartbeat = service.heartbeat.bind(service);
  const spy = jest
    .spyOn(service, "heartbeat")
    .mockImplementationOnce(async (...args) => {
      await db.apiToken.update({
        where: { id: key.id },
        data: { expiresAt: new Date(0) },
      });
      return heartbeat(...args);
    });
  policy.calls.length = 0;
  await post(`${sessions()}/${id}/heartbeat`, key.headers).expect(401);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(policy.calls).toEqual([]);
  expect((await readSession(id)).lastHeartbeatAt).toEqual(stale);
});

it("allows safety controls, end, revocation and cleanup even when all allocations are denied", async () => {
  const key = await token();
  const start = () => post(sessions(), key.headers).expect(201);
  const first = (await start()).body.id;
  const second = (await start()).body.id;
  const url = `${sessions()}/${first}`;
  const tokenUrl = `${tokens}/${key.id}`;
  const claim = (sessionId: string) =>
    db.card.update({
      where: { id: cardId },
      data: {
        claimedBy: agent.id,
        claimedByTokenId: key.id,
        claimedBySessionId: sessionId,
        leaseUntil: new Date(Date.now() + 60_000),
      },
    });
  const readCard = () => db.card.findUniqueOrThrow({ where: { id: cardId } });
  const released = {
    claimedBy: null,
    claimedByTokenId: null,
    claimedBySessionId: null,
    leaseUntil: null,
  };
  await claim(first);
  policy.calls.length = 0;
  policy.deny = true;
  await post(url + "/pause", admin.headers).expect(200);
  await post(tokenUrl + "/pause", agent.headers).expect(200);
  await post(sessions(), key.headers).expect(403);
  const beat = await post(url + "/heartbeat", key.headers).expect(200);
  expect(beat.body.paused).toBe(true);
  await post(url + "/end", key.headers).expect(200);
  expect(await readCard()).toMatchObject(released);
  await claim(second);
  await post(url + "/end", key.headers).expect(200);
  expect((await readCard()).claimedBySessionId).toBe(second);
  await api().delete(tokenUrl).set(agent.headers).expect(200);
  expect(await readCard()).toMatchObject(released);
  await api()
    .delete(tokenUrl + "/permanent")
    .set(agent.headers)
    .expect(200);
  expect((await readSession(first)).status).toBe("completed");
  expect((await readSession(second)).status).toBe("cancelled");
  expect(await db.apiToken.findUnique({ where: { id: key.id } })).toBeNull();
  expect(policy.calls).toEqual([
    {
      operation: "session.heartbeat",
      source: "heartbeat",
      actorId: agent.id,
      apiTokenId: key.id,
      boardId,
      sessionId: first,
      previousHeartbeatAt: expect.any(Number),
    },
  ]);
});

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
import { HotPathCacheService } from "@/common/hot-path-cache.service";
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
  readonly scopes: DirectIntent[] = [];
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
  async direct(_port: SqlPort, intent: DirectIntent): Promise<Decision> {
    if (intent.operation === "session.resumeScope") {
      this.scopes.push(intent);
      if (this.deny) return { kind: "deny", code: "session_capacity" };
    }
    return { kind: "allow" };
  }
}

class Extension {}
let app: INestApplication;
let db: PrismaService;
let policy: Probe;
let actorId: string;
let auth: { Authorization: string };
const api = () => request(app.getHttpServer());
const post = (path: string, data = {}) =>
  api()
    .post("/api/v1/" + path)
    .set(auth)
    .send(data);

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
  const { body } = await api()
    .post("/api/v1/auth/register")
    .send({ email: "resume@example.com", password: "correct horse battery" })
    .expect(201);
  actorId = body.user.id;
  auth = { Authorization: `Bearer ${body.accessToken}` };
});

beforeEach(() => {
  policy.deny = true;
  policy.scopes.length = 0;
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
});

it("rolls back a denied board resume and publishes only the winning retry", async () => {
  const boardId: string = (
    await post("boards", { title: "Paused" }).expect(201)
  ).body.id;
  const path = `boards/${boardId}/agents/`;
  const resume = () => post(path + "resume");
  await post(path + "pause", { reason: "Private reason" }).expect(200);
  const publish = jest.spyOn(app.get(RealtimeService), "publish");
  const events = () =>
    db.activity.count({ where: { boardId, type: "agents_resumed" } });
  const fact = {
    operation: "session.resumeScope",
    actorId,
    scope: "board",
    boardId,
  };

  expect((await resume().expect(409)).body.code).toBe("session_capacity");
  expect(policy.scopes).toEqual([fact]);
  const board = await db.board.findUniqueOrThrow({ where: { id: boardId } });
  expect(board.agentsPausedAt).not.toBeNull();
  expect(board.agentsPauseReason).toBe("Private reason");
  expect(await events()).toBe(0);
  expect(publish).not.toHaveBeenCalledWith(
    boardId,
    expect.objectContaining({ op: "resumed" }),
  );

  policy.deny = false;
  await Promise.all([resume().expect(200), resume().expect(200)]);
  expect(policy.scopes).toEqual([fact, fact]);
  expect(await events()).toBe(1);
  expect(publish).toHaveBeenCalledWith(
    boardId,
    expect.objectContaining({ op: "resumed", scope: "board" }),
  );
});

it("checks only changed keys together and preserves both pause sources on refusal", async () => {
  const keys = "users/me/tokens";
  const issue = async (name: string): Promise<string> =>
    (await post(keys, { name }).expect(201)).body.apiToken.id;
  const first = await issue("Worker");
  const second = await issue("Reviewer");
  const revoked = await issue("Retired");
  await post(`${keys}/${first}/pause`, { reason: "Private reason" }).expect(
    200,
  );
  await post("agents/pause-all").expect(200);
  await api().delete(`/api/v1/${keys}/${revoked}`).set(auth).expect(200);
  const invalidate = jest.spyOn(app.get(HotPathCacheService), "invalidatePat");
  const state = (id: string) =>
    db.apiToken.findUniqueOrThrow({ where: { id } });
  const resume = () => post(`${keys}/${first}/resume`);
  const resumeAll = () => post("agents/resume-all");
  const fact = (...ids: string[]) => ({
    operation: "session.resumeScope",
    actorId,
    scope: "keys",
    apiTokenIds: ids.sort(),
  });
  const batch = fact(first, second);
  await resumeAll().expect(409);
  expect(policy.scopes).toEqual([batch]);
  expect((await state(first)).stopAllPausedAt).not.toBeNull();
  expect((await state(second)).stopAllPausedAt).not.toBeNull();
  expect(invalidate).not.toHaveBeenCalled();

  policy.deny = false;
  await Promise.all([resumeAll().expect(200), resumeAll().expect(200)]);
  expect(policy.scopes).toEqual([batch, batch]);
  expect((await state(first)).stopAllPausedAt).toBeNull();
  expect((await state(second)).stopAllPausedAt).toBeNull();
  expect((await state(revoked)).stopAllPausedAt).not.toBeNull();
  invalidate.mockClear();

  policy.deny = true;
  await resume().expect(409);
  expect(invalidate).not.toHaveBeenCalled();
  expect((await state(first)).individualPausedReason).toBe("Private reason");
  policy.deny = false;
  await Promise.all([resume().expect(200), resume().expect(200)]);
  expect(policy.scopes).toEqual([batch, batch, fact(first), fact(first)]);
  expect((await state(first)).individualPausedAt).toBeNull();
  const audit = await db.securityAuditLog.findMany({
    where: {
      userId: actorId,
      action: { in: ["token.resumed", "agents.resumed_all"] },
    },
    select: { action: true },
  });
  expect(audit.map((row) => row.action).sort()).toEqual([
    "agents.resumed_all",
    "token.resumed",
  ]);
});

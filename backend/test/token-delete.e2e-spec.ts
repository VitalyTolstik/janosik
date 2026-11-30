import { randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  Board,
  CreateUserTokenResponse,
  UserTokenDto,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

const OWNER_EMAIL = "token-delete-owner@example.com";
const OTHER_EMAIL = "token-delete-other@example.com";
const PASSWORD = "correct horse battery";

/**
 * JC-088: a revoked personal API key can be removed from the owner's account
 * list. The route is session-only and owner-only, refuses an active key, and
 * hard-deletes only the credential row: command/session/activity history and
 * the `token.deleted` security audit row stay readable.
 */
describe("API token record deletion (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ownerSession: string;
  let ownerId: string;
  let otherSession: string;
  let boardId: string;
  let cardId: string;
  let tokenId: string;
  let pat: string;
  let agentSessionId: string;
  let commandId: string;
  let runId: string;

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
    ownerSession = owner.accessToken;
    ownerId = owner.id;
    otherSession = (await register(OTHER_EMAIL, "Other")).accessToken;
    boardId = await createBoard(ownerSession, "Token history board");
    cardId = "card-token-history";
    await command(ownerSession, {
      type: "ADD_COLUMN",
      newColumnId: "col-token-history",
      title: "Todo",
    });
    await command(ownerSession, {
      type: "ADD_CARD",
      newCardId: cardId,
      columnId: "col-token-history",
      title: "Keep the trace",
    });

    const created = await server()
      .post("/api/v1/users/me/tokens")
      .set(auth(ownerSession))
      .send({
        name: "retired key",
        expiresAt: null,
        scopePreset: "worker",
      })
      .expect(201);
    const body = created.body as CreateUserTokenResponse;
    tokenId = body.apiToken.id;
    pat = body.token;

    agentSessionId = await server()
      .post(`/api/v1/boards/${boardId}/agent-sessions`)
      .set(auth(pat))
      .send({ name: "historian" })
      .expect(201)
      .then((res) => res.body.id as string);

    commandId = randomUUID();
    await server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth(pat))
      .set("X-Agent-Session", agentSessionId)
      .send({
        commandId,
        action: { boardId, at: Date.now(), type: "TOUCH_CARD", cardId },
      })
      .expect(200);

    runId = randomUUID();
    await prisma.agentRun.create({
      data: {
        id: runId,
        boardId,
        apiTokenId: tokenId,
        agentSessionId,
        actorId: ownerId,
        kind: "single",
        commandCount: 1,
      },
    });
  });

  afterAll(async () => {
    await wipeAll(prisma);
    await app.close();
  });

  const server = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const deleteRecord = (session = ownerSession, id = tokenId) =>
    server()
      .delete(`/api/v1/users/me/tokens/${id}/permanent`)
      .set(auth(session));

  function register(
    email: string,
    displayName: string,
  ): Promise<{ accessToken: string; id: string }> {
    return server()
      .post("/api/v1/auth/register")
      .send({ email, password: PASSWORD, displayName })
      .expect(201)
      .then((res) => ({
        accessToken: res.body.accessToken as string,
        id: res.body.user.id as string,
      }));
  }

  function createBoard(session: string, title: string): Promise<string> {
    return server()
      .post("/api/v1/boards")
      .set(auth(session))
      .send({ title })
      .expect(201)
      .then((res) => (res.body as Board).id);
  }

  async function command(
    session: string,
    action: Record<string, unknown>,
  ): Promise<void> {
    await server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth(session))
      .send({
        commandId: randomUUID(),
        action: { boardId, at: Date.now(), ...action },
      })
      .expect(200);
  }

  it("protects active keys, foreign records and PAT callers", async () => {
    const active = await deleteRecord().expect(409);
    expect((active.body as { code?: string }).code).toBe("token_active");
    expect(
      await prisma.apiToken.findUnique({ where: { id: tokenId } }),
    ).not.toBeNull();

    await deleteRecord(otherSession).expect(404);
    expect(
      await prisma.apiToken.findUnique({ where: { id: tokenId } }),
    ).not.toBeNull();

    const viaPat = await server()
      .delete(`/api/v1/users/me/tokens/${tokenId}/permanent`)
      .set(auth(pat))
      .expect(403);
    expect((viaPat.body as { code?: string }).code).toBe("pat_forbidden");
  });

  it("deletes only after revocation and removes the list record", async () => {
    await server()
      .delete(`/api/v1/users/me/tokens/${tokenId}`)
      .set(auth(ownerSession))
      .expect(200);
    expect(
      await prisma.apiToken.findUnique({ where: { id: tokenId } }),
    ).not.toBeNull();

    await deleteRecord().expect(200);
    expect(
      await prisma.apiToken.findUnique({ where: { id: tokenId } }),
    ).toBeNull();

    const listed = await server()
      .get("/api/v1/users/me/tokens")
      .set(auth(ownerSession))
      .expect(200);
    expect(
      (listed.body as UserTokenDto[]).some((token) => token.id === tokenId),
    ).toBe(false);

    const audit = await prisma.securityAuditLog.findFirst({
      where: { action: "token.deleted", targetId: tokenId },
    });
    expect(audit).not.toBeNull();
    expect(audit?.details).toMatchObject({
      name: "retired key",
      scopePreset: "worker",
      revokedAt: expect.any(String),
    });
  });

  it("keeps commands, sessions and activity readable after the delete", async () => {
    const storedCommand = await prisma.command.findFirst({
      where: { id: commandId },
    });
    expect(storedCommand).toMatchObject({
      apiTokenId: tokenId,
      agentSessionId: agentSessionId,
      actorType: "agent",
    });

    const commands = await server()
      .get(`/api/v1/boards/${boardId}/commands`)
      .query({ since: 0, apiTokenId: tokenId })
      .set(auth(ownerSession))
      .expect(200);
    expect(
      (
        commands.body as Array<{
          commandId: string;
          apiTokenId?: string;
        }>
      ).some(
        (entry) =>
          entry.commandId === commandId && entry.apiTokenId === tokenId,
      ),
    ).toBe(true);

    const session = await server()
      .get(`/api/v1/boards/${boardId}/agent-sessions/${agentSessionId}`)
      .set(auth(ownerSession))
      .expect(200);
    expect(session.body).toMatchObject({ id: agentSessionId });

    const activity = await server()
      .get(`/api/v1/boards/${boardId}/activity`)
      .set(auth(ownerSession))
      .expect(200);
    expect(
      (activity.body.items as Array<{ apiTokenId?: string }>).some(
        (entry) => entry.apiTokenId === tokenId,
      ),
    ).toBe(true);

    const runs = await server()
      .get(`/api/v1/boards/${boardId}/runs`)
      .query({ apiTokenId: tokenId })
      .set(auth(ownerSession))
      .expect(200);
    expect(
      (
        runs.body as Array<{
          id: string;
          apiTokenId: string | null;
        }>
      ).some((run) => run.id === runId && run.apiTokenId === tokenId),
    ).toBe(true);
    expect(
      await prisma.agentRun.findFirst({ where: { apiTokenId: tokenId } }),
    ).not.toBeNull();
  });
});

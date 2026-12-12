import { randomBytes, randomUUID } from "node:crypto";
import {
  ServiceUnavailableException,
  type INestApplication,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { hash } from "argon2";
import request from "supertest";
import { JOURNAL_SESSION_HEADER } from "@janosik/shared";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { JournalService } from "@/common/journal.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

describe("Diagnostic journal HTTP contracts", () => {
  const updateRetention = jest.fn().mockResolvedValue({ ok: true });
  const recordBrowserLoss = jest.fn().mockResolvedValue(true);
  const listOwn = jest.fn();
  const push = jest.fn();
  const recordBrowser = jest.fn();
  const writeBrowserRecord = jest.fn();
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: string;
  let operator: string;
  let user: string;
  let pat: string;
  let keyId: string;
  const password = "test password for journal";
  const requestId = "web_" + randomUUID();
  const first = randomBytes(32).toString("base64url");
  const second = randomBytes(32).toString("base64url");

  const server = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JournalService)
      .useValue({
        updateRetention,
        listOwn,
        push,
        recordBrowser,
        recordBrowserLoss,
        writeBrowserRecord,
      })
      .compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    await wipeAll(prisma);

    const email = "journal-admin@example.test";
    await prisma.adminUser.create({
      data: { email, role: "OWNER", passwordHash: await hash(password) },
    });
    admin = (
      await server()
        .post("/api/v1/admin/auth/login")
        .send({ email, password })
        .expect(200)
    ).body.accessToken;
    const operatorEmail = "journal-operator@example.test";
    await prisma.adminUser.create({
      data: {
        email: operatorEmail,
        role: "OPERATOR",
        passwordHash: await hash(password),
      },
    });
    operator = (
      await server()
        .post("/api/v1/admin/auth/login")
        .send({ email: operatorEmail, password })
        .expect(200)
    ).body.accessToken;
    user = (
      await server()
        .post("/api/v1/auth/register")
        .send({
          email: "journal-user@example.test",
          password,
          displayName: "Journal User",
        })
        .expect(201)
    ).body.accessToken;
    const token = (
      await server()
        .post("/api/v1/users/me/tokens")
        .set(bearer(user))
        .send({ name: "journal", readOnly: true })
        .expect(201)
    ).body;
    pat = token.token;
    keyId = token.apiToken.id;
  });

  afterAll(async () => {
    if (prisma) await wipeAll(prisma);
    await app?.close();
  });

  it("describes scoped card misses without changing public errors or logging raw input", async () => {
    const { body: board } = await server()
      .post("/api/v1/boards")
      .set(bearer(user))
      .send({ title: "Journal board" })
      .expect(201);
    const id = randomUUID();
    for (const [path, lookup, conditional] of [
      ["JC-129", { reason: "key_as_id", key: "JC-129" }, false],
      ["JC-129", { reason: "key_as_id", key: "JC-129" }, true],
      [id, { reason: "id_not_found", id }, false],
      ["jnk_private", { reason: "id_not_found" }, false],
      ["by-key/jc-129", { reason: "key_not_found", key: "JC-129" }, false],
      [
        "by-key/JC-00000000000000000000000129",
        { reason: "key_not_found" },
        false,
      ],
      ["by-key/jnk_private", { reason: "invalid_key" }, false],
    ] as const) {
      const req = server()
        .get(`/api/v1/boards/${board.id}/cards/${path}`)
        .set(bearer(user));
      if (conditional) req.set("If-None-Match", "*");
      const { body } = await req.expect(404);
      expect(body.code).toBe("not_found");
      expect(body).not.toHaveProperty("context");
      expect(JSON.stringify(body)).not.toMatch(/JC-129|jnk_private|key_as_id/);
      const event = push.mock.calls.find(
        ([row]) => row.requestId === body.requestId,
      )?.[0];
      expect(event).toMatchObject({
        event: "cards.get",
        status: 404,
        code: "not_found",
        context: { actor: "human", boardId: board.id, cardLookup: lookup },
      });
      expect(JSON.stringify(event)).not.toContain("jnk_private");
    }
    const { body } = await server()
      .get("/api/v1/boards/missing/cards/JC-129")
      .set(bearer(user))
      .expect(404);
    const denied = push.mock.calls.find(
      ([row]) => row.requestId === body.requestId,
    )?.[0];
    expect(denied.context).not.toHaveProperty("cardLookup");
    expect(denied.context).not.toHaveProperty("boardId", "missing");
  });

  it("only exposes retention changes to instance admins", async () => {
    const url = "/api/v1/admin/observability/logs/retention";
    await server()
      .put(url)
      .set(bearer(user))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 })
      .expect(401);
    await server()
      .put(url)
      .set(bearer(pat))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 })
      .expect(401);
    await server()
      .put(url)
      .set(bearer(operator))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 })
      .expect(403);
    expect(updateRetention).not.toHaveBeenCalled();
    await server()
      .put(url)
      .set(bearer(admin))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 })
      .expect(200);
    expect(updateRetention).toHaveBeenCalledWith(200, 100, expect.any(String));
  });

  it("keeps a durable audit intent when the collector reply is lost", async () => {
    const operationId = randomUUID();
    const url = "/api/v1/admin/observability/logs/retention";
    const apply = () =>
      server().put(url).set(bearer(admin)).send({
        segmentMiB: 200,
        expectedSegmentMiB: 100,
        operationId,
      });
    const check = () =>
      prisma.adminAuditLog.findUniqueOrThrow({ where: { id: operationId } });

    updateRetention.mockImplementationOnce(async () => {
      expect((await check()).details).toMatchObject({ status: "pending" });
      throw new ServiceUnavailableException("Journal unavailable");
    });
    await apply().expect(503);
    expect((await check()).details).toMatchObject({ status: "pending" });
    await apply().expect(200);
    expect((await check()).details).toMatchObject({ status: "applied" });
    const count = updateRetention.mock.calls.length;
    await apply().expect(200);
    expect(updateRetention).toHaveBeenCalledTimes(count);
  });

  it("requires a fresh owner grant and isolates two connections sharing a key", async () => {
    const url = "/api/v1/agent-diagnostics/logs";
    const own = (session: string, code = "first-code") =>
      server()
        .get(url)
        .query({ requestId: code, owner: "ignored", cursor: "1:1" })
        .set(bearer(pat))
        .set(JOURNAL_SESSION_HEADER, session);
    await own(first).expect(403);
    expect(listOwn).not.toHaveBeenCalled();
    const updateUrl = `/api/v1/users/me/tokens/${keyId}`;
    await server()
      .patch(updateUrl)
      .set(bearer(pat))
      .send({ journalRead: true })
      .expect(403);
    await server()
      .patch(updateUrl)
      .set(bearer(user))
      .send({ journalRead: true })
      .expect(200);
    const me = await server()
      .get("/api/v1/auth/me")
      .set(bearer(pat))
      .set(JOURNAL_SESSION_HEADER, first)
      .expect(200);
    const code = me.headers["x-request-id"] as string;
    const event = push.mock.calls.find(
      ([entry]) => entry.requestId === code,
    )?.[0];
    expect(event.owner).toMatch(/^[a-f0-9]{64}$/);
    listOwn.mockImplementation((id, owner) =>
      Promise.resolve({
        records:
          id === code && owner === event.owner ? [{ event: "auth.get" }] : [],
      }),
    );
    await own(first, code).expect(200, { records: [{ event: "auth.get" }] });
    await own(second, code).expect(200, { records: [] });
    await own(second, "unknown").expect(200, { records: [] });
    await server()
      .get(url)
      .query({ requestId: code })
      .set(bearer(user))
      .set(JOURNAL_SESSION_HEADER, first)
      .expect(403);
    await server()
      .patch(updateUrl)
      .set(bearer(user))
      .send({ journalRead: false })
      .expect(200);
    await own(first, code).expect(403);
    await server()
      .get("/api/v1/Agent-Diagnostics/Logs/")
      .query({ requestId: code })
      .set(bearer(pat))
      .set(JOURNAL_SESSION_HEADER, first)
      .expect(403);
  });

  it("attributes a scope refusal for a valid key", async () => {
    const res = await server()
      .post("/api/v1/boards/import")
      .set(bearer(pat))
      .set(JOURNAL_SESSION_HEADER, first)
      .send({})
      .expect(403);
    const code = res.headers["x-request-id"];
    const event = push.mock.calls.find(
      ([entry]) => entry.requestId === code,
    )?.[0];
    expect(event).toMatchObject({
      owner: expect.stringMatching(/^[a-f0-9]{64}$/),
      status: 403,
    });
  });

  it("accepts only safe fields in a browser incident", async () => {
    const body = {
      requestId,
      event: "browser.chunk",
      release: "0.3.0",
      url: "https://example.test/secret?token=private",
      section: "admin",
      stack: "private details",
    };
    const endpoint = "/api/v1/browser-diagnostics";
    await server()
      .post(endpoint)
      .set("Sec-Fetch-Site", "cross-site")
      .send(body)
      .expect(400);
    expect(recordBrowser).not.toHaveBeenCalled();
    await server()
      .post(endpoint)
      .set("Sec-Fetch-Site", "same-origin")
      .send(body)
      .expect(204);
    expect(recordBrowser).toHaveBeenCalledWith({
      requestId,
      event: "browser.chunk",
      release: "0.3.0",
      context: { section: "admin" },
      level: "warn",
    });
    await server()
      .post(endpoint)
      .set("Host", "lan.example.test:3000")
      .set("Origin", "http://lan.example.test:3001")
      .send(body)
      .expect(400);
    await server()
      .post(endpoint)
      .set("Host", "lan.example.test:3000")
      .set("Origin", "http://lan.example.test:3000")
      .send(body)
      .expect(204);
    expect(recordBrowser).toHaveBeenCalledTimes(2);
  });
  it("only acknowledges an early startup incident after the collector accepts it", async () => {
    const event = { requestId, event: "browser.startup", release: "0.3.0" };
    writeBrowserRecord.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await server()
      .post("/api/v1/browser-diagnostics")
      .set("Sec-Fetch-Site", "same-origin")
      .send(event)
      .expect(503);
    await server()
      .post("/api/v1/browser-diagnostics")
      .set("Sec-Fetch-Site", "same-origin")
      .send(event)
      .expect(204);
    expect(writeBrowserRecord).toHaveBeenLastCalledWith({
      ...event,
      level: "warn",
    });
  });
});

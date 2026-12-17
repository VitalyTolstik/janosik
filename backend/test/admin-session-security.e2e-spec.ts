import type { INestApplication } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { hash } from "argon2";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { AdminAuthService } from "@/admin/admin-auth.service";
import { AdminService } from "@/admin/admin.service";
import { ADMIN_JWT_AUDIENCE, ADMIN_TOKEN_TYPE } from "@/admin/admin.types";
import { liveAdminSession } from "@/admin/admin-session";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { entityRef } from "@/common/journal-entities";
import { JournalHistoryService } from "@/common/journal-history.service";
import { JournalService } from "@/common/journal.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { ADMIN_REFRESH_COOKIE, cookieValue } from "./support/cookies";
import { wipeAll } from "./support/wipe";

describe("Master sessions and journal access", () => {
  let app: INestApplication;
  let db: PrismaService;
  let auth: AdminAuthService;
  let passwordHash: string;
  const peer = new PrismaService();
  const password = "synthetic admin passphrase";
  const logs = "/api/v1/admin/observability/logs";
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: "Bearer " + token });
  const retention = (token: string) =>
    http()
      .put(logs + "/retention")
      .set(bearer(token))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 });
  const read = (token: string) => http().get(logs).set(bearer(token));
  const renew = (cookie: string) =>
    http()
      .post("/api/v1/admin/auth/refresh")
      .set("Cookie", ADMIN_REFRESH_COOKIE + "=" + cookie);
  const updateRetention = jest.fn().mockResolvedValue({ ok: true });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JournalService)
      .useValue({
        push: jest.fn(),
        list: jest.fn().mockResolvedValue({ records: [] }),
        updateRetention,
      })
      .compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    db = app.get(PrismaService);
    await wipeAll(db);
    auth = app.get(AdminAuthService);
    passwordHash = await hash(password);
  });

  afterAll(async () => {
    await app.get(JournalHistoryService).flush();
    await wipeAll(db);
    await peer.$disconnect();
    await app.close();
  });

  async function owner() {
    const email = randomUUID() + "@example.test";
    await db.adminUser.create({ data: { email, role: "OWNER", passwordHash } });
    return auth.login({ email, password });
  }

  it("does not enable the extension's key-pause route in standalone mode", async () => {
    const session = await owner();
    await http()
      .put("/api/v1/admin/extensions/x-cloud/user-key-pause")
      .set(bearer(session.accessToken))
      .send({
        userId: "unused",
        expectedRevision: 1,
        expectedTokenIds: [],
        expectedUsableTokenIds: [],
        keepTokenIds: [],
        reason: "Standalone check",
      })
      .expect(404);
  });

  it("preserves independent sessions and closes the whole rotation family at logout", async () => {
    const first = await owner();
    const second = await auth.login({ email: first.admin.email, password });
    const rotated = await renew(first.refreshToken).expect(200);
    const successor = cookieValue(rotated, ADMIN_REFRESH_COOKIE);
    expect(rotated.body).not.toHaveProperty("familyId");
    await read(first.accessToken).expect(200);
    await read(rotated.body.accessToken).expect(200);
    await retention(rotated.body.accessToken).expect(200);
    const attempts = updateRetention.mock.calls.length;
    // The logout started with the old cookie before refresh completed.
    await http()
      .post("/api/v1/admin/auth/logout")
      .set("Cookie", ADMIN_REFRESH_COOKIE + "=" + first.refreshToken)
      .expect(200);
    for (const token of [first.accessToken, rotated.body.accessToken]) {
      await read(token).expect(401);
      await http()
        .get(logs + "/history")
        .query({ kind: "admin", value: first.admin.id })
        .set(bearer(token))
        .expect(401);
      await retention(token).expect(401);
    }
    expect(updateRetention).toHaveBeenCalledTimes(attempts);
    await renew(successor).expect(401);
    expect(
      await liveAdminSession(peer, {
        sub: first.admin.id,
        sid: first.familyId,
      }),
    ).toBeNull();
    await read(second.accessToken).expect(200);
    await renew(second.refreshToken).expect(200);
  });

  it("serializes revocation against rotation, reset and re-enabling", async () => {
    const actor = await owner();
    const first = await owner();
    const { id, email } = first.admin;
    const second = await auth.login({ email, password });
    const admin = app.get(AdminService);
    const [rotated] = await Promise.all([
      renew(first.refreshToken),
      admin.revokeMasterSessions(id, actor.admin),
    ]);
    expect([200, 401]).toContain(rotated.status);
    if (rotated.status === 200)
      await read(rotated.body.accessToken).expect(401);
    for (const session of [first, second]) {
      await read(session.accessToken).expect(401);
      await retention(session.accessToken).expect(401);
      expect(
        await liveAdminSession(peer, { sub: id, sid: session.familyId }),
      ).toBeNull();
    }
    const blocked = await auth.login({ email, password });
    await admin.updateMaster(id, { disabled: true }, actor.admin);
    await admin.updateMaster(id, { disabled: false }, actor.admin);
    await read(blocked.accessToken).expect(401);
    await renew(blocked.refreshToken).expect(401);
    const active = await Promise.all([
      auth.login({ email, password }),
      auth.login({ email, password }),
    ]);
    const reset = await admin.resetMasterPassword(id, actor.admin);
    for (const session of active) {
      await read(session.accessToken).expect(401);
      await retention(session.accessToken).expect(401);
      expect(
        await liveAdminSession(peer, { sub: id, sid: session.familyId }),
      ).toBeNull();
    }
    const fresh = await auth.login({
      email,
      password: reset.temporaryPassword,
    });
    await read(fresh.accessToken).expect(200);
    await retention(fresh.accessToken).expect(200);
  });

  it("rejects unbound, cross-account and expired families", async () => {
    const a = await owner();
    const b = await owner();
    for (const sid of [undefined, b.familyId]) {
      const token = await app
        .get(JwtService)
        .signAsync(
          { sub: a.admin.id, typ: ADMIN_TOKEN_TYPE, sid },
          { audience: ADMIN_JWT_AUDIENCE },
        );
      await read(token).expect(401);
    }
    await peer.adminRefreshToken.updateMany({
      where: { familyId: a.familyId },
      data: { expiresAt: new Date(0) },
    });
    await read(a.accessToken).expect(401);
    await read(b.accessToken).expect(200);
  });

  it("attributes route variants to the same master and separates impersonation", async () => {
    const session = await owner();
    const admin = bearer(session.accessToken);
    const urls = [
      "/api/v1/admin/security",
      "/api/v1/AdMiN/SeCuRiTy/",
      "/API/V1/ADMIN/SECURITY",
    ];
    const responses = [];
    for (const url of urls)
      responses.push(await http().get(url).set(admin).expect(200));
    responses.push(await http().head(urls[0]).set(admin).expect(200));
    const denied = await http().get(urls[1]).expect(401);
    const user = await db.user.create({
      data: {
        email: "viewed@example.test",
        displayName: "Viewed",
        emailVerifiedAt: new Date(),
      },
    });
    const view = await http()
      .post("/api/v1/admin/users/" + user.id + "/impersonate")
      .set(admin)
      .expect(201);
    const me = await http()
      .get("/api/v1/auth/me")
      .set(bearer(view.body.accessToken))
      .expect(200);
    const refused = await http()
      .post("/api/v1/boards")
      .set(bearer(view.body.accessToken))
      .send({ title: "Denied" })
      .expect(403);
    const history = app.get(JournalHistoryService);
    await history.flush();
    const entry = (res: { headers: Record<string, string> }) =>
      db.journalAttempt.findFirstOrThrow({
        where: { requestId: res.headers["x-request-id"] },
        include: { links: true },
      });
    const actor = {
      kind: "admin",
      ref: entityRef("admin", session.admin.id),
      role: "actor",
    };
    for (const response of responses) {
      const row = await entry(response);
      expect(row).toMatchObject({ actor: "admin", route: "admin/security" });
      expect(row.links).toContainEqual(expect.objectContaining(actor));
      expect(row.links).toContainEqual(
        expect.objectContaining({
          kind: "settings",
          ref: entityRef("settings", "security"),
          role: "target",
        }),
      );
      expect(row.links.some((link) => link.kind === "user")).toBe(false);
    }
    for (const [kind, value] of [
      ["admin", session.admin.id],
      ["settings", "security"],
    ]) {
      const timeline = await http()
        .get(logs + "/history")
        .query({ kind, value })
        .set(admin)
        .expect(200);
      for (const response of responses) {
        expect(timeline.body.records).toContainEqual(
          expect.objectContaining({
            requestId: response.headers["x-request-id"],
            context: expect.objectContaining({ actor: "admin" }),
          }),
        );
      }
    }
    const anonymous = await entry(denied);
    expect(anonymous.actor).toBe("anonymous");
    expect(
      anonymous.links.some((link) =>
        ["admin", "user", "settings"].includes(link.kind),
      ),
    ).toBe(false);
    for (const result of [me, refused]) {
      const viewed = await entry(result);
      expect(viewed.actor).toBe("admin");
      expect(viewed.links).toContainEqual(expect.objectContaining(actor));
      expect(viewed.links).toContainEqual(
        expect.objectContaining({
          kind: "user",
          ref: entityRef("user", user.id),
          role: "scope",
        }),
      );
      expect(viewed.links).not.toContainEqual(
        expect.objectContaining({ kind: "user", role: "actor" }),
      );
    }
  });
});

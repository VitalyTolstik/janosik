import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  AuthUserDto,
  CreateUserTokenResponse,
  UserTokenDto,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { refreshCookieValue } from "./support/cookies";

const PROFILE_EMAIL = "users-profile@example.com";
const OTHER_EMAIL = "users-other@example.com";
const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "fresh correct horse battery";

/**
 * Account self-service (TASK-36.1): profile PATCH, password change with
 * session revocation and personal API tokens (plaintext once, PAT auth,
 * expiry/revocation, ownership).
 */
describe("Users API (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let profileToken: string;
  let profileCookie: string;
  let profileId: string;
  let otherToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    await wipe(prisma);

    const profile = await register(PROFILE_EMAIL, "Vera");
    profileToken = profile.accessToken;
    profileCookie = profile.cookie;
    profileId = profile.id;

    const other = await register(OTHER_EMAIL, "Olga");
    otherToken = other.accessToken;
  });

  afterAll(async () => {
    await wipe(prisma);
    await app.close();
  });

  const server = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const cookie = (value: string) => ({ Cookie: `refresh_token=${value}` });

  async function register(
    email: string,
    displayName: string,
  ): Promise<{ accessToken: string; cookie: string; id: string }> {
    const res = await server()
      .post("/api/v1/auth/register")
      .send({ email, password: PASSWORD, displayName })
      .expect(201);
    return {
      accessToken: res.body.accessToken as string,
      cookie: refreshCookieValue(res),
      id: res.body.user.id as string,
    };
  }

  async function login(
    email: string,
    password: string,
  ): Promise<{ accessToken: string; cookie: string }> {
    const res = await server()
      .post("/api/v1/auth/login")
      .send({ email, password })
      .expect(200);
    return {
      accessToken: res.body.accessToken as string,
      cookie: refreshCookieValue(res),
    };
  }

  describe("PATCH /users/me", () => {
    it("updates display name and avatar color, and the fresh projection", async () => {
      const res = await server()
        .patch("/api/v1/users/me")
        .set(auth(profileToken))
        .send({ displayName: "Vera Prime", avatarColor: "teal" })
        .expect(200);

      const user = res.body as AuthUserDto;
      expect(user).toEqual({
        id: profileId,
        email: PROFILE_EMAIL,
        displayName: "Vera Prime",
        avatarColor: "teal",
        avatarPath: null,
        createdAt: expect.any(Number),
        // The e2e harness auto-verifies registrations by default.
        emailVerifiedAt: expect.any(Number),
        hasPassword: true,
      });

      const me = await server()
        .get("/api/v1/auth/me")
        .set(auth(profileToken))
        .expect(200);
      expect(me.body).toEqual({
        ...user,
        authMethod: "password",
        deletionMethod: "password",
        impersonatedBy: null,
        token: null,
        session: null,
        server: { version: expect.any(String), apiVersion: "1" },
      });
    });

    it("clears a field with null", async () => {
      const res = await server()
        .patch("/api/v1/users/me")
        .set(auth(profileToken))
        .send({ displayName: null, avatarColor: null })
        .expect(200);
      expect(res.body.displayName).toBeNull();
      expect(res.body.avatarColor).toBeNull();
    });

    it("accepts an empty patch as a no-op", async () => {
      const res = await server()
        .patch("/api/v1/users/me")
        .set(auth(profileToken))
        .send({})
        .expect(200);
      expect(res.body).toEqual({
        id: profileId,
        email: PROFILE_EMAIL,
        displayName: null,
        avatarColor: null,
        avatarPath: null,
        createdAt: expect.any(Number),
        // The e2e harness auto-verifies registrations by default.
        emailVerifiedAt: expect.any(Number),
        hasPassword: true,
      });
    });

    it("rejects an unknown avatar color and an over-long name with 400", async () => {
      await server()
        .patch("/api/v1/users/me")
        .set(auth(profileToken))
        .send({ avatarColor: "rainbow" })
        .expect(400);
      await server()
        .patch("/api/v1/users/me")
        .set(auth(profileToken))
        .send({ displayName: "x".repeat(51) })
        .expect(400);
    });

    it("stores the canonical announcement/UI locale and rejects unknown ones", async () => {
      const res = await server()
        .patch("/api/v1/users/me")
        .set(auth(profileToken))
        .send({ locale: "ru" })
        .expect(200);
      expect(res.body.locale).toBe("ru");

      const me = await server()
        .get("/api/v1/auth/me")
        .set(auth(profileToken))
        .expect(200);
      expect(me.body.locale).toBe("ru");

      await server()
        .patch("/api/v1/users/me")
        .set(auth(profileToken))
        .send({ locale: "de" })
        .expect(400);

      const cleared = await server()
        .patch("/api/v1/users/me")
        .set(auth(profileToken))
        .send({ locale: null })
        .expect(200);
      expect(cleared.body.locale).toBeUndefined();
    });

    it("requires authentication", async () => {
      await server()
        .patch("/api/v1/users/me")
        .send({ displayName: "No" })
        .expect(401);
    });
  });

  describe("POST /users/me/password", () => {
    it("rejects a wrong current password with 401", async () => {
      const res = await server()
        .post("/api/v1/auth/password")
        .set(auth(profileToken))
        .set(cookie(profileCookie))
        .send({
          currentPassword: "definitely wrong",
          newPassword: NEW_PASSWORD,
        })
        .expect(401);
      expect(res.body.message).toBe("Current password is incorrect");
    });

    it("rotates the password, keeps the caller's session and kills others", async () => {
      // A second tab's session, and a PAT that must die with the rotation.
      const secondSession = await login(PROFILE_EMAIL, PASSWORD);
      const created = await server()
        .post("/api/v1/users/me/tokens")
        .set(auth(profileToken))
        .send({ name: "dies with rotation" })
        .expect(201);
      const pat = created.body.token as string;

      const res = await server()
        .post("/api/v1/auth/password")
        .set(auth(profileToken))
        .set(cookie(profileCookie))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
        .expect(200);
      expect(res.body).toEqual({ status: "ok" });

      // The caller's own cookie still rotates; the old access token is
      // stale because the password change bumped the security stamp.
      const rotated = await server()
        .post("/api/v1/auth/refresh")
        .set(cookie(profileCookie))
        .expect(200);
      profileToken = rotated.body.accessToken as string;
      profileCookie = refreshCookieValue(rotated);
      // …while the other session's token is dead. Presenting a revoked
      // refresh token is the anti-reuse theft signal and revokes everything,
      // so this check must come after the caller's.
      await server()
        .post("/api/v1/auth/refresh")
        .set(cookie(secondSession.cookie))
        .expect(401);

      // The old password no longer logs in, the new one does.
      await server()
        .post("/api/v1/auth/login")
        .send({ email: PROFILE_EMAIL, password: PASSWORD })
        .expect(401);
      await server()
        .post("/api/v1/auth/login")
        .send({ email: PROFILE_EMAIL, password: NEW_PASSWORD })
        .expect(200);

      // B-2: a password rotation revokes every personal API token too.
      await server().get("/api/v1/auth/me").set(auth(pat)).expect(401);
    });
  });

  describe("personal API tokens", () => {
    let pat: string;
    let tokenId: string;

    it("returns the plaintext exactly once at creation", async () => {
      const res = await server()
        .post("/api/v1/users/me/tokens")
        .set(auth(profileToken))
        .send({ name: "CI", expiresAt: null })
        .expect(201);

      const body = res.body as CreateUserTokenResponse;
      expect(body.token.startsWith("jnk_")).toBe(true);
      expect(body.apiToken).toEqual({
        id: expect.any(String),
        name: "CI",
        createdAt: expect.any(Number),
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
        boardId: null,
        readOnly: false,
        rateLimitPerMinute: null,
        // TASK-166 identity surface.
        scopePreset: "worker",
        trustedCi: false,
        individualPausedAt: null,
        individualPausedBy: null,
        individualPausedReason: null,
        stopAllPausedAt: null,
        stopAllPausedBy: null,
        paused: false,
        effectiveTokenScope: "worker",
      });
      pat = body.token;
      tokenId = body.apiToken.id;
    });

    it("lists the token without the plaintext", async () => {
      // Give the revoked fixture a distinct, older timestamp even when
      // the test host clock is corrected between the two creations.
      const older = await prisma.apiToken.updateMany({
        where: {
          userId: profileId,
          name: "dies with rotation",
          revokedAt: { not: null },
        },
        data: { createdAt: new Date("2000-01-01T00:00:00Z") },
      });
      expect(older.count).toBe(1);
      const res = await server()
        .get("/api/v1/users/me/tokens")
        .set(auth(profileToken))
        .expect(200);
      const tokens = res.body as UserTokenDto[];
      expect(tokens).toHaveLength(2); // "CI" + the revoked "dies with rotation"
      expect(tokens[0].id).toBe(tokenId);
      expect(JSON.stringify(res.body)).not.toContain("jnk_");
      for (const token of tokens) {
        expect(token).not.toHaveProperty("tokenHash");
        expect(token).not.toHaveProperty("token");
      }
    });

    it("authenticates /auth/me and a board route as its owner", async () => {
      const me = await server()
        .get("/api/v1/auth/me")
        .set(auth(pat))
        .expect(200);
      expect(me.body.id).toBe(profileId);

      await server().get("/api/v1/boards").set(auth(pat)).expect(200);

      // A PAT opens board-scoped routes (MembershipGuard), not just plain
      // JWT-verified ones: create a board and read its aggregate with it.
      const board = await server()
        .post("/api/v1/boards")
        .set(auth(profileToken))
        .send({ title: "PAT board" })
        .expect(201);
      await server()
        .get(`/api/v1/boards/${board.body.id as string}`)
        .set(auth(pat))
        .expect(200);

      const tokens = await server()
        .get("/api/v1/users/me/tokens")
        .set(auth(profileToken))
        .expect(200);
      const used = (tokens.body as UserTokenDto[]).find(
        (token) => token.id === tokenId,
      );
      expect(used?.lastUsedAt).toEqual(expect.any(Number));
    });

    it("refuses a PAT on admin routes", async () => {
      await server().get("/api/v1/admin/metrics").set(auth(pat)).expect(401);
    });

    it("answers 401 once revoked", async () => {
      await server()
        .delete(`/api/v1/users/me/tokens/${tokenId}`)
        .set(auth(profileToken))
        .expect(200);
      await server().get("/api/v1/auth/me").set(auth(pat)).expect(401);

      const tokens = await server()
        .get("/api/v1/users/me/tokens")
        .set(auth(profileToken))
        .expect(200);
      const revoked = (tokens.body as UserTokenDto[]).find(
        (token) => token.id === tokenId,
      );
      expect(revoked?.revokedAt).toEqual(expect.any(Number));
    });

    it("answers 401 once expired", async () => {
      const res = await server()
        .post("/api/v1/users/me/tokens")
        .set(auth(profileToken))
        .send({
          name: "Short lived",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
        .expect(201);
      // Expiry is validated at creation; simulate the clock passing it.
      await prisma.apiToken.update({
        where: { id: res.body.apiToken.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await server()
        .get("/api/v1/auth/me")
        .set(auth(res.body.token as string))
        .expect(401);
    });

    it("rejects a past expiry with 400", async () => {
      await server()
        .post("/api/v1/users/me/tokens")
        .set(auth(profileToken))
        .send({
          name: "Too late",
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        })
        .expect(400);
    });

    it("404s revoking someone else's token id", async () => {
      await server()
        .delete(`/api/v1/users/me/tokens/${tokenId}`)
        .set(auth(otherToken))
        .expect(404);
    });

    it("requires authentication on the whole token surface", async () => {
      await server().get("/api/v1/users/me/tokens").expect(401);
      await server()
        .post("/api/v1/users/me/tokens")
        .send({ name: "No auth" })
        .expect(401);
      await server().delete(`/api/v1/users/me/tokens/${tokenId}`).expect(401);
    });
  });

  async function wipe(db: PrismaService): Promise<void> {
    await db.attachment.deleteMany();
    await db.cardLink.deleteMany();
    await db.cardLabel.deleteMany();
    await db.checklistItem.deleteMany();
    await db.checklist.deleteMany();
    await db.commentRevision.deleteMany();
    await db.comment.deleteMany();
    await db.activity.deleteMany();
    await db.command.deleteMany();
    await db.card.deleteMany();
    await db.column.deleteMany();
    await db.label.deleteMany();
    await db.boardMember.deleteMany();
    await db.apiToken.deleteMany();
    await db.boardShare.deleteMany();
    await db.board.deleteMany();
    await db.refreshToken.deleteMany();
    await db.user.deleteMany();
  }
});

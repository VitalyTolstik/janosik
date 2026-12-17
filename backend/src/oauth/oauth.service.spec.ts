import {
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Prisma, type User } from "@prisma/client";
import type { PrismaService } from "@/common/prisma/prisma.service";
import type { AuthService } from "@/auth/auth.service";
import { WritePolicyUnavailable } from "@/common/write-policy";
import { OAuthService } from "./oauth.service";
import type { OAuthSettingsService } from "./oauth-settings.service";

/**
 * Unit coverage of the OAuth login logic (TASK-54): authorize URL and state
 * minting, the code exchange + profile fetch against stubbed `fetch`, and
 * the email-based provisioning. The redirect plumbing itself is e2e-covered.
 */

const prismaMock = {
  user: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    update: jest.fn(),
  },
  refreshToken: { updateMany: jest.fn() },
  apiToken: { findMany: jest.fn(), updateMany: jest.fn() },
  agentSession: { updateMany: jest.fn() },
  approvalRequest: { updateMany: jest.fn() },
  card: { findMany: jest.fn(), updateMany: jest.fn() },
  boardMember: { findMany: jest.fn() },
  $executeRaw: jest.fn(),
  $queryRaw: jest.fn(),
  oAuthIdentity: { findUnique: jest.fn(), upsert: jest.fn() },
  emailVerificationCode: { deleteMany: jest.fn() },
  emailChangeCode: { deleteMany: jest.fn() },
  $transaction: jest.fn(),
} as unknown as PrismaService & {
  user: Record<
    "create" | "findFirst" | "findUnique" | "findUniqueOrThrow" | "update",
    jest.Mock
  >;
  refreshToken: Record<"updateMany", jest.Mock>;
  apiToken: Record<"findMany" | "updateMany", jest.Mock>;
  agentSession: Record<"updateMany", jest.Mock>;
  card: Record<"findMany" | "updateMany", jest.Mock>;
  boardMember: Record<"findMany", jest.Mock>;
  $executeRaw: jest.Mock;
  $queryRaw: jest.Mock;
  oAuthIdentity: Record<"findUnique" | "upsert", jest.Mock>;
  emailVerificationCode: Record<"deleteMany", jest.Mock>;
  emailChangeCode: Record<"deleteMany", jest.Mock>;
  $transaction: jest.Mock;
};

const authMock = {
  emailFirstRegistration: false,
  startSession: jest.fn(),
  assertRegistrationOpen: jest.fn(),
  assertRegistrationAdmission: jest.fn(),
  verifyOAuthLinkProof: jest.fn(),
} as unknown as AuthService & {
  emailFirstRegistration: boolean;
  assertRegistrationOpen: jest.Mock;
  assertRegistrationAdmission: jest.Mock;
  startSession: jest.Mock;
  verifyOAuthLinkProof: jest.Mock;
};

const settingsMock = {
  credentials: jest.fn(),
  listEnabled: jest.fn(),
} as unknown as OAuthSettingsService & {
  credentials: jest.Mock;
  listEnabled: jest.Mock;
};

const hotPathCacheMock = { invalidatePat: jest.fn() };

const makeUser = (overrides: Partial<User> = {}): User => ({
  id: "user-1",
  email: "user@example.com",
  passwordHash: null,
  displayName: null,
  avatarColor: null,
  avatarPath: null,
  disabledAt: null,
  emailVerifiedAt: null,
  notifyDigest: true,
  notifyAttention: true,
  notifyMentions: true,
  locale: null,
  createdAt: new Date("2026-10-01T00:00:00Z"),
  ...overrides,
});

const jsonResponse = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;

const CREDENTIALS = { clientId: "client-id", clientSecret: "client-secret" };

describe("OAuthService", () => {
  let service: OAuthService;
  const fetchMock = jest.fn();
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    jest.resetAllMocks();
    authMock.emailFirstRegistration = false;
    service = new OAuthService(
      prismaMock,
      authMock,
      settingsMock,
      {
        record: jest.fn(),
      } as never,
      hotPathCacheMock as never,
    );
    settingsMock.credentials.mockResolvedValue(CREDENTIALS);
    prismaMock.apiToken.findMany.mockResolvedValue([]);
    prismaMock.apiToken.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.card.findMany.mockResolvedValue([]);
    prismaMock.card.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.boardMember.findMany.mockResolvedValue([]);
    prismaMock.agentSession.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.$executeRaw.mockResolvedValue(1);
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.user.findUniqueOrThrow.mockResolvedValue(makeUser());
    prismaMock.oAuthIdentity.findUnique.mockResolvedValue(null);
    prismaMock.oAuthIdentity.upsert.mockResolvedValue({});
    // Interactive transactions run the callback against the same mock.
    prismaMock.$transaction.mockImplementation(
      async (fn: (tx: unknown) => Promise<unknown>) => fn(prismaMock),
    );
    authMock.startSession.mockResolvedValue({
      accessToken: "access-token",
      refreshToken: "refresh-token",
      user: {},
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  describe("startAuthorize", () => {
    it("builds the Google authorize URL with state, scope and callback", async () => {
      const { redirectUrl, state } = await service.startAuthorize("google");
      const url = new URL(redirectUrl);

      expect(url.origin + url.pathname).toBe(
        "https://accounts.google.com/o/oauth2/v2/auth",
      );
      expect(url.searchParams.get("client_id")).toBe("client-id");
      expect(url.searchParams.get("scope")).toBe("openid email profile");
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.get("redirect_uri")).toBe(
        "http://localhost:5173/api/v1/auth/oauth/google/callback",
      );
      expect(url.searchParams.get("state")).toBe(state);
      expect(state.split("|")[1]).toHaveLength(43); // 32 bytes base64url
    });

    it("omits scope for Yandex and uses its endpoints", async () => {
      const { redirectUrl, state } = await service.startAuthorize("yandex");
      const url = new URL(redirectUrl);

      expect(url.origin + url.pathname).toBe(
        "https://oauth.yandex.ru/authorize",
      );
      expect(url.searchParams.get("scope")).toBeNull();
      expect(state.startsWith("yandex|")).toBe(true);
    });

    it("404s an unknown provider and a provider without credentials", async () => {
      await expect(service.startAuthorize("github")).rejects.toThrow(
        NotFoundException,
      );
      settingsMock.credentials.mockResolvedValue(null);
      await expect(service.startAuthorize("google")).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe("handleCallback", () => {
    const start = async () => service.startAuthorize("google");
    const callback = (
      state: string | undefined,
      cookie: string | undefined,
      code = "auth-code",
    ) => service.handleCallback("google", code, state, cookie);

    const stubGoogleRoundtrip = (profile: Record<string, unknown>) => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { access_token: "at" }))
        .mockResolvedValueOnce(jsonResponse(200, profile));
    };

    it("never turns an unrelated unique violation into a login", async () => {
      const { state } = await start();
      stubGoogleRoundtrip({ email: "user@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(null);
      prismaMock.user.findUniqueOrThrow.mockResolvedValue(
        makeUser({ emailVerifiedAt: new Date() }),
      );
      const failure = new Prisma.PrismaClientKnownRequestError("Duplicate", {
        code: "P2002",
        clientVersion: "test",
        meta: { modelName: "User", target: ["id"] },
      });
      prismaMock.user.create.mockRejectedValue(failure);

      await expect(callback(state, state)).rejects.toBe(failure);
      expect(prismaMock.user.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(authMock.startSession).not.toHaveBeenCalled();
    });

    it("exchanges the code, reads the verified profile and provisions a new account", async () => {
      const { state } = await start();
      stubGoogleRoundtrip({
        email: "New.User@example.com",
        email_verified: true,
        name: "  Vera  ",
      });
      prismaMock.user.findFirst.mockResolvedValue(null);
      prismaMock.user.create.mockImplementation(async ({ data }) =>
        makeUser({ ...data, id: "user-2" }),
      );

      await service.handleCallback("google", "auth-code", state, state);

      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "https://oauth2.googleapis.com/token",
        expect.objectContaining({ method: "POST" }),
      );
      const tokenBody = String(
        fetchMock.mock.calls[0][1].body as URLSearchParams,
      );
      expect(tokenBody).toContain("grant_type=authorization_code");
      expect(tokenBody).toContain("client_id=client-id");
      expect(tokenBody).toContain("redirect_uri=");
      const [, userinfoInit] = fetchMock.mock.calls[1];
      expect(userinfoInit.headers.Authorization).toBe("Bearer at");
      expect(prismaMock.user.findFirst).toHaveBeenCalledWith({
        where: {
          email: { equals: "new.user@example.com", mode: "insensitive" },
        },
      });
      expect(prismaMock.user.create).toHaveBeenCalledWith({
        data: {
          // Stored normalized, like register/login.
          email: "new.user@example.com",
          passwordHash: null,
          displayName: "Vera",
          emailVerifiedAt: expect.any(Date),
          oauthIdentities: { create: { provider: "google" } },
        },
      });
      expect(authMock.startSession).toHaveBeenCalledTimes(1);
    });

    it("claims an unverified account: wipes the squatter's credentials, then verifies (B-1)", async () => {
      const { state } = await start();
      stubGoogleRoundtrip({ email: "user@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(
        makeUser({ emailVerifiedAt: null, passwordHash: "$argon2id$squatter" }),
      );
      prismaMock.user.update.mockResolvedValue(
        makeUser({ emailVerifiedAt: new Date() }),
      );
      prismaMock.apiToken.findMany.mockResolvedValue([{ id: "token-1" }]);
      prismaMock.apiToken.updateMany.mockResolvedValue({ count: 1 });

      await service.handleCallback("google", "auth-code", state, state);

      expect(prismaMock.user.create).not.toHaveBeenCalled();
      expect(prismaMock.user.update).toHaveBeenCalledWith({
        where: { id: "user-1" },
        data: { passwordHash: null, emailVerifiedAt: expect.any(Date) },
      });
      expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: "user-1", revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(prismaMock.apiToken.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["token-1"] }, revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      // TASK-200.5: cached PAT resolutions die with the claimed credentials.
      expect(hotPathCacheMock.invalidatePat).toHaveBeenCalled();
      expect(prismaMock.emailChangeCode.deleteMany).toHaveBeenCalledWith({
        where: { userId: "user-1" },
      });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(authMock.startSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: "user-1" }),
        "oauth",
      );
    });

    it("does not link an unproven password account by email", async () => {
      const { state } = await start();
      stubGoogleRoundtrip({ email: "user@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(
        makeUser({ emailVerifiedAt: new Date(), passwordHash: "$argon2id$x" }),
      );

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toThrow(ForbiddenException);

      expect(prismaMock.user.update).not.toHaveBeenCalled();
      expect(prismaMock.apiToken.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(authMock.startSession).not.toHaveBeenCalled();
    });

    it("keeps a hosted account pending when registration is closed", async () => {
      authMock.emailFirstRegistration = true;
      authMock.assertRegistrationOpen.mockRejectedValue(
        new ForbiddenException(),
      );
      const { state } = await start();
      stubGoogleRoundtrip({ email: "user@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(makeUser());

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toThrow(ForbiddenException);
      expect(prismaMock.user.update).not.toHaveBeenCalled();
      expect(prismaMock.oAuthIdentity.upsert).not.toHaveBeenCalled();
      expect(authMock.startSession).not.toHaveBeenCalled();
    });

    it("rechecks the hosted flag inside new OAuth provisioning", async () => {
      authMock.emailFirstRegistration = true;
      authMock.assertRegistrationOpen
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new ForbiddenException());
      const { state } = await start();
      stubGoogleRoundtrip({ email: "new@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(null);
      prismaMock.user.create.mockResolvedValue(
        makeUser({ email: "new@example.com" }),
      );

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(authMock.assertRegistrationOpen.mock.calls).toEqual([
        [],
        [prismaMock],
      ]);
      expect(prismaMock.user.create).toHaveBeenCalledTimes(1);
      expect(authMock.startSession).not.toHaveBeenCalled();
    });

    it("requires the locked account email to match the verified provider email", async () => {
      const user = makeUser();
      const { state } = await start();
      stubGoogleRoundtrip({ email: user.email, email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(user);
      prismaMock.user.findUniqueOrThrow.mockResolvedValue(
        makeUser({ email: "updated@example.com" }),
      );

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(prismaMock.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.apiToken.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.user.update).not.toHaveBeenCalled();
      expect(prismaMock.oAuthIdentity.upsert).not.toHaveBeenCalled();
      expect(authMock.startSession).not.toHaveBeenCalled();
    });

    it("rechecks hosted admission in the transaction before claiming a pending account", async () => {
      authMock.emailFirstRegistration = true;
      authMock.assertRegistrationAdmission.mockRejectedValue(
        new WritePolicyUnavailable(),
      );
      const user = makeUser();
      const { state } = await start();
      stubGoogleRoundtrip({ email: user.email, email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(user);

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toBeInstanceOf(WritePolicyUnavailable);
      expect(authMock.assertRegistrationAdmission).toHaveBeenCalledWith(
        user.id,
        prismaMock,
      );
      expect(prismaMock.user.update).not.toHaveBeenCalled();
      expect(prismaMock.oAuthIdentity.upsert).not.toHaveBeenCalled();
      expect(authMock.startSession).not.toHaveBeenCalled();
    });

    it("allows an established provider link while hosted registration is unavailable", async () => {
      authMock.emailFirstRegistration = true;
      authMock.assertRegistrationAdmission.mockRejectedValue(
        new WritePolicyUnavailable(),
      );
      const { state } = await start();
      stubGoogleRoundtrip({ email: "user@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(
        makeUser({ emailVerifiedAt: new Date(), passwordHash: "$argon2id$x" }),
      );
      prismaMock.oAuthIdentity.findUnique.mockResolvedValue({ id: "link" });
      await service.handleCallback("google", "auth-code", state, state);
      expect(authMock.assertRegistrationAdmission).not.toHaveBeenCalled();
      expect(authMock.startSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: "user-1" }),
        "oauth",
      );
    });

    it("checks hosted readiness before provisioning a new OAuth account", async () => {
      authMock.emailFirstRegistration = true;
      authMock.assertRegistrationAdmission.mockRejectedValue(
        new WritePolicyUnavailable(),
      );
      const { state } = await start();
      stubGoogleRoundtrip({ email: "new@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(null);

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toBeInstanceOf(WritePolicyUnavailable);
      expect(authMock.assertRegistrationAdmission).toHaveBeenCalledWith(null);
      expect(prismaMock.user.create).not.toHaveBeenCalled();
      expect(authMock.startSession).not.toHaveBeenCalled();
    });

    it("does not create an OAuth account when registration is closed", async () => {
      const { state } = await start();
      stubGoogleRoundtrip({ email: "new@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(null);
      (authMock.assertRegistrationOpen as jest.Mock).mockRejectedValue(
        new ForbiddenException("closed"),
      );
      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toThrow(ForbiddenException);
      expect(prismaMock.user.create).not.toHaveBeenCalled();
    });

    it("links an existing password account only after explicit proof and matching provider email", async () => {
      const { state } = await start();
      const existing = makeUser({
        emailVerifiedAt: new Date(),
        passwordHash: "$argon2id$x",
      });
      stubGoogleRoundtrip({ email: existing.email, email_verified: true });
      authMock.verifyOAuthLinkProof.mockResolvedValue(existing);
      prismaMock.user.findUnique.mockResolvedValue(existing);
      await service.handleCallback(
        "google",
        "auth-code",
        state,
        state,
        "proof",
      );
      expect(authMock.verifyOAuthLinkProof).toHaveBeenCalledWith(
        "proof",
        state,
      );
      expect(prismaMock.oAuthIdentity.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: { userId: existing.id, provider: "google" },
        }),
      );
    });

    it("refuses explicit linking when the provider email differs", async () => {
      const { state } = await start();
      stubGoogleRoundtrip({ email: "other@example.com", email_verified: true });
      authMock.verifyOAuthLinkProof.mockResolvedValue(
        makeUser({ email: "user@example.com" }),
      );
      await expect(
        service.handleCallback("google", "auth-code", state, state, "proof"),
      ).rejects.toThrow(ForbiddenException);
      expect(prismaMock.oAuthIdentity.upsert).not.toHaveBeenCalled();
    });

    it("refuses a disabled account", async () => {
      const { state } = await start();
      stubGoogleRoundtrip({ email: "user@example.com", email_verified: true });
      prismaMock.user.findFirst.mockResolvedValue(
        makeUser({ disabledAt: new Date() }),
      );

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toThrow(ForbiddenException);
      expect(authMock.startSession).not.toHaveBeenCalled();
    });

    it("rejects a forged, replayed or provider-mismatched state", async () => {
      const { state } = await start();

      await expect(callback(undefined, state)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(callback(state, undefined)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(callback(`${state}x`, state)).rejects.toThrow(
        UnauthorizedException,
      );
      // State minted for Google replayed on the Yandex contour.
      const yandex = await service.startAuthorize("yandex");
      await expect(
        service.handleCallback("yandex", "code", state, yandex.state),
      ).rejects.toThrow(UnauthorizedException);
    });

    it("rejects an unverified Google email", async () => {
      const { state } = await start();
      stubGoogleRoundtrip({ email: "user@example.com", email_verified: false });

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toThrow(UnauthorizedException);
    });

    it("maps the Yandex profile (default_email, real_name)", async () => {
      const { state } = await service.startAuthorize("yandex");
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { access_token: "at" }))
        .mockResolvedValueOnce(
          jsonResponse(200, { default_email: "y@ya.ru", real_name: "Вера" }),
        );
      const user = makeUser({ email: "Y@ya.ru", emailVerifiedAt: null });
      prismaMock.user.findFirst.mockResolvedValue(user);
      prismaMock.user.findUniqueOrThrow.mockResolvedValue(user);
      prismaMock.user.update.mockResolvedValue({
        ...user,
        emailVerifiedAt: new Date(),
      });

      await service.handleCallback("yandex", "code", state, state);

      expect(fetchMock.mock.calls[0][0]).toBe("https://oauth.yandex.ru/token");
      expect(prismaMock.user.update).toHaveBeenCalledWith({
        where: { id: "user-1" },
        data: { passwordHash: null, emailVerifiedAt: expect.any(Date) },
      });
    });

    it("fails loudly when the provider answers with an error", async () => {
      const { state } = await start();
      fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: "bad" }));

      await expect(
        service.handleCallback("google", "auth-code", state, state),
      ).rejects.toThrow(UnauthorizedException);
    });
  });
});

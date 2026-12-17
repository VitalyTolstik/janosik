import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import request from "supertest";
import type { Decision, NewAccount, SqlPort, WritePolicy } from "@janosik/sdk";
import { AdminService } from "@/admin/admin.service";
import { DemoService } from "@/admin/demo.service";
import { AppModule } from "@/app.module";
import { AuthService } from "@/auth/auth.service";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { MailerService } from "@/mailer/mailer.service";
import { OAuthSettingsService } from "@/oauth/oauth-settings.service";
import { OAuthService } from "@/oauth/oauth.service";
import { FeatureFlagsService } from "@/ops/feature-flags.service";
import { CommandAdmissions } from "./support/command-admissions";
import { wipeAll } from "./support/wipe";

class Probe extends CommandAdmissions implements WritePolicy {
  async direct(): Promise<Decision> {
    return { kind: "allow" };
  }
  readonly calls: NewAccount[] = [];
  deny = false;
  failure?: Error;

  async provision(port: SqlPort, account: NewAccount): Promise<Decision> {
    this.calls.push(account);
    expect(Object.isFrozen(account)).toBe(true);
    expect(Object.keys(account).sort()).toEqual(["source", "userId"]);
    // The FK requires the newly inserted user to be visible on this port.
    await port.query`INSERT INTO "AccountProvisioningProbe" ("userId", "source")
      VALUES (${account.userId}, ${account.source})`;
    if (this.failure) throw this.failure;
    return this.deny
      ? { kind: "deny", code: "account_declined" }
      : { kind: "allow" };
  }

  async createBoards(): Promise<Decision> {
    return { kind: "allow" };
  }

  async check(): Promise<Decision> {
    return { kind: "allow" };
  }
}

class Extension {}

const credentials = {
  email: "member@example.com",
  password: "correct horse battery",
};
let app: INestApplication;
let prisma: PrismaService;
let probe: Probe;
let auth: AuthService;
let mailer: MailerService;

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
  prisma = app.get(PrismaService);
  probe = app.get(Probe);
  auth = app.get(AuthService);
  mailer = app.get(MailerService);
  await prisma.$executeRaw`CREATE TABLE IF NOT EXISTS "AccountProvisioningProbe" (
    "userId" text PRIMARY KEY REFERENCES "User" ("id"), "source" text NOT NULL
  )`;
});

afterAll(async () => {
  await prisma.$executeRaw`DROP TABLE "AccountProvisioningProbe"`;
  await app.close();
});

beforeEach(async () => {
  await wipeAll(prisma);
  probe.calls.length = 0;
  probe.deny = false;
  probe.failure = undefined;
  mailer.outbox.length = 0;
  jest.replaceProperty(process, "env", {
    ...process.env,
    E2E_AUTO_VERIFY: "0",
  });
  jest.spyOn(mailer, "enabled", "get").mockReturnValue(true);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const accounts = () =>
  prisma.$queryRaw<NewAccount[]>`SELECT * FROM "AccountProvisioningProbe"`;

async function expectRollback() {
  expect(await accounts()).toEqual([]);
  expect(await prisma.user.count()).toBe(0);
  expect(await prisma.oAuthIdentity.count()).toBe(0);
  expect(await prisma.refreshToken.count()).toBe(0);
  expect(await prisma.emailVerificationCode.count()).toBe(0);
  expect(mailer.outbox).toHaveLength(0);
}

function googleLogin() {
  jest.spyOn(app.get(OAuthSettingsService), "credentials").mockResolvedValue({
    clientId: "test-id",
    clientSecret: "test-secret",
  });
  jest
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url) =>
      Response.json(
        String(url).includes("/token")
          ? { access_token: "test-token" }
          : { email: credentials.email, email_verified: true },
      ),
    );
  const oauth = app.get(OAuthService);
  return async () => {
    const { state } = await oauth.startAuthorize("google");
    return oauth.handleCallback("google", "test-code", state, state);
  };
}

it("rolls back a denied password signup before mail and cookies, then provisions once", async () => {
  const register = () =>
    request(app.getHttpServer())
      .post("/api/v1/auth/register")
      .send(credentials);
  probe.deny = true;
  const refused = await register().expect(409);
  expect(refused.body).toMatchObject({ code: "account_declined" });
  expect(refused.headers["set-cookie"]).toBeUndefined();
  await expectRollback();

  probe.deny = false;
  const { body } = await register().expect(201);
  await register().expect(409);
  await auth.login(credentials);
  expect(mailer.outbox).toHaveLength(1);
  expect(probe.calls).toHaveLength(2);
  expect(await accounts()).toEqual([
    { userId: body.user.id, source: "password" },
  ]);
});

it("keeps bootstrap available after denial and verifies one concurrent first user", async () => {
  process.env.ALLOW_BOOTSTRAP_USER = "true";
  jest.spyOn(mailer, "enabled", "get").mockReturnValue(false);
  probe.deny = true;
  await expect(auth.register(credentials)).rejects.toMatchObject({
    status: 409,
  });
  await expectRollback();

  probe.deny = false;
  const results = await Promise.allSettled([
    auth.register(credentials),
    auth.register({ ...credentials, email: "other@example.com" }),
  ]);
  expect(results).toContainEqual(
    expect.objectContaining({
      status: "rejected",
      reason: expect.objectContaining({ status: 503 }),
    }),
  );
  const owner = await prisma.user.findFirstOrThrow();
  expect(owner.emailVerifiedAt).not.toBeNull();
  expect(await prisma.user.count()).toBe(1);
  expect(await prisma.refreshToken.count()).toBe(1);
  expect(probe.calls).toHaveLength(2);
  expect(await accounts()).toEqual([{ userId: owner.id, source: "bootstrap" }]);
});

it("does not mistake even a policy P2002 for an OAuth signup race", async () => {
  const login = googleLogin();
  probe.failure = new Prisma.PrismaClientKnownRequestError("Policy failure", {
    code: "P2002",
    clientVersion: "test",
    meta: { modelName: "User", target: ["email"] },
  });
  await expect(login()).rejects.toMatchObject({
    status: 503,
    response: {
      code: "service_unavailable",
      message: expect.not.stringContaining("Policy failure"),
    },
  });
  await expectRollback();

  probe.failure = undefined;
  const { user } = await login();
  await app
    .get(FeatureFlagsService)
    .update("registration_open", { enabled: false }, "test");
  expect((await login()).user.id).toBe(user.id);
  expect(await prisma.oAuthIdentity.count()).toBe(1);
  expect(probe.calls).toHaveLength(2);
  expect(await accounts()).toEqual([{ userId: user.id, source: "oauth" }]);
});

it("resolves concurrent first OAuth logins to one initialized account", async () => {
  const login = googleLogin();
  // Both attempts must pass the initial lookup before either inserts a user.
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  jest
    .spyOn(auth, "assertRegistrationOpen")
    .mockImplementationOnce(() => ready)
    .mockImplementationOnce(async () => release());
  const [first, second] = await Promise.all([login(), login()]);
  expect(first.user.id).toBe(second.user.id);
  expect(await prisma.oAuthIdentity.count()).toBe(1);
  expect(probe.calls).toHaveLength(1);
  expect(await accounts()).toEqual([
    { userId: first.user.id, source: "oauth" },
  ]);
});

it("provisions once when password signup and OAuth race for one address", async () => {
  process.env.E2E_AUTO_VERIFY = "1";
  const login = googleLogin();
  const [password, oauth] = await Promise.allSettled([
    auth.register(credentials),
    login(),
  ]);
  const user = await prisma.user.findFirstOrThrow();
  expect(await prisma.user.count()).toBe(1);
  expect(await prisma.refreshToken.count()).toBe(1);
  const source = user.passwordHash === null ? "oauth" : "password";
  if (source === "oauth") {
    expect(password).toMatchObject({
      status: "rejected",
      reason: { status: 409 },
    });
    expect(oauth.status).toBe("fulfilled");
  } else {
    // A verified password account requires explicit linking.
    expect(oauth).toMatchObject({
      status: "rejected",
      reason: { status: 403 },
    });
    expect(password.status).toBe("fulfilled");
  }
  expect(probe.calls).toEqual([{ userId: user.id, source }]);
  expect(await accounts()).toEqual(probe.calls);
});

it("honors closed registration before provisioning and rolls back denied admin creation", async () => {
  const login = googleLogin();
  await app
    .get(FeatureFlagsService)
    .update("registration_open", { enabled: false }, "test");
  await expect(auth.register(credentials)).rejects.toMatchObject({
    status: 403,
  });
  await expect(login()).rejects.toMatchObject({ status: 403 });
  expect(probe.calls).toEqual([]);

  const admin = await prisma.adminUser.create({
    data: { email: "admin@example.com", passwordHash: "unused" },
  });
  const create = () =>
    app
      .get(AdminService)
      .createUser(
        { email: credentials.email },
        { ...admin, createdAt: admin.createdAt.getTime(), lastLoginAt: null },
      );
  probe.deny = true;
  await expect(create()).rejects.toMatchObject({ status: 409 });
  expect(await prisma.adminAuditLog.count()).toBe(0);
  await expectRollback();

  probe.deny = false;
  const { user, temporaryPassword } = await create();
  expect(temporaryPassword).toEqual(expect.any(String));
  await auth.login({ email: user.email, password: temporaryPassword! });
  expect(await prisma.adminAuditLog.count()).toBe(1);
  expect(probe.calls).toHaveLength(2);
  expect(await accounts()).toEqual([{ userId: user.id, source: "admin" }]);
});

it("disables demo creation, manifest cleanup and queued jobs in extended mode", async () => {
  const demo = app.get(DemoService);
  const run = await prisma.demoRun.create({
    data: {
      boardId: "legacy",
      startedBy: "admin",
      manifest: {
        boardId: "legacy",
        shareToken: "private",
        userIds: [],
        columnIds: [],
        labelIds: [],
        cardIds: [],
      },
    },
  });
  await expect(demo.start({ users: 1 }, "admin")).rejects.toMatchObject({
    status: 409,
  });
  await expect(demo.stop("admin")).rejects.toMatchObject({ status: 409 });
  expect(await demo.executeRun(run.id)).toBe("job_skipped");
  expect(await demo.status()).toMatchObject({ shareToken: null });
  expect(await prisma.demoRun.findMany()).toEqual([run]);
  expect(await prisma.board.count()).toBe(0);
  expect(await prisma.user.count()).toBe(0);
});

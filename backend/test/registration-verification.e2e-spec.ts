import { setTimeout as delay } from "node:timers/promises";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "@/app.module";
import { AuthService } from "@/auth/auth.service";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { JournalHistoryService } from "@/common/journal-history.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { MailerService } from "@/mailer/mailer.service";
import { wipeAll } from "./support/wipe";

const EMAIL = "verify-me@example.com";
const SECOND_EMAIL = "auto-verified@example.com";
const PASSWORD = "correct horse battery";

/**
 * Registration email confirmation (TASK-53). SMTP is not configured in the
 * test env, so the mailer's `enabled` getter is mocked to decide which flow
 * a registration takes while `send()` keeps landing in the outbox — that is
 * where the codes are read from.
 *
 * Throttle budget (the counters are per-process and never reset): register
 * 5/min (2 calls), verify-email 10/min (8 calls), verify-email/resend
 * 3/hour (2 calls) — every budget stays clear.
 */
describe("Registration email verification (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let mailer: MailerService;
  let enabledSpy: jest.SpyInstance;
  let accessToken: string;

  const server = () => request(app.getHttpServer());

  /** The 6-digit code of the latest verification email sent to `to`. */
  const lastCodeSentTo = (to: string): string => {
    const sent = [...mailer.outbox].reverse().find((mail) => mail.to === to);
    expect(sent).toBeDefined();
    const code = sent!.text.match(/\b\d{6}\b/)?.[0];
    expect(code).toBeDefined();
    return code!;
  };

  /** Every digit bumped — guaranteed to differ from the real code. */
  const wrongCode = (code: string): string =>
    code
      .split("")
      .map((digit) => String((Number(digit) + 1) % 10))
      .join("");

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    mailer = app.get(MailerService);
    // This suite is precisely about the unverified gate.
    process.env.E2E_AUTO_VERIFY = "0";
    enabledSpy = jest.spyOn(mailer, "enabled", "get");

    await wipeAll(prisma);
  });

  afterAll(async () => {
    enabledSpy.mockRestore();
    process.env.E2E_AUTO_VERIFY = "1";
    await wipeAll(prisma);
    await app.close();
  });

  it("registers unverified when a mail transport is live and emails the code", async () => {
    enabledSpy.mockReturnValue(true);
    const res = await server()
      .post("/api/v1/auth/register")
      .send({ email: EMAIL, password: PASSWORD })
      .expect(201);

    expect(res.body.user.emailVerifiedAt).toBeNull();
    accessToken = res.body.accessToken;
    // Only the sha256 of the code is ever persisted.
    const pending = await prisma.emailVerificationCode.findFirst({
      where: { userId: res.body.user.id },
    });
    expect(pending).not.toBeNull();
    expect(pending!.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(pending!.codeHash).not.toBe(lastCodeSentTo(EMAIL));
    expect(pending!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("lets an unverified account sign in (the gate is the UI's)", async () => {
    const res = await server()
      .post("/api/v1/auth/login")
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    expect(res.body.user.emailVerifiedAt).toBeNull();
    accessToken = res.body.accessToken;
  });

  it("burns the code after five wrong guesses", async () => {
    const code = lastCodeSentTo(EMAIL);
    const wrong = wrongCode(code);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await server()
        .post("/api/v1/auth/verify-email")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ code: wrong })
        .expect(400);
    }
    // The fifth wrong guess destroyed the code — even the right one is gone.
    await server()
      .post("/api/v1/auth/verify-email")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ code })
      .expect(400);
  });

  it("resends a fresh code", async () => {
    const res = await server()
      .post("/api/v1/auth/verify-email/resend")
      .set("Authorization", `Bearer ${accessToken}`)
      .expect(200);
    expect(res.body.expiresAt).toBeGreaterThan(Date.now());
    const pending = await prisma.emailVerificationCode.findFirstOrThrow();
    expect(pending.attempts).toBe(0);
    expect(pending.consumedAt).toBeNull();
  });

  it("verifies with the right code and stamps the user", async () => {
    const res = await server()
      .post("/api/v1/auth/verify-email")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ code: lastCodeSentTo(EMAIL) })
      .expect(200);
    expect(res.body.user.emailVerifiedAt).toBeGreaterThan(0);

    const dbUser = await prisma.user.findUniqueOrThrow({
      where: { email: EMAIL },
    });
    expect(dbUser.emailVerifiedAt).not.toBeNull();

    // Verifying changes the security stamp, so the old access token is
    // deliberately stale; the browser refreshes (or signs in again).
    const login = await server()
      .post("/api/v1/auth/login")
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    accessToken = login.body.accessToken;
  });

  it("rejects further verifies and resends once verified", async () => {
    await server()
      .post("/api/v1/auth/verify-email")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ code: "000000" })
      .expect(400);
    await server()
      .post("/api/v1/auth/verify-email/resend")
      .set("Authorization", `Bearer ${accessToken}`)
      .expect(400);
  });

  it("resends and confirms a hosted registration by email without signing in", async () => {
    enabledSpy.mockReturnValue(true);
    const flow = jest
      .spyOn(app.get(AuthService), "emailFirstRegistration", "get")
      .mockReturnValue(true);
    const email = "hosted-registration@example.com";
    const credentials = { email, password: PASSWORD };
    const resend = () => server().post("/api/v1/auth/registration/resend");
    const deliveries = () => mailer.outbox.filter((mail) => mail.to === email);
    const waitForDeliveries = async (count: number) => {
      for (
        let attempt = 0;
        deliveries().length < count && attempt < 100;
        attempt++
      ) {
        await delay(20);
      }
      expect(deliveries().length).toBe(count);
    };
    const confirm = (code: string) =>
      server()
        .post("/api/v1/auth/registration/confirm")
        .send({ ...credentials, code });
    try {
      const registration = await server()
        .post("/api/v1/auth/register")
        .send(credentials)
        .expect(202, { status: "check_email" });
      expect(registration.headers["set-cookie"]).toBeUndefined();

      const pending = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(pending.emailVerifiedAt).toBeNull();
      await waitForDeliveries(1);
      await prisma.emailVerificationCode.updateMany({
        where: { userId: pending.id },
        data: { createdAt: new Date(Date.now() - 3_600_000) },
      });

      const badResend = await resend().send({ email }).expect(400);
      const resent = await resend()
        .send(credentials)
        .expect(202, { status: "check_email" });
      await waitForDeliveries(2);

      const code = lastCodeSentTo(email);
      const invalidCode = wrongCode(code);
      const refused = await confirm(invalidCode).expect(400);
      const confirmation = await confirm(code).expect(200, {
        status: "verified",
      });
      expect(confirmation.headers["set-cookie"]).toBeUndefined();
      const replay = await confirm(code).expect(400);
      await app.get(JournalHistoryService).flush();
      const rows = await prisma.journalAttempt.findMany({
        where: {
          requestId: {
            in: [badResend, resent, refused, confirmation, replay].map(
              (response) => response.headers["x-request-id"],
            ),
          },
          method: "POST",
        },
        select: {
          event: true,
          steps: true,
          quotaAudits: true,
          queued: { select: { record: true } },
        },
      });
      expect(rows.length).toBe(5);
      for (const row of rows) {
        expect(row.event).toBe("auth.email.post");
        const serialized = JSON.stringify(row);
        expect(serialized.includes(email)).toBe(false);
        expect(serialized.includes(PASSWORD)).toBe(false);
        expect(serialized.includes(JSON.stringify(code))).toBe(false);
        expect(serialized.includes(JSON.stringify(invalidCode))).toBe(false);
      }
      expect(
        await prisma.user.findUniqueOrThrow({ where: { email } }),
      ).toMatchObject({ emailVerifiedAt: expect.any(Date) });
    } finally {
      flow.mockRestore();
    }
  });

  it("refuses password registration when no mail transport is configured", async () => {
    enabledSpy.mockReturnValue(false);
    await server()
      .post("/api/v1/auth/register")
      .send({ email: SECOND_EMAIL, password: PASSWORD })
      .expect(503);
    expect(
      await prisma.user.findUnique({ where: { email: SECOND_EMAIL } }),
    ).toBeNull();
  });
});

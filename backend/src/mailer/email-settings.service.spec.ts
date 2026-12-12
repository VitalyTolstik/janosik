import { BadRequestException } from "@nestjs/common";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { EmailSettingsService } from "./email-settings.service";
import { MailerService } from "./mailer.service";
import { encryptSecret } from "./secret-box";

const prismaMock = {
  emailSettings: {
    findUnique: jest.fn(),
    upsert: jest.fn(),
    updateMany: jest.fn(),
  },
} as unknown as PrismaService & {
  emailSettings: {
    findUnique: jest.Mock;
    upsert: jest.Mock;
    updateMany: jest.Mock;
  };
};

const makeRow = (overrides: Record<string, unknown> = {}) => ({
  id: "singleton",
  provider: "gmail",
  host: "smtp.gmail.com",
  port: 465,
  secure: true,
  from: "Janosik <no-reply@example.com>",
  username: "you@gmail.com",
  passwordEnc: null,
  enabled: false,
  lastTestAt: null,
  lastTestOk: null,
  lastError: null,
  updatedBy: null,
  updatedAt: new Date("2026-09-22T00:00:00Z"),
  ...overrides,
});

describe("EmailSettingsService", () => {
  let mailer: MailerService;
  let service: EmailSettingsService;
  // Tiny in-memory stand-in for the singleton row: findUnique reads it,
  // upsert merges into it, so post-update getPublic sees the saved row.
  let savedRow: Record<string, unknown> | null;

  beforeEach(() => {
    jest.clearAllMocks();
    savedRow = null;
    prismaMock.emailSettings.findUnique.mockImplementation(
      async () => savedRow,
    );
    prismaMock.emailSettings.upsert.mockImplementation(
      async ({ create, update }) => {
        savedRow = makeRow({ ...(savedRow ?? {}), ...(create ?? update) });
        return savedRow;
      },
    );
    mailer = new MailerService();
    service = new EmailSettingsService(prismaMock, mailer);
  });

  describe("getPublic", () => {
    // The spec runs with or without a configured SMTP_* env (dev machine
    // has one, CI does not), so boot-state assertions stay relative.
    it("mirrors the env bootstrap when nothing is saved", async () => {
      const dto = await service.getPublic();

      expect(dto.source).toBe(mailer.enabled ? "env" : "none");
      expect(dto.active).toBe(mailer.enabled);
      expect(dto.hasPassword).toBe(false);
    });

    it("masks the stored password behind hasPassword", async () => {
      savedRow = makeRow({ passwordEnc: "ZW5jcnlwdGVk", enabled: true });

      const dto = await service.getPublic();

      expect(dto.hasPassword).toBe(true);
      expect(JSON.stringify(dto)).not.toContain("ZW5jcnlwdGVk");
    });
  });

  describe("update", () => {
    it("takes host/port/secure from the preset, ignoring client values", async () => {
      await service.update(
        {
          provider: "gmail",
          host: "evil.example.com",
          port: 2525,
          secure: false,
          from: "Janosik <no-reply@example.com>",
          username: "you@gmail.com",
          password: "app password",
          enabled: true,
        },
        "owner@example.com",
      );

      const saved = prismaMock.emailSettings.upsert.mock.calls[0][0].create;
      expect(saved.host).toBe("smtp.gmail.com");
      expect(saved.port).toBe(465);
      expect(saved.secure).toBe(true);
    });

    it("rejects an unknown provider", async () => {
      await expect(
        service.update(
          {
            provider: "aol" as "gmail",
            from: "Janosik <no-reply@example.com>",
            username: "user",
            enabled: false,
          },
          "owner@example.com",
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it("requires host/port for the custom provider", async () => {
      await expect(
        service.update(
          {
            provider: "custom",
            from: "Janosik <no-reply@example.com>",
            username: "user",
            enabled: false,
          },
          "owner@example.com",
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it("refuses to enable delivery without any password", async () => {
      await expect(
        service.update(
          {
            provider: "gmail",
            from: "Janosik <no-reply@example.com>",
            username: "you@gmail.com",
            enabled: true,
          },
          "owner@example.com",
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it("encrypts the password, swaps the transport on and stays enabled", async () => {
      const dto = await service.update(
        {
          provider: "gmail",
          from: "Janosik <no-reply@example.com>",
          username: "you@gmail.com",
          password: "app password",
          enabled: true,
        },
        "owner@example.com",
      );

      const saved = prismaMock.emailSettings.upsert.mock.calls[0][0].create;
      expect(saved.passwordEnc).toBeTruthy();
      expect(saved.passwordEnc).not.toContain("app password");
      expect(mailer.enabled).toBe(true);
      expect(dto.enabled).toBe(true);
      expect(dto.source).toBe("db");
      expect(dto.active).toBe(true);
    });

    it("keeps the stored password when the request omits it", async () => {
      savedRow = makeRow({
        passwordEnc: encryptSecret("stored app password"),
        enabled: true,
      });

      await service.update(
        {
          provider: "gmail",
          from: "Janosik <no-reply@example.com>",
          username: "you@gmail.com",
          enabled: true,
        },
        "owner@example.com",
      );

      const saved = prismaMock.emailSettings.upsert.mock.calls[0][0].update;
      expect(saved.passwordEnc).toBe(savedRow?.passwordEnc);
      expect(mailer.enabled).toBe(true);
    });

    it("disabling delivery keeps the credentials", async () => {
      savedRow = makeRow({ passwordEnc: "ZW5jcnlwdGVk", enabled: true });

      const dto = await service.update(
        {
          provider: "gmail",
          from: "Janosik <no-reply@example.com>",
          username: "you@gmail.com",
          enabled: false,
        },
        "owner@example.com",
      );

      expect(mailer.enabled).toBe(false);
      expect(dto.hasPassword).toBe(true);
      expect(dto.active).toBe(false);
    });

    it("a change resets the recorded test outcome", async () => {
      savedRow = makeRow({ passwordEnc: "ZW5jcnlwdGVk" });

      await service.update(
        {
          provider: "gmail",
          from: "Janosik <no-reply@example.com>",
          username: "you@gmail.com",
          enabled: false,
        },
        "owner@example.com",
      );

      const saved = prismaMock.emailSettings.upsert.mock.calls[0][0].update;
      expect(saved.lastTestOk).toBeNull();
      expect(saved.lastTestAt).toBeNull();
    });
  });

  describe("test", () => {
    const disabled = { ok: false, disabled: true, error: null };
    const enableTransport = () =>
      service.update(
        { provider: "mailpit", from: "", username: "", enabled: true },
        "owner@example.com",
      );

    it("records disabled delivery even when the test outbox accepts messages", async () => {
      mailer.reconfigure(null, "Janosik <no-reply@example.com>");
      savedRow = makeRow({ enabled: true, passwordEnc: "stored" });
      const send = jest.spyOn(mailer, "send");
      const suppression = jest.spyOn(mailer, "recordSuppression");

      const result = await service.test("owner@example.com", "en");

      expect(result).toEqual(disabled);
      expect(send).not.toHaveBeenCalled();
      expect(suppression).toHaveBeenCalledTimes(1);
      expect(mailer.outbox).toHaveLength(0);
      expect(prismaMock.emailSettings.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: "singleton",
          updatedAt: new Date("2026-09-22T00:00:00.000Z"),
        }),
        data: {
          updatedAt: new Date("2026-09-22T00:00:00.000Z"),
          lastTestAt: expect.any(Date),
          lastTestOk: null,
          lastError: null,
        },
      });
    });

    it("never sends a Mailpit probe through a peer with a stale external transport", async () => {
      const peerMailer = new MailerService();
      const peer = new EmailSettingsService(prismaMock, peerMailer);
      await peer.update(
        {
          provider: "gmail",
          enabled: true,
          username: "agent@example.com",
          from: "sender@example.com",
          password: "example",
        },
        "owner@example.com",
      );
      expect((await peer.getPublic()).active).toBe(true);
      await enableTransport();
      const send = jest.spyOn(peerMailer, "send").mockResolvedValue(true);
      expect(await peer.getPublic()).toMatchObject({
        provider: "mailpit",
        active: false,
        transportStillActive: true,
      });
      await expect(peer.test("owner@example.com", "en")).resolves.toEqual(
        disabled,
      );
      expect(send).not.toHaveBeenCalled();
    });

    it("does not test the fallback when the saved password could not be decrypted", async () => {
      mailer.reconfigure(
        {
          host: "127.0.0.1",
          port: 2525,
          secure: false,
          username: "",
          password: "",
        },
        "test@example.com",
      );
      savedRow = makeRow({ enabled: true, passwordEnc: "unreadable" });
      await service.onModuleInit();
      const send = jest.spyOn(mailer, "send").mockResolvedValue(true);
      await expect(service.test("owner@example.com", "en")).resolves.toEqual(
        disabled,
      );
      expect(send).not.toHaveBeenCalled();
    });

    it("respects a disabled setting even if a transport is still present", async () => {
      await enableTransport();
      savedRow = makeRow({ enabled: false });
      expect(await service.getPublic()).toMatchObject({
        active: false,
        transportStillActive: true,
      });
      const send = jest.spyOn(mailer, "send").mockResolvedValue(true);

      await expect(service.test("owner@example.com", "en")).resolves.toEqual(
        disabled,
      );
      expect(send).not.toHaveBeenCalled();
    });

    it("treats a suppressed send as disabled even if the transport was active", async () => {
      await enableTransport();
      const send = jest.spyOn(mailer, "send").mockResolvedValue(false);

      await expect(service.test("owner@example.com", "en")).resolves.toEqual(
        disabled,
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(prismaMock.emailSettings.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            updatedAt: new Date("2026-09-22T00:00:00.000Z"),
            lastTestAt: expect.any(Date),
            lastTestOk: null,
            lastError: null,
          },
        }),
      );
    });

    it.each([
      ["en", "confirmation code", "Enter this code"],
      ["ru", "код подтверждения", "активировать аккаунт"],
    ] as const)(
      "sends and records an accepted %s confirmation email",
      async (locale, subject, html) => {
        await enableTransport();
        const send = jest.spyOn(mailer, "send").mockResolvedValue(true);

        const result = await service.test("owner@example.com", locale);

        expect(result).toEqual({ ok: true, disabled: false, error: null });
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "owner@example.com",
            subject: expect.stringContaining(subject),
            html: expect.stringContaining(html),
          }),
        );
        expect(prismaMock.emailSettings.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: {
              updatedAt: new Date("2026-09-22T00:00:00.000Z"),
              lastTestAt: expect.any(Date),
              lastTestOk: true,
              lastError: null,
            },
          }),
        );
      },
    );

    it("a dead transport reports the error without throwing", async () => {
      await enableTransport();
      jest.spyOn(mailer, "send").mockRejectedValue(new Error("ECONNREFUSED"));

      const result = await service.test("owner@example.com", "en");

      expect(result).toEqual({ ok: false, error: "ECONNREFUSED" });
      expect(prismaMock.emailSettings.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            updatedAt: new Date("2026-09-22T00:00:00.000Z"),
            lastTestAt: expect.any(Date),
            lastTestOk: false,
            lastError: "ECONNREFUSED",
          },
        }),
      );
    });

    it("does not record a probe when only the env bootstrap exists", async () => {
      mailer.reconfigure(null, "Janosik <no-reply@example.com>");

      const result = await service.test("owner@example.com", "en");

      expect(result).toEqual(disabled);
      expect(prismaMock.emailSettings.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("mailpit sandbox provider", () => {
    it("stores an anonymous local transport and exposes its web inbox", async () => {
      const dto = await service.update(
        { provider: "mailpit", from: "", username: "", enabled: true },
        "owner@example.com",
      );

      expect(dto).toMatchObject({
        provider: "mailpit",
        host: "localhost",
        port: 1025,
        secure: false,
        username: "",
        from: "Janosik <no-reply@janosik.local>",
        enabled: true,
        hasPassword: false,
        active: true,
      });
      expect(dto.webViewer).toEqual({ url: "http://localhost:8025" });
      expect(mailer.enabled).toBe(true);
    });

    it("keeps an explicit From address and needs no password to enable", async () => {
      const dto = await service.update(
        {
          provider: "mailpit",
          from: "Janosik <noreply@test.dev>",
          username: "",
          enabled: true,
        },
        "owner@example.com",
      );

      expect(dto.from).toBe("Janosik <noreply@test.dev>");
      expect(dto.active).toBe(true);
      expect(dto.hasPassword).toBe(false);
    });

    it("shows the web inbox to every viewer (there is no secret in it)", async () => {
      savedRow = makeRow({
        provider: "mailpit",
        host: "localhost",
        port: 1025,
        secure: false,
        username: "",
        passwordEnc: null,
        enabled: true,
      });

      const dto = await service.getPublic();

      expect(dto.webViewer).toEqual({ url: "http://localhost:8025" });
    });

    it("disabling the sandbox disables delivery", async () => {
      const dto = await service.update(
        { provider: "mailpit", from: "", username: "", enabled: false },
        "owner@example.com",
      );

      expect(dto.enabled).toBe(false);
      expect(dto.active).toBe(false);
      expect(mailer.enabled).toBe(false);
    });
  });

  describe("onModuleInit", () => {
    it("re-applies a saved enabled row after a restart", async () => {
      const peerMailer = new MailerService();
      const peer = new EmailSettingsService(prismaMock, peerMailer);
      await peer.onModuleInit();
      expect(peerMailer.enabled).toBe(false);

      await service.update(
        {
          provider: "gmail",
          from: "Janosik <no-reply@example.com>",
          username: "you@gmail.com",
          password: "app password",
          enabled: true,
        },
        "owner@example.com",
      );
      expect(mailer.enabled).toBe(true);
      expect(peerMailer.enabled).toBe(false);
      expect((await peer.getPublic()).enabled).toBe(true);
      const savedEnc = savedRow?.passwordEnc as string;

      // A fresh process: the saved row must bring the gmail transport back
      // regardless of what the env bootstrap had configured.
      const restartedMailer = new MailerService();
      const reconfigureSpy = jest.spyOn(restartedMailer, "reconfigure");
      const restarted = new EmailSettingsService(prismaMock, restartedMailer);
      savedRow = makeRow({ passwordEnc: savedEnc, enabled: true });

      await restarted.onModuleInit();

      expect(reconfigureSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          host: "smtp.gmail.com",
          port: 465,
          secure: true,
          username: "you@gmail.com",
          password: "app password",
        }),
        "Janosik <no-reply@example.com>",
      );
      expect(restartedMailer.enabled).toBe(true);
    });

    it("ignores a disabled row", async () => {
      mailer.reconfigure(null, "Janosik <no-reply@example.com>");
      savedRow = makeRow({ passwordEnc: "ZW5jcnlwdGVk", enabled: false });

      await service.onModuleInit();

      expect(mailer.enabled).toBe(false);
    });
  });
});

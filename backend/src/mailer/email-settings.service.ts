import { isDeepStrictEqual } from "node:util";
import type { EmailSettings } from "@prisma/client";
import { noteFacts } from "@/common/journal-entities";
import {
  Injectable,
  BadRequestException,
  Logger,
  OnModuleInit,
} from "@nestjs/common";
import type {
  AdminEmailSettingsDto,
  AdminEmailTestResponse,
  AdminUpdateEmailSettingsRequest,
  EMAIL_SMTP_PRESET_IDS,
} from "@janosik/shared";
import { EMAIL_SMTP_PRESETS, EMAIL_SMTP_TEST_PRESETS } from "@janosik/shared";
import { env } from "@/config/env";
import { PrismaService } from "@/common/prisma/prisma.service";
import type { MailLocale, SmtpConfig } from "./mail.types";
import { MailerService } from "./mailer.service";
import { verificationCodeEmail } from "./templates";
import { decryptSecret, encryptSecret } from "./secret-box";

type ProviderId = (typeof EMAIL_SMTP_PRESET_IDS)[number];

const SETTINGS_ID = "singleton";

// Compare the precise configuration applied by this process. A peer can
// change any field (including only the password) while we retain old SMTP.
function transportFields(row: EmailSettings) {
  const { provider, host, port, secure, from, username, passwordEnc, enabled } =
    row;
  return { provider, host, port, secure, from, username, passwordEnc, enabled };
}

/**
 * Saved mail transport settings (TASK-52) — the data plane behind the
 * "Email service" page in the master panel. The owner picks a provider
 * preset and credentials; this service validates, encrypts the password
 * (AES-256-GCM, see secret-box), persists the singleton row and swaps the
 * live transporter — delivery flips without touching code, env or the
 * process. Priority: saved enabled row → SMTP_* env bootstrap → disabled.
 */
@Injectable()
export class EmailSettingsService implements OnModuleInit {
  private readonly logger = new Logger(EmailSettingsService.name);

  private applied: ReturnType<typeof transportFields> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailer: MailerService,
  ) {}

  /** Re-apply a saved enabled row after a restart (hot-reload is per-run). */
  async onModuleInit(): Promise<void> {
    const row = await this.prisma.emailSettings.findUnique({
      where: { id: SETTINGS_ID },
    });
    if (row === null || !row.enabled) return;
    // A password is required for every real provider; the `mailpit` sandbox
    // is anonymous and safe to re-apply without one.
    if (row.passwordEnc === null && row.provider !== "mailpit") return;
    try {
      this.applyTransport(row);
      this.logger.log({ event: "smtp_settings_applied" });
    } catch {
      // A stale encrypted password must not brick the boot — log and fall
      // back to the env bootstrap.
      this.logger.error({ event: "smtp_settings_failed" });
    }
  }

  private applyTransport(row: EmailSettings): void {
    this.mailer.reconfigure(this.toConfig(row), row.from);
    this.applied = transportFields(row);
  }

  private readSettings() {
    return this.prisma.emailSettings.findUnique({ where: { id: SETTINGS_ID } });
  }

  /**
   * The saved row, or the env bootstrap, or nothing — with masked secret.
   */
  async getPublic(): Promise<AdminEmailSettingsDto> {
    return this.describeSettings(await this.readSettings());
  }

  private describeSettings(row: EmailSettings | null): AdminEmailSettingsDto {
    if (row !== null) {
      const active =
        row.enabled &&
        this.mailer.enabled &&
        isDeepStrictEqual(this.applied, transportFields(row));
      return {
        provider: row.provider as ProviderId,
        host: row.host,
        port: row.port,
        secure: row.secure,
        from: row.from,
        username: row.username,
        enabled: row.enabled,
        hasPassword: row.passwordEnc !== null,
        source: "db",
        active,
        ...(!active && this.mailer.enabled
          ? { transportStillActive: true as const }
          : {}),
        lastTestAt: row.lastTestAt?.toISOString() ?? null,
        lastTestOk: row.lastTestOk,
        lastError: row.lastError,
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt.toISOString(),
        webViewer: this.webViewer(row),
      };
    }
    const envActive = env.SMTP_HOST !== "";
    return {
      provider: "custom",
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      from: env.SMTP_FROM,
      username: env.SMTP_USER,
      enabled: envActive,
      hasPassword: false,
      source: envActive ? "env" : "none",
      active: envActive && this.mailer.enabled && this.applied === null,
      lastTestAt: null,
      lastTestOk: null,
      lastError: null,
      updatedBy: null,
      updatedAt: null,
      webViewer: null,
    };
  }

  /** Sandbox web inbox (Mailpit) — a fixed localhost URL, no credentials. */
  private webViewer(row: {
    provider: string;
  }): AdminEmailSettingsDto["webViewer"] {
    if (row.provider !== "mailpit") return null;
    const preset = EMAIL_SMTP_TEST_PRESETS.find((p) => p.id === "mailpit");
    return preset === undefined ? null : { url: preset.helpUrl };
  }

  /**
   * Validates, stores and applies new settings. `password === undefined`
   * keeps the stored one, `null` clears it, a string replaces it. With the
   * `mailpit` sandbox there are no credentials at all: the transport is
   * anonymous, `username`/`password` are ignored and enabling needs neither.
   */
  async update(
    input: AdminUpdateEmailSettingsRequest,
    updatedBy: string,
  ): Promise<AdminEmailSettingsDto> {
    const preset = [...EMAIL_SMTP_PRESETS, ...EMAIL_SMTP_TEST_PRESETS].find(
      (p) => p.id === input.provider,
    );
    if (preset === undefined) {
      throw new BadRequestException("Unknown provider preset");
    }
    const sandbox = preset.id === "mailpit";
    const host =
      preset.id === "custom" ? (input.host ?? "").trim() : preset.host;
    const port = preset.id === "custom" ? input.port : preset.port;
    const secure =
      preset.id === "custom" ? (input.secure ?? false) : preset.secure;

    const rowBefore = await this.prisma.emailSettings.findUnique({
      where: { id: SETTINGS_ID },
    });

    noteFacts({ versionBefore: rowBefore?.updatedAt?.getTime() ?? 0 });
    let username: string;
    let from: string;
    let passwordEnc: string | null;
    if (sandbox) {
      // Anonymous local catcher — no username, no password, nothing minted.
      username = "";
      from =
        input.from.trim() === ""
          ? "Janosik <no-reply@janosik.local>"
          : input.from.trim();
      passwordEnc = null;
    } else {
      username = input.username.trim();
      from = input.from.trim();
      const storedPassword = rowBefore?.passwordEnc ?? null;
      if (
        input.enabled &&
        input.password === undefined &&
        storedPassword === null
      ) {
        throw new BadRequestException(
          "An SMTP password is required to enable delivery",
        );
      }
      if (input.enabled && input.password === null) {
        throw new BadRequestException(
          "Delivery cannot be enabled without an SMTP password",
        );
      }
      passwordEnc = storedPassword;
      if (input.password !== undefined) {
        passwordEnc =
          input.password === null || input.password === ""
            ? null
            : encryptSecret(input.password);
      }
    }

    if (host === "" || port === undefined) {
      throw new BadRequestException("SMTP host and port are required");
    }
    if (from === "" || (!sandbox && username === "")) {
      throw new BadRequestException(
        "From address and SMTP username are required",
      );
    }

    const row = await this.prisma.emailSettings.upsert({
      where: { id: SETTINGS_ID },
      create: {
        id: SETTINGS_ID,
        provider: preset.id,
        host,
        port,
        secure,
        from,
        username,
        passwordEnc,
        enabled: input.enabled,
        updatedBy,
      },
      update: {
        provider: preset.id,
        host,
        port,
        secure,
        from,
        username,
        passwordEnc,
        enabled: input.enabled,
        updatedBy,
        // A settings change invalidates the previous probe result.
        lastTestAt: null,
        lastTestOk: null,
        lastError: null,
      },
    });

    noteFacts({
      versionAfter: row?.updatedAt?.getTime(),
      change: rowBefore ? "updated" : "created",
      changedFields: ["email"],
    });
    if (input.enabled && (sandbox || passwordEnc !== null)) {
      this.applyTransport(row);
    } else {
      this.mailer.reconfigure(null, row.from);
      this.applied = null;
    }
    return this.getPublic();
  }

  /**
   * Sends a probe through the live transport. The probe is a **real
   * application email** — the registration confirmation-code template — so
   * the owner sees exactly what recipients get, not a generic "it works"
   * note. The panel shows the outcome next to the settings that were tested.
   * `locale` comes from the caller's Accept-Language.
   */
  async test(to: string, locale: MailLocale): Promise<AdminEmailTestResponse> {
    const row = await this.readSettings();
    // No await between checking the live configuration and capturing the transport.
    const result = await this.probe(
      this.describeSettings(row).active,
      to,
      locale,
    );
    if (row !== null) {
      // A settings change during an in-flight send invalidates this result.
      await this.prisma.emailSettings.updateMany({
        where: {
          id: SETTINGS_ID,
          updatedAt: row.updatedAt,
          ...transportFields(row),
        },
        data: {
          // A probe is not a settings edit. Keep concurrent probes on the same version.
          updatedAt: row.updatedAt,
          lastTestAt: new Date(),
          lastTestOk: result.disabled ? null : result.ok,
          lastError: result.error,
        },
      });
    }
    return result;
  }

  private async probe(
    active: boolean,
    to: string,
    locale: MailLocale,
  ): Promise<AdminEmailTestResponse> {
    // The test outbox accepts ordinary messages even without a transport.
    if (!active) {
      await this.mailer.recordSuppression();
      return { ok: false, disabled: true, error: null };
    }
    // A throwaway code and the real TTL — the message shape is the point,
    // the digits are irrelevant.
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const message = verificationCodeEmail(code, 15, locale);
    try {
      const sent = await this.mailer.send({ to, ...message });
      return sent
        ? { ok: true, disabled: false, error: null }
        : { ok: false, disabled: true, error: null };
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      return { ok: false, error };
    }
  }

  private toConfig(row: {
    host: string;
    port: number;
    secure: boolean;
    username: string;
    passwordEnc: string | null;
  }): SmtpConfig {
    return {
      host: row.host,
      port: row.port,
      secure: row.secure,
      username: row.username,
      // The `mailpit` sandbox is anonymous (passwordEnc null, username "");
      // buildTransport then omits auth entirely.
      password: row.passwordEnc === null ? "" : decryptSecret(row.passwordEnc),
    };
  }
}

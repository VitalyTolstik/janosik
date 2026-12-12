import { outboundSmtp } from "@/common/journal-outbound";
import { Injectable, Logger } from "@nestjs/common";
import { createTransport, type Transporter } from "nodemailer";
import { env } from "@/config/env";
import type { SentEmail, SmtpConfig } from "./mail.types";

const SMTP_SOCKET_TIMEOUT_MS = 20_000;
const OUTBOX_LIMIT = 50;

/**
 * Outgoing email (TASK-51). Two modes:
 *
 * - transport configured → real SMTP via nodemailer (the de-facto Node
 *   standard) with STARTTLS/implicit TLS as configured;
 * - not configured → log only that delivery was suppressed. Development
 *   and test environments keep a bounded `outbox` for inspecting codes.
 *
 * Every send is best-effort from the caller's perspective: the service
 * throws on transport errors so the auth flow can surface a clean 503
 * instead of pretending a code was delivered.
 *
 * TASK-52: the transport is hot-swappable. The master panel saves new mail
 * settings and `reconfigure()` swaps the transporter in place — nodemailer
 * opens a connection per send, so there is nothing to drain and no process
 * restart. Boot-time config comes from the SMTP_* env; a saved enabled
 * settings row wins (see EmailSettingsService).
 */
@Injectable()
export class MailerService {
  private readonly logger = new Logger(MailerService.name);
  private transporter: Transporter | null;
  private fromAddress: string;
  /** Ring buffer of the last emails — dev introspection and e2e tests. */
  readonly outbox: SentEmail[] = [];

  constructor() {
    this.fromAddress = env.SMTP_FROM;
    this.transporter =
      env.SMTP_HOST === ""
        ? null
        : MailerService.buildTransport({
            host: env.SMTP_HOST,
            port: env.SMTP_PORT,
            secure: env.SMTP_SECURE,
            username: env.SMTP_USER,
            password: env.SMTP_PASS,
          });
    if (this.transporter === null) {
      this.logger.warn({ event: "smtp_disabled" });
    } else {
      this.logger.log({ event: "smtp_configured" });
    }
  }

  /** Builds a transport from any config source (env bootstrap or DB row). */
  private static buildTransport(config: SmtpConfig): Transporter {
    return createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      // Keeps a misconfigured host from hanging sends for a minute.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
      auth:
        config.username === ""
          ? undefined
          : { user: config.username, pass: config.password },
    });
  }

  /**
   * Swaps the live transport at runtime (TASK-52). `null` disables
   * delivery. In-flight sends keep their old transporter and
   * finish on their own; every later send picks up the new config.
   */
  reconfigure(config: SmtpConfig | null, from: string): void {
    this.fromAddress = from;
    this.transporter =
      config === null ? null : MailerService.buildTransport(config);
    if (config === null) {
      this.logger.warn({ event: "smtp_disabled" });
    } else {
      this.logger.log({ event: "smtp_configured" });
    }
  }

  get enabled(): boolean {
    return this.transporter !== null;
  }

  from(): string {
    return this.fromAddress;
  }

  async recordSuppression(): Promise<void> {
    this.logger.log({ event: "mail_suppressed", code: "smtp_disabled" });
    await outboundSmtp(undefined, SMTP_SOCKET_TIMEOUT_MS);
  }

  async send(email: SentEmail, messageId?: string): Promise<boolean> {
    if (this.transporter === null) {
      if (env.NODE_ENV === "development" || env.NODE_ENV === "test") {
        this.outbox.push(email);
        if (this.outbox.length > OUTBOX_LIMIT) this.outbox.shift();
      }
      await this.recordSuppression();
      // E2E tests use the outbox as their accepting transport.
      return env.NODE_ENV === "test";
    }
    try {
      const transport = this.transporter;
      const from = this.fromAddress;
      await outboundSmtp(
        () =>
          transport.sendMail({
            from,
            ...email,
            messageId,
          }),
        SMTP_SOCKET_TIMEOUT_MS,
      );
      return true;
    } catch (cause) {
      this.logger.error({ event: "mail_failed" });
      throw cause;
    }
  }
}

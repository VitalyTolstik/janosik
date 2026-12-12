import { noteEntity, noteFacts } from "@/common/journal-entities";
import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { AdminUser } from "@prisma/client";
import { verify as argonVerify } from "argon2";
import { createHash, randomBytes } from "node:crypto";
import { PrismaService } from "@/common/prisma/prisma.service";
import { env } from "@/config/env";
import { AdminLoginDto } from "@/auth/dto/login.dto";
import { isIpAllowed, SecurityService } from "./security.service";
import { SecurityEventsService } from "./security-events.service";
import type { SecurityEventReason } from "./security-events.service";
import {
  ADMIN_JWT_AUDIENCE,
  ADMIN_LOCKOUT_MS,
  ADMIN_MAX_FAILED_LOGINS,
  ADMIN_TOKEN_TYPE,
} from "./admin.types";
import type { AdminPrincipal, AdminSessionResult } from "./admin.types";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A revoked refresh token presented again within this window is a lost
 * rotation race (frozen tab, dropped response), not theft — same rule as the
 * user contour (TASK-153). Revoking every master session for that is a
 * self-inflicted lockout.
 */
export const ADMIN_REFRESH_REUSE_GRACE_MS = 60_000;

/**
 * Master-account sessions (§7.4, TASK-36) — the same rotation/anti-reuse
 * discipline as user auth, with three extra hardenings:
 *
 * - lockout: `ADMIN_MAX_FAILED_LOGINS` wrong passwords freeze the account
 *   for `ADMIN_LOCKOUT_MS` (a leaked password cannot be brute-forced);
 * - an unknown email costs the same argon2 work as a wrong password, so
 *   response latency never reveals whether a master exists;
 * - every attempt — success, failure, lockout — lands in the audit log.
 */
@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger(AdminAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly security: SecurityService,
    private readonly securityEvents: SecurityEventsService,
  ) {}

  async login(
    dto: AdminLoginDto,
    context: { ip?: string | null; userAgent?: string | null } = {},
  ): Promise<AdminSessionResult> {
    const admin = await this.prisma.adminUser.findUnique({
      where: { email: dto.email },
    });
    if (!admin) {
      await this.burnPasswordTime(dto.password);
      await this.auditLoginFailed(dto.email, null, "unknown_email", context.ip);
      throw new UnauthorizedException("Invalid credentials");
    }

    if (
      admin.lockedUntil !== null &&
      admin.lockedUntil.getTime() > Date.now()
    ) {
      await this.auditLoginFailed(admin.email, admin.id, "locked", context.ip);
      throw new HttpException(
        {
          message: "Account is temporarily locked",
          code: "login_backoff",
          retryAfter: Math.max(
            1,
            Math.ceil((admin.lockedUntil.getTime() - Date.now()) / 1000),
          ),
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const valid = await argonVerify(admin.passwordHash, dto.password);
    if (!valid) {
      await this.registerFailedLogin(admin, "wrong_password", context.ip);
      throw new UnauthorizedException("Invalid credentials");
    }

    if (admin.disabledAt !== null) {
      await this.auditLoginFailed(dto.email, admin.id, "disabled", context.ip);
      throw new ForbiddenException("Account is disabled");
    }

    // IP allowlist (TASK-65): a source outside the master's list is refused
    // after the password check, so an attacker never learns the list without
    // a valid password.
    if (!(await this.security.isIpAllowed(admin.id, context.ip ?? null))) {
      await this.auditLoginFailed(
        dto.email,
        admin.id,
        "ip_not_allowed",
        context.ip,
      );
      throw new ForbiddenException({
        message: "Sign-in from this IP is not allowed",
        code: "ip_not_allowed",
      });
    }

    // Two-factor (TASK-65): when enabled, the password alone is not enough.
    // `code: "totp_required"` lets the login screen know it must reveal the
    // one-time-code field (as opposed to a plain wrong-password 401).
    // TASK-147 (B18): a wrong code feeds the same lockout as a wrong password
    // — otherwise a valid password plus unlimited 6-digit guesses is open —
    // and a code is single-use (SecurityService replays reject it).
    const totpSecret = await this.security.requiredSecret(admin.id);
    if (totpSecret) {
      noteFacts({ authMethod: "totp" });
      const codeValid = dto.totpCode
        ? this.security.verifyCode(totpSecret, dto.totpCode, admin.id)
        : false;
      if (!codeValid) {
        noteFacts({ phase: "rejected" });
        await this.registerFailedLogin(admin, "invalid_2fa", context.ip);
        throw new UnauthorizedException({
          message: "A valid two-factor code is required",
          code: "totp_required",
        });
      }
    }

    const accepted = await this.prisma.adminUser.updateMany({
      where: {
        id: admin.id,
        disabledAt: null,
        passwordHash: admin.passwordHash,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }],
      },
      data: {
        failedLogins: 0,
        lockedUntil: null,
        lastLoginAt: new Date(),
      },
    });
    if (accepted.count !== 1)
      throw new HttpException(
        "Account is temporarily locked",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    const updated = await this.prisma.adminUser.findUniqueOrThrow({
      where: { id: admin.id },
    });
    const audit = await this.prisma.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "admin.login",
        details: { ip: context.ip ?? null },
      },
    });
    noteEntity("audit", audit?.id, "target");
    return this.startSession(updated, context);
  }

  async refresh(
    rawToken: string | undefined,
    context: { ip?: string | null; userAgent?: string | null } = {},
  ): Promise<AdminSessionResult> {
    if (!rawToken) {
      throw new UnauthorizedException("Missing refresh token");
    }
    const stored = await this.prisma.adminRefreshToken.findUnique({
      where: { tokenHash: this.hashToken(rawToken) },
      include: { admin: true },
    });
    if (!stored) {
      await this.auditLoginFailed(
        "",
        null,
        "refresh_invalid",
        context.ip,
        "refresh",
      );
      throw new UnauthorizedException("Invalid refresh token");
    }
    noteEntity("session", stored.id, "source");
    noteFacts({ authMethod: "refresh" });
    if (stored.revokedAt) {
      noteFacts({ phase: "revoked" });
      const revokedAgo = Date.now() - stored.revokedAt.getTime();
      if (revokedAgo <= ADMIN_REFRESH_REUSE_GRACE_MS) {
        this.logger.log(
          `Admin refresh race for ${stored.adminId} (revoked ${Math.round(
            revokedAgo / 1000,
          )}s ago) — rejecting without revoking all sessions`,
        );
        await this.auditLoginFailed(
          stored.admin.email,
          stored.adminId,
          "refresh_race",
          context.ip,
          "refresh",
        );
        throw new UnauthorizedException("Refresh token race detected");
      }
      await this.revokeAllSessions(stored.adminId);
      const audit = await this.prisma.adminAuditLog.create({
        data: {
          adminId: stored.adminId,
          adminEmail: stored.admin.email,
          action: "admin.sessions_revoked",
          details: { reason: "refresh token reuse" },
        },
      });
      noteEntity("audit", audit?.id, "target");
      this.logger.warn(
        `Admin refresh token reuse detected for ${stored.adminId}: all sessions revoked`,
      );
      await this.auditLoginFailed(
        stored.admin.email,
        stored.adminId,
        "refresh_reuse",
        context.ip,
        "refresh",
      );
      throw new UnauthorizedException("Refresh token reuse detected");
    }
    if (stored.expiresAt.getTime() <= Date.now()) {
      noteFacts({ phase: "expired" });
      await this.auditLoginFailed(
        stored.admin.email,
        stored.adminId,
        "refresh_expired",
        context.ip,
        "refresh",
      );
      throw new UnauthorizedException("Refresh token expired");
    }
    if (stored.admin.disabledAt !== null) {
      await this.revokeAllSessions(stored.adminId);
      await this.auditLoginFailed(
        stored.admin.email,
        stored.adminId,
        "disabled",
        context.ip,
        "refresh",
      );
      throw new ForbiddenException("Account is disabled");
    }
    // The allowlist gates session renewal too (not only the password login):
    // a refresh cookie carried off an allowed network cannot mint tokens.
    if (!isIpAllowed(stored.admin.ipAllowlist, context.ip ?? null)) {
      await this.auditLoginFailed(
        stored.admin.email,
        stored.adminId,
        "ip_not_allowed",
        context.ip,
        "refresh",
      );
      throw new ForbiddenException("Sign-in from this IP is not allowed");
    }
    const rotated = await this.prisma.adminRefreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (rotated.count === 0) {
      // Same sub-second concurrent-refresh race as the user contour
      // (TASK-156): reject this loser without nuking every session.
      this.logger.log(
        `Concurrent admin refresh race for ${stored.adminId} — rejecting without session revocation`,
      );
      await this.auditLoginFailed(
        stored.admin.email,
        stored.adminId,
        "refresh_race",
        context.ip,
        "refresh",
      );
      throw new UnauthorizedException("Refresh token race detected");
    }
    return this.startSession(stored.admin, context);
  }

  /** Idempotent: absent/stale/unknown cookies still end in 200. */
  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken) {
      return;
    }
    const stored = await this.prisma.adminRefreshToken.findUnique({
      where: { tokenHash: this.hashToken(rawToken) },
      include: { admin: true },
    });
    if (!stored || stored.revokedAt !== null) {
      return;
    }
    noteEntity("session", stored.id, "target");
    noteEntity("admin", stored.adminId, "target");
    await this.prisma.adminRefreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date() },
    });
    const audit = await this.prisma.adminAuditLog.create({
      data: {
        adminId: stored.adminId,
        adminEmail: stored.admin.email,
        action: "admin.logout",
      },
    });
    noteEntity("audit", audit?.id, "target");
  }

  private async startSession(
    admin: AdminUser,
    context: { ip?: string | null; userAgent?: string | null } = {},
  ): Promise<AdminSessionResult> {
    const accessToken = await this.jwtService.signAsync(
      { sub: admin.id, typ: ADMIN_TOKEN_TYPE },
      { audience: ADMIN_JWT_AUDIENCE },
    );
    const refreshToken = await this.issueRefreshToken(admin.id, context);
    return { accessToken, refreshToken, admin: this.toPrincipal(admin) };
  }

  private async issueRefreshToken(
    adminId: string,
    context: { ip?: string | null; userAgent?: string | null } = {},
  ): Promise<string> {
    const token = randomBytes(48).toString("base64url");
    const issued = await this.prisma.adminRefreshToken.create({
      data: {
        tokenHash: this.hashToken(token),
        adminId,
        expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * DAY_MS),
        ip: context.ip ?? null,
        userAgent: context.userAgent ?? null,
      },
    });
    noteEntity("session", issued?.id, "destination");
    noteEntity("admin", adminId, "target");
    noteFacts({ phase: "issued" });
    return token;
  }

  private async revokeAllSessions(adminId: string): Promise<void> {
    await this.prisma.adminRefreshToken.updateMany({
      where: { adminId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  private hashToken(rawToken: string): string {
    return createHash("sha256").update(rawToken).digest("hex");
  }

  toPrincipal(admin: AdminUser): AdminPrincipal {
    return {
      id: admin.id,
      email: admin.email,
      displayName: admin.displayName,
      role: admin.role,
      createdAt: admin.createdAt.getTime(),
      lastLoginAt: admin.lastLoginAt?.getTime() ?? null,
    };
  }

  private async auditLoginFailed(
    email: string,
    adminId: string | null,
    reason: SecurityEventReason,
    ip?: string | null,
    stage: "login" | "refresh" = "login",
  ): Promise<void> {
    await this.securityEvents.record({
      email,
      adminId,
      reason,
      ip: ip ?? null,
      stage,
    });
  }

  /**
   * Counts a failed password *or* two-factor attempt and arms the lockout
   * (TASK-147, B18). Both gates share one counter, so a correct password plus
   * guessed TOTP codes cannot outlast the brute-force budget.
   */
  private async registerFailedLogin(
    admin: AdminUser,
    reason: SecurityEventReason,
    ip?: string | null,
  ): Promise<void> {
    const until = new Date(Date.now() + ADMIN_LOCKOUT_MS);
    await this.prisma
      .$executeRaw`UPDATE "AdminUser" SET "failedLogins" = "failedLogins" + 1, "lockedUntil" = CASE WHEN "failedLogins" + 1 >= ${ADMIN_MAX_FAILED_LOGINS} THEN ${until} ELSE "lockedUntil" END WHERE "id" = ${admin.id}`;
    await this.auditLoginFailed(admin.email, admin.id, reason, ip);
  }

  /** Equal-cost path for unknown emails (see class docs). */
  private async burnPasswordTime(password: string): Promise<void> {
    await argonVerify(
      "$argon2id$v=19$m=65536,p=4,t=3$isfgtCAq+KXHgTYbJT7YOQ$Eue1lNnMvq+bV/ci5VxvMNojPEYrJFEXx2rs4ws9bJk",
      password,
    );
  }
}

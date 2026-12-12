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
import type { AdminUser, Prisma } from "@prisma/client";
import { verify as argonVerify } from "argon2";
import { createHash, randomBytes } from "node:crypto";
import { PrismaService } from "@/common/prisma/prisma.service";
import { env } from "@/config/env";
import { AdminLoginDto } from "@/auth/dto/login.dto";
import { lockAdmin, revokeAdminSessions } from "./admin-session";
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
      return this.rejectLocked(admin, admin.lockedUntil, context.ip);
    }

    const valid = await argonVerify(admin.passwordHash, dto.password);
    // Keep expensive password verification outside the lock. Re-read all
    // mutable gates under the lock shared by factor changes and revocations.
    const result = await this.prisma.$transaction(async (tx) => {
      await lockAdmin(tx, admin.id);
      const current = await tx.adminUser.findUnique({
        where: { id: admin.id },
      });
      if (!current || current.passwordHash !== admin.passwordHash)
        throw new UnauthorizedException("Invalid credentials");
      if (current.lockedUntil && current.lockedUntil.getTime() > Date.now())
        return { lockedUntil: current.lockedUntil };
      if (!valid)
        return this.registerFailedLogin(tx, current, "wrong_password");
      if (current.disabledAt !== null) return "disabled";
      if (!isIpAllowed(current.ipAllowlist, context.ip ?? null))
        return "ip_not_allowed";

      let lastTotpStep: number | null = null;
      if (current.totpEnabled) {
        noteFacts({ authMethod: "totp" });
        lastTotpStep = this.security.freshTotpStep(current, dto.totpCode);
        if (lastTotpStep === null)
          return this.registerFailedLogin(tx, current, "invalid_2fa");
      }
      const updated = await tx.adminUser.update({
        where: { id: admin.id },
        data: {
          failedLogins: 0,
          lockedUntil: null,
          lastLoginAt: new Date(),
          lastTotpStep,
        },
      });
      const audit = await tx.adminAuditLog.create({
        data: {
          adminId: current.id,
          adminEmail: current.email,
          action: "admin.login",
          details: { ip: context.ip ?? null },
        },
      });
      noteEntity("audit", audit.id, "target");
      return this.startSession(tx, updated, context);
    });
    if (typeof result !== "string") {
      if ("lockedUntil" in result)
        return this.rejectLocked(admin, result.lockedUntil, context.ip);
      return result;
    }
    await this.auditLoginFailed(admin.email, admin.id, result, context.ip);
    if (result === "wrong_password")
      throw new UnauthorizedException("Invalid credentials");
    if (result === "invalid_2fa") {
      noteFacts({ phase: "rejected" });
      throw new UnauthorizedException({
        message: "A valid two-factor code is required",
        code: "totp_required",
      });
    }
    if (result === "disabled")
      throw new ForbiddenException("Account is disabled");
    throw new ForbiddenException({
      message: "Sign-in from this IP is not allowed",
      code: "ip_not_allowed",
    });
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
      include: { admin: { select: { email: true } } },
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
    noteEntity("session", stored.familyId, "parent");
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
      await revokeAdminSessions(this.prisma, stored.adminId);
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
    const session = await this.prisma.$transaction(async (tx) => {
      await lockAdmin(tx, stored.adminId);
      const current = await tx.adminUser.findUnique({
        where: { id: stored.adminId },
      });
      if (!current) return "refresh_invalid";
      if (stored.expiresAt.getTime() <= Date.now()) return "refresh_expired";
      if (current.disabledAt) {
        await tx.adminRefreshToken.updateMany({
          where: { adminId: current.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        return "disabled";
      }
      if (!isIpAllowed(current.ipAllowlist, context.ip ?? null))
        return "ip_not_allowed";
      const rotated = await tx.adminRefreshToken.updateMany({
        where: { id: stored.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      // A losing rotation must not revoke the winner or another login.
      if (!rotated.count) return "refresh_race";
      return this.startSession(tx, current, context, stored.familyId);
    });
    if (typeof session !== "string") return session;
    await this.auditLoginFailed(
      stored.admin.email,
      session === "refresh_invalid" ? null : stored.adminId,
      session,
      context.ip,
      "refresh",
    );
    if (session === "disabled")
      throw new ForbiddenException("Account is disabled");
    if (session === "ip_not_allowed")
      throw new ForbiddenException("Sign-in from this IP is not allowed");
    if (session === "refresh_expired") {
      noteFacts({ phase: "expired" });
      throw new UnauthorizedException("Refresh token expired");
    }
    if (session === "refresh_race")
      throw new UnauthorizedException("Refresh token race detected");
    throw new UnauthorizedException("Invalid refresh token");
  }

  /** Idempotent: absent/stale/unknown cookies still end in 200. */
  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken) {
      return;
    }
    const stored = await this.prisma.adminRefreshToken.findUnique({
      where: { tokenHash: this.hashToken(rawToken) },
      include: { admin: { select: { email: true } } },
    });
    if (!stored) return;
    noteEntity("session", stored.id, "target");
    noteEntity("session", stored.familyId, "parent");
    noteEntity("admin", stored.adminId, "target");
    // A concurrent refresh may already have rotated this exact cookie.
    const revoked = await this.prisma.$transaction(async (tx) => {
      await lockAdmin(tx, stored.adminId);
      return tx.adminRefreshToken.updateMany({
        where: {
          adminId: stored.adminId,
          familyId: stored.familyId,
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });
    });
    if (!revoked.count) return;
    const audit = await this.prisma.adminAuditLog.create({
      data: {
        adminId: stored.adminId,
        adminEmail: stored.admin.email,
        action: "admin.logout",
      },
    });
    noteEntity("audit", audit.id, "target");
  }

  private async startSession(
    tx: Prisma.TransactionClient,
    admin: AdminUser,
    context: { ip?: string | null; userAgent?: string | null },
    familyId?: string,
  ): Promise<AdminSessionResult> {
    const refreshToken = randomBytes(48).toString("base64url");
    const issued = await tx.adminRefreshToken.create({
      data: {
        tokenHash: this.hashToken(refreshToken),
        adminId: admin.id,
        familyId,
        expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * DAY_MS),
        ip: context.ip ?? null,
        userAgent: context.userAgent ?? null,
      },
    });
    const accessToken = await this.jwtService.signAsync(
      { sub: admin.id, typ: ADMIN_TOKEN_TYPE, sid: issued.familyId },
      { audience: ADMIN_JWT_AUDIENCE },
    );
    noteEntity("session", issued.id, "destination");
    noteEntity("session", issued.familyId, "parent");
    noteEntity("admin", admin.id, "target");
    noteFacts({ phase: "issued" });
    return {
      accessToken,
      refreshToken,
      familyId: issued.familyId,
      admin: this.toPrincipal(admin),
    };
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
    tx: Prisma.TransactionClient,
    admin: AdminUser,
    reason: "wrong_password" | "invalid_2fa",
  ) {
    // The account is locked. Commit the counter before the caller emits
    // its 401, including when another replica is waiting to sign in.
    const failedLogins = admin.failedLogins + 1;
    await tx.adminUser.update({
      where: { id: admin.id },
      data: {
        failedLogins,
        lockedUntil:
          failedLogins >= ADMIN_MAX_FAILED_LOGINS
            ? new Date(Date.now() + ADMIN_LOCKOUT_MS)
            : null,
      },
    });
    return reason;
  }

  private async rejectLocked(
    admin: AdminUser,
    lockedUntil: Date,
    ip?: string | null,
  ): Promise<never> {
    await this.auditLoginFailed(admin.email, admin.id, "locked", ip);
    throw new HttpException(
      {
        message: "Account is temporarily locked",
        code: "login_backoff",
        retryAfter: Math.max(
          1,
          Math.ceil((lockedUntil.getTime() - Date.now()) / 1000),
        ),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** Equal-cost path for unknown emails (see class docs). */
  private async burnPasswordTime(password: string): Promise<void> {
    await argonVerify(
      "$argon2id$v=19$m=65536,p=4,t=3$isfgtCAq+KXHgTYbJT7YOQ$Eue1lNnMvq+bV/ci5VxvMNojPEYrJFEXx2rs4ws9bJk",
      password,
    );
  }
}

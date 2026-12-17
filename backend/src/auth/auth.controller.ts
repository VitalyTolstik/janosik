import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { env } from "@/config/env";
import { cookieSecure } from "@/config/security";
import { pickLocale } from "@/mailer/mail.types";
import type {
  AuthConfigResponse,
  AuthMeResponseDto,
  RegistrationChallengeResponse,
  RegistrationConfirmedResponse,
} from "@janosik/shared";
import { API_VERSION, SERVER_VERSION } from "@/common/server-version";
import { REFRESH_COOKIE } from "./auth.types";
import type { AuthResult, AuthResponse, AuthUser } from "./auth.types";
import { PasswordResetAuditService } from "./password-reset-audit.service";
import { AuthService } from "./auth.service";
import {
  type AuthPrincipal,
  CurrentPrincipal,
  SessionOnlyGuard,
} from "./auth-principal";
import { CurrentUser } from "./current-user.decorator";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { ConfirmEmailChangeDto } from "./dto/confirm-email-change.dto";
import { ConfirmRegistrationDto } from "./dto/confirm-registration.dto";
import {
  ConfirmPasswordResetDto,
  RequestPasswordResetDto,
} from "./dto/password-reset.dto";
import { LoginDto } from "./dto/login.dto";
import { RegisterDto } from "./dto/register.dto";
import { RequestEmailChangeDto } from "./dto/request-email-change.dto";
import { VerifyEmailDto } from "./dto/verify-email.dto";
import { JwtAuthGuard } from "./jwt-auth.guard";
import { RefreshToken } from "./refresh-token.decorator";

/**
 * §7.0 auth endpoints. The refresh cookie is scoped to /api/v1/auth and is
 * only marked Secure in production so plain-http self-hosting, dev and e2e
 * keep working (the §7.8 hardening task covers the http warning).
 */
@Controller("auth")
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly resetAudit: PasswordResetAuditService,
  ) {}

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post("register")
  async register(
    @Body() dto: RegisterDto,
    @Headers("accept-language") acceptLanguage: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse | RegistrationChallengeResponse> {
    const locale = pickLocale(acceptLanguage);
    if (this.auth.emailFirstRegistration) {
      res.status(HttpStatus.ACCEPTED);
      res.setHeader("Cache-Control", "no-store");
      return this.auth.beginRegistration(dto, locale);
    }
    const result = await this.auth.register(dto, locale);
    await this.tagSession(req, result);
    return this.withRefreshCookie(res, result);
  }

  @Throttle({ default: { limit: 3, ttl: 3_600_000 } })
  @Post("registration/resend")
  @HttpCode(HttpStatus.ACCEPTED)
  @Header("Cache-Control", "no-store")
  resendRegistration(
    @Body() dto: LoginDto,
    @Headers("accept-language") acceptLanguage: string | undefined,
  ): Promise<RegistrationChallengeResponse> {
    return this.auth.resendRegistration(dto, pickLocale(acceptLanguage));
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post("registration/confirm")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  confirmRegistration(
    @Body() dto: ConfirmRegistrationDto,
  ): Promise<RegistrationConfirmedResponse> {
    return this.auth.confirmRegistration(dto);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post("login")
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    const result = await this.auth.login(dto);
    await this.tagSession(req, result);
    return this.withRefreshCookie(res, result);
  }

  @Throttle({ default: { limit: 3, ttl: 3_600_000 } })
  @Post("password/reset/request")
  @HttpCode(HttpStatus.OK)
  async requestPasswordReset(
    @Body() dto: RequestPasswordResetDto,
    @Headers("accept-language") language: string | undefined,
    @Req() req: Request,
  ): Promise<{ status: "ok" }> {
    const limited = await this.auth.requestPasswordReset(
      dto.email,
      pickLocale(language),
    );
    await this.resetAudit.record(
      limited ? "account_limited" : "requested",
      req.ip ?? null,
    );
    return { status: "ok" };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post("password/reset/confirm")
  @HttpCode(HttpStatus.OK)
  async confirmPasswordReset(
    @Body() dto: ConfirmPasswordResetDto,
    @Req() req: Request,
  ): Promise<{ status: "ok" }> {
    try {
      await this.auth.confirmPasswordReset(dto);
    } catch (error) {
      await this.resetAudit.record("failed", req.ip ?? null);
      throw error;
    }
    await this.resetAudit.record("completed", req.ip ?? null);
    return { status: "ok" };
  }

  @Post("refresh")
  @HttpCode(HttpStatus.OK)
  async refresh(
    @RefreshToken() refreshToken: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    const result = await this.auth.refresh(refreshToken);
    await this.tagSession(req, result);
    return this.withRefreshCookie(res, result);
  }

  @Post("logout")
  @HttpCode(HttpStatus.OK)
  async logout(
    @RefreshToken() refreshToken: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ status: "ok" }> {
    await this.auth.logout(refreshToken);
    // Path must match the set cookie or the browser keeps the old one.
    res.clearCookie(REFRESH_COOKIE, this.cookieOptions());
    return { status: "ok" };
  }

  /**
   * Public runtime config (TASK-38a): the sign-in screen reads it before a
   * session exists to read the registration and public-share flags and the
   * applicable board and import limits.
   */
  @Get("config")
  config(): Promise<AuthConfigResponse> {
    return this.auth.publicConfig();
  }

  /**
   * The caller's profile plus `impersonatedBy` (U-8): the master id from the
   * access token's `imp` claim when this is an impersonation session, else
   * `null` (ordinary sessions and PATs). The client verifies impersonation
   * here, server-side, instead of decoding the JWT itself.
   */
  @UseGuards(JwtAuthGuard)
  @Get("me")
  me(
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
  ): AuthMeResponseDto {
    return {
      ...user,
      impersonatedBy: principal?.impersonatedBy ?? null,
      ...(user.hasPassword === false
        ? { deletionMethod: "email_code" as const }
        : { deletionMethod: "password" as const }),
      ...(principal?.via === "jwt"
        ? { authMethod: principal.authMethod ?? "password" }
        : {}),
      ...(principal?.via === "pat"
        ? { token: principal.tokenIdentity ?? null }
        : { token: null }),
      session: null,
      server: { version: SERVER_VERSION, apiVersion: API_VERSION },
    };
  }

  // Lives under `/auth` on purpose: the refresh cookie is scoped to this
  // path, so the endpoint can tell the caller's session from the others.
  // Session-only (B-2): a personal API token must never rotate the password.
  @UseGuards(JwtAuthGuard, SessionOnlyGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post("password")
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangePasswordDto,
    @RefreshToken() refreshToken: string | undefined,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
  ): Promise<{ status: "ok" }> {
    await this.auth.changePassword(
      user.id,
      dto,
      refreshToken,
      principal?.stamp,
    );
    return { status: "ok" };
  }

  /**
   * Email change (TASK-51), step 1 — a code goes to the new address. The
   * request itself sends an email, so it is the most expensive authenticated
   * endpoint: 3 per hour per IP, with the per-user single-code policy
   * server-side on top.
   */
  @UseGuards(JwtAuthGuard, SessionOnlyGuard)
  @Throttle({ default: { limit: 3, ttl: 3_600_000 } })
  @Post("email/change/request")
  @HttpCode(HttpStatus.OK)
  async requestEmailChange(
    @CurrentUser() user: AuthUser,
    @Body() dto: RequestEmailChangeDto,
    @Headers("accept-language") acceptLanguage: string | undefined,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
  ): Promise<{ expiresAt: number; queued: boolean }> {
    return this.auth.requestEmailChange(
      user.id,
      dto,
      pickLocale(acceptLanguage),
      principal?.stamp,
    );
  }

  /**
   * Email change: the caller's refresh cookie proves its session and stays
   * unchanged; other sessions are revoked and a new access token is returned.
   */
  @UseGuards(JwtAuthGuard, SessionOnlyGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post("email/change/confirm")
  @HttpCode(HttpStatus.OK)
  async confirmEmailChange(
    @CurrentUser() user: AuthUser,
    @Body() dto: ConfirmEmailChangeDto,
    @Headers("accept-language") acceptLanguage: string | undefined,
    @RefreshToken() refreshToken: string | undefined,
  ): Promise<AuthResponse> {
    const result = await this.auth.confirmEmailChange(
      user.id,
      dto,
      pickLocale(acceptLanguage),
      refreshToken,
    );
    return result;
  }

  /**
   * Registration confirmation (TASK-53): the 6-digit code from the signup
   * email activates the account. The verify endpoint allows 10/min — the
   * per-user single-code policy plus the 5-wrong-guess burn do the real
   * brute-force work; the headroom keeps one session (a few typos and a
   * success) clear of the limiter.
   */
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post("verify-email")
  @HttpCode(HttpStatus.OK)
  async verifyEmail(
    @CurrentUser() user: AuthUser,
    @Body() dto: VerifyEmailDto,
  ): Promise<{ user: AuthUser }> {
    return this.auth.verifyEmail(user.id, dto);
  }

  /**
   * Registration confirmation (TASK-53), resend — like the email-change
   * request, the call itself sends an email: 3 per hour per IP.
   */
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 3, ttl: 3_600_000 } })
  @Post("verify-email/resend")
  @HttpCode(HttpStatus.OK)
  async resendEmailVerification(
    @CurrentUser() user: AuthUser,
    @Headers("accept-language") acceptLanguage: string | undefined,
  ): Promise<{ expiresAt: number; queued: boolean }> {
    return this.auth.resendEmailVerification(
      user.id,
      pickLocale(acceptLanguage),
    );
  }

  private async tagSession(req: Request, result: AuthResult): Promise<void> {
    await this.auth.tagSession(result.refreshToken, {
      ip: req.ip ?? null,
      userAgent: req.headers["user-agent"] ?? null,
    });
  }

  private withRefreshCookie(res: Response, result: AuthResult): AuthResponse {
    res.cookie(REFRESH_COOKIE, result.refreshToken, {
      ...this.cookieOptions(),
      maxAge: env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    });
    return { accessToken: result.accessToken, user: result.user };
  }

  private cookieOptions(): {
    httpOnly: true;
    sameSite: "strict";
    path: string;
    secure: boolean;
  } {
    return {
      httpOnly: true,
      sameSite: "strict",
      path: "/api/v1/auth",
      secure: cookieSecure(),
    };
  }
}

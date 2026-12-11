import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import type { BoardMember } from "@prisma/client";
import { Role } from "@prisma/client";
import type { AgentSessionDto } from "@janosik/shared";
import type { AuthPrincipal } from "@/auth/auth-principal";
import { CurrentPrincipal, SessionOnlyGuard } from "@/auth/auth-principal";
import type { AuthUser } from "@/auth/auth.types";
import { TokenScope } from "@/auth/token-scope.decorator";
import { CurrentUser } from "@/auth/current-user.decorator";
import { BoardRoles } from "@/common/board-roles.decorator";
import { CurrentMembership } from "@/common/current-membership.decorator";
import {
  hashIdempotentRequest,
  idempotencyActorKey,
  IdempotencyService,
  normalizeIdempotencyKey,
} from "@/common/idempotency.service";
import { MembershipGuard } from "@/common/membership.guard";
import { AgentSessionsService } from "./agent-sessions.service";
import { AgentPauseDto } from "./dto/agent-pause.dto";
import {
  AgentSessionHeartbeatDto,
  CreateAgentSessionDto,
  EndAgentSessionDto,
} from "./dto/agent-session.dto";

/**
 * Agent sessions (TASK-166.1): start/heartbeat/end for a PAT and read-only
 * list/detail for every board member. `MembershipGuard` resolves the board
 * and the optional `X-Agent-Session` header; the service enforces token
 * ownership. Pause/resume endpoints deliberately belong to 166.3.
 */
@Controller("boards/:id/agent-sessions")
@UseGuards(MembershipGuard)
@TokenScope("observer")
export class AgentSessionsController {
  constructor(
    private readonly sessions: AgentSessionsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  async start(
    @Param("id") boardId: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @Body() dto: CreateAgentSessionDto,
    @Headers("idempotency-key") rawKey?: string,
  ): Promise<AgentSessionDto> {
    const outcome = await this.idempotency.run({
      scope: "start_agent_session",
      key: normalizeIdempotencyKey(rawKey),
      actorKey: idempotencyActorKey(user.id, principal),
      requestHash: hashIdempotentRequest({ boardId, ...dto }),
      run: async () => {
        const session = await this.sessions.start(
          boardId,
          user.id,
          principal,
          dto,
        );
        return { body: session, status: 201, resourceId: session.id };
      },
    });
    return outcome.body;
  }

  @Post(":sessionId/heartbeat")
  @HttpCode(HttpStatus.OK)
  heartbeat(
    @Param("id") boardId: string,
    @Param("sessionId") sessionId: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @Body() dto: AgentSessionHeartbeatDto,
  ): Promise<AgentSessionDto> {
    return this.sessions.heartbeat(boardId, sessionId, user.id, principal, dto);
  }

  @Post(":sessionId/end")
  @HttpCode(HttpStatus.OK)
  end(
    @Param("id") boardId: string,
    @Param("sessionId") sessionId: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @CurrentMembership() membership: BoardMember,
    @Body() dto: EndAgentSessionDto,
  ): Promise<AgentSessionDto> {
    return this.sessions.end(
      boardId,
      sessionId,
      user.id,
      principal,
      membership.role,
      dto,
    );
  }

  @Get()
  list(
    @Param("id") boardId: string,
    @Query("active") active?: string,
    @Query("limit") limitRaw?: unknown,
  ): Promise<AgentSessionDto[]> {
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (
      limitRaw !== undefined &&
      (typeof limitRaw !== "string" ||
        !/^\d+$/.test(limitRaw) ||
        limit === undefined ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 101)
    ) {
      throw new BadRequestException("limit must be an integer from 1 to 101");
    }
    return this.sessions.list(
      boardId,
      active === "1" || active === "true",
      limit,
    );
  }

  @Get(":sessionId")
  get(
    @Param("id") boardId: string,
    @Param("sessionId") sessionId: string,
  ): Promise<AgentSessionDto> {
    return this.sessions.get(boardId, sessionId);
  }

  /**
   * TASK-166.3: session-level pause/resume. Human control plane only — a PAT
   * gets `403 pat_forbidden`; a paused PAT cannot clear its own pause.
   */
  @UseGuards(SessionOnlyGuard)
  @BoardRoles(Role.ADMIN)
  @Post(":sessionId/pause")
  @HttpCode(HttpStatus.OK)
  pause(
    @Param("id") boardId: string,
    @Param("sessionId") sessionId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: AgentPauseDto,
  ): Promise<AgentSessionDto> {
    return this.sessions.pauseSession(boardId, sessionId, user.id, dto.reason);
  }

  @UseGuards(SessionOnlyGuard)
  @BoardRoles(Role.ADMIN)
  @Post(":sessionId/resume")
  @HttpCode(HttpStatus.OK)
  resume(
    @Param("id") boardId: string,
    @Param("sessionId") sessionId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: AgentPauseDto,
  ): Promise<AgentSessionDto> {
    return this.sessions.resumeSession(boardId, sessionId, user.id, dto.reason);
  }
}

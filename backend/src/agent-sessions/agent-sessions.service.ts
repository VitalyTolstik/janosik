import { noteEntity, noteFacts } from "@/common/journal-entities";
import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { AgentSession, Prisma } from "@prisma/client";
import { Role } from "@prisma/client";
import {
  AGENT_SESSION_STALE_MS,
  type AgentSessionDto,
  type AgentSessionStatus,
  type BoardAgentPauseDto,
} from "@janosik/shared";
import type { AuthPrincipal } from "@/auth/auth-principal";
import {
  assertAgentCanWriteInTransaction,
  assertAgentTokenCanWriteInTransaction,
} from "@/auth/agent-pause";
import { PrismaService } from "@/common/prisma/prisma.service";
import { BoardWriteService } from "@/common/board-write.service";
import { databaseNow } from "@/common/database-clock";
import { PolicyGate } from "@/common/write-policy";
import { env } from "@/config/env";
import { RealtimeService } from "@/realtime/realtime.service";
import { publishAgentHeartbeat } from "./agent-session-context";
import type {
  AgentSessionHeartbeatDto,
  CreateAgentSessionDto,
  EndAgentSessionDto,
} from "./dto/agent-session.dto";

const NON_TERMINAL = new Set<AgentSessionStatus>([
  "active",
  "idle",
  "waiting_approval",
]);
const TERMINAL = new Set<AgentSessionStatus>([
  "completed",
  "failed",
  "cancelled",
]);
const ALL_STATUSES = new Set<AgentSessionStatus>([
  "active",
  "idle",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
]);

/** Why a session is paused (overlay; the DB stores each level separately). */
export interface PauseContext {
  tokenPaused: boolean;
  /** Non-secret display name used for board attribution. */
  tokenName?: string | null;
  boardPausedAt: Date | null;
}

/**
 * Agent sessions (TASK-166.1): the board-scoped work context of one PAT.
 *
 * A session is an identity/attribution primitive, not an authorization one:
 * it grants no rights beyond the token that owns it. Start/heartbeat/end are
 * deliberately small; pause/resume and kill land in 166.3, approvals in
 * 166.5 and run grouping in 166.7.
 */
@Injectable()
export class AgentSessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardWrite: BoardWriteService,
    private readonly realtime: RealtimeService,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  /** `POST /boards/:id/agent-sessions` — start a session for this PAT. */
  async start(
    boardId: string,
    userId: string,
    principal: AuthPrincipal | undefined,
    dto: CreateAgentSessionDto,
  ): Promise<AgentSessionDto> {
    const token = this.requirePat(principal, "start");
    const { session, board } = await this.boardWrite.run(
      boardId,
      async (tx) => {
        // Revocation and token pause take a row lock on this token. Wait for
        // them before rechecking, in the common board → token lock order.
        const board = await this.activeBoard(tx, boardId);
        await assertAgentCanWriteInTransaction(
          tx,
          boardId,
          principal,
          null,
          false,
        );
        const row = await tx.agentSession.create({
          data: {
            userId,
            apiTokenId: token.apiTokenId,
            boardId,
            name: clean(dto.name),
            clientName: clean(dto.clientName),
            model: clean(dto.model),
            ...(this.policy || env.AGENT_REQUIRE_SESSION
              ? { lastHeartbeatAt: await databaseNow(tx) }
              : {}),
          },
        });
        await tx.activity.create({
          data: {
            boardId,
            type: "agent_session_started",
            actorId: userId,
            actorType: "agent",
            apiTokenId: token.apiTokenId,
            agentSessionId: row.id,
            agentName: token.apiTokenName ?? null,
            details: {
              sessionId: row.id,
              name: row.name,
              clientName: row.clientName,
              model: row.model,
            },
          },
        });
        await this.policy?.direct(tx, {
          operation: "session.start",
          actorId: userId,
          boardId,
          apiTokenId: row.apiTokenId,
          sessionId: row.id,
        });
        return { session: row, board };
      },
      undefined,
      this.policy ? { lockUserId: userId } : undefined,
    );

    this.realtime.publish(boardId, {
      type: "agent",
      op: "started",
      sessionId: session.id,
      at: Date.now(),
    });
    return toAgentSessionDto(
      session,
      {
        tokenPaused: principal?.tokenIdentity?.paused ?? false,
        boardPausedAt: board.agentsPausedAt,
      },
      this.policy || env.AGENT_REQUIRE_SESSION
        ? session.lastHeartbeatAt.getTime()
        : Date.now(),
    );
  }

  /**
   * `POST .../:sessionId/heartbeat` — same token only. Allowed during a pause
   * (pause enforcement is 166.3; the control-plane exception is the ADR
   * contract this endpoint keeps).
   */
  async heartbeat(
    boardId: string,
    sessionId: string,
    userId: string,
    principal: AuthPrincipal | undefined,
    dto: AgentSessionHeartbeatDto,
  ): Promise<AgentSessionDto> {
    const token = this.requirePat(principal, "heartbeat");
    const refresh = async (tx: Prisma.TransactionClient) => {
      if (this.policy) {
        await this.activeBoard(tx, boardId);
        await assertAgentTokenCanWriteInTransaction(tx, principal, "heartbeat");
        // Serialize the stale → fresh decision with concurrent heartbeats,
        // including automatic touches from already committed board writes.
        await tx.$queryRaw`
          SELECT id FROM "AgentSession"
          WHERE id = ${sessionId} AND "boardId" = ${boardId}
            AND "apiTokenId" = ${token.apiTokenId}
          FOR UPDATE
        `;
      }
      const session = await this.loadOwned(
        boardId,
        sessionId,
        userId,
        token.apiTokenId,
        tx,
      );
      if (isTerminal(session)) {
        throw new ForbiddenException({
          message: "Agent session is closed",
          code: "agent_session_closed",
          sessionId,
        });
      }
      if (dto.currentCardId !== undefined && dto.currentCardId !== null) {
        await this.assertCardOnBoard(tx, boardId, dto.currentCardId);
      }
      // Guard the update itself against a concurrent `end`: the row must still
      // be open at write time, not merely when it was read above.
      const now =
        this.policy || env.AGENT_REQUIRE_SESSION
          ? await databaseNow(tx)
          : new Date();
      const previousHeartbeatAt = session.lastHeartbeatAt.getTime();
      const stale =
        now.getTime() - previousHeartbeatAt >= AGENT_SESSION_STALE_MS;
      const [updated] = await tx.agentSession.updateManyAndReturn({
        where: {
          id: session.id,
          endedAt: null,
          status: { notIn: [...TERMINAL] },
        },
        data: {
          lastHeartbeatAt: now,
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(dto.currentCardId !== undefined
            ? { currentCardId: dto.currentCardId || null }
            : {}),
          ...(dto.summary !== undefined ? { summary: dto.summary } : {}),
        },
      });
      if (!updated) {
        throw new ForbiddenException({
          message: "Agent session is closed",
          code: "agent_session_closed",
          sessionId,
        });
      }
      if (stale) {
        await this.policy?.direct(tx, {
          operation: "session.resume",
          reason: "heartbeat",
          actorId: userId,
          sessionOwnerId: userId,
          boardId,
          apiTokenId: updated.apiTokenId,
          sessionId: updated.id,
        });
      } else {
        await this.policy?.direct(tx, {
          operation: "session.heartbeat",
          source: "heartbeat",
          actorId: userId,
          boardId,
          apiTokenId: updated.apiTokenId,
          sessionId: updated.id,
          previousHeartbeatAt,
        });
      }
      return updated;
    };
    const updated = this.policy
      ? await this.boardWrite.run(boardId, refresh, undefined, {
          lockUserId: userId,
        })
      : await refresh(this.prisma);
    await publishAgentHeartbeat(
      this.prisma,
      this.realtime,
      updated.id,
      updated.lastHeartbeatAt,
      updated.lastHeartbeatPublishedAt,
    );
    // Return the update snapshot even if a concurrent end has since committed.
    return this.toDto(updated, this.tokenPauseContext(principal));
  }

  /**
   * `POST .../:sessionId/end` — same token, or a board ADMIN browser session.
   * Idempotent: a repeated end returns the stored terminal state. Claims held
   * by this session are released in the same board transaction.
   * Ending and pausing are safety controls and must work at any quota.
   */
  async end(
    boardId: string,
    sessionId: string,
    userId: string,
    principal: AuthPrincipal | undefined,
    boardRole: Role,
    dto: EndAgentSessionDto,
  ): Promise<AgentSessionDto> {
    const session = await this.loadOnBoard(boardId, sessionId);
    const byToken =
      principal?.via === "pat" &&
      principal.apiTokenId === session.apiTokenId &&
      userId === session.userId;
    const byAdmin = principal?.via === "jwt" && boardRole === Role.ADMIN;
    if (!byToken && !byAdmin) {
      throw new ForbiddenException({
        message: "Agent session does not belong to this token and board",
        code: "agent_session_invalid",
        sessionId,
      });
    }

    if (isTerminal(session)) {
      return this.toDto(session, this.tokenPauseContext(principal));
    }

    const status = dto.status ?? "completed";
    const endedAt = new Date();
    const result = await this.boardWrite.run(boardId, async (tx) => {
      // The conditional update is the serialization point: exactly one
      // concurrent end wins, the loser re-reads the stored state and writes
      // no second activity row or SSE frame.
      const changed = await tx.agentSession.updateMany({
        where: { id: session.id, endedAt: null },
        data: {
          status,
          endedAt,
          endReason: status,
          ...(dto.summary !== undefined ? { summary: dto.summary } : {}),
        },
      });
      const row = await tx.agentSession.findUniqueOrThrow({
        where: { id: session.id },
      });
      if (changed.count === 0) {
        return { row, changed: false, cancelledApprovals: [] };
      }
      // §9.4: ending a session releases the claims it owns. Legacy claims
      // without a session id keep their lease until it expires.
      const claimed = await tx.card.findMany({
        where: { claimedBySessionId: session.id, column: { boardId } },
        select: { id: true },
      });
      if (claimed.length > 0) {
        await tx.card.updateMany({
          where: { id: { in: claimed.map((card) => card.id) } },
          data: {
            claimedBy: null,
            claimedByTokenId: null,
            claimedBySessionId: null,
            leaseUntil: null,
          },
        });
      }
      const cancelledApprovals = await tx.approvalRequest.updateManyAndReturn({
        where: {
          boardId,
          agentSessionId: session.id,
          status: { in: ["pending", "approved"] },
          expiresAt: { gt: endedAt },
        },
        data: { status: "cancelled", decidedAt: endedAt, decidedBy: userId },
        select: { id: true, cardId: true },
      });
      await tx.activity.create({
        data: {
          boardId,
          type: "agent_session_ended",
          actorId: userId,
          actorType: byToken ? "agent" : "human",
          ...(byToken
            ? {
                apiTokenId: principal?.apiTokenId ?? null,
                agentSessionId: session.id,
                agentName: principal?.apiTokenName ?? null,
              }
            : {}),
          details: {
            sessionId: session.id,
            status: row.status,
            releasedClaims: claimed.length,
          },
        },
      });
      return { row, changed: true, cancelledApprovals };
    });

    if (result.changed) {
      for (const approval of result.cancelledApprovals) {
        this.realtime.publish(boardId, {
          type: "approval",
          approvalId: approval.id,
          status: "cancelled",
          ...(approval.cardId !== null ? { cardId: approval.cardId } : {}),
          at: endedAt.getTime(),
        });
      }
      this.realtime.publish(boardId, {
        type: "agent",
        op: "ended",
        sessionId: result.row.id,
        at: endedAt.getTime(),
      });
    }
    for (const approval of result.cancelledApprovals)
      noteEntity("approval", approval.id, "target", boardId);
    noteFacts({
      change: result.changed ? "updated" : "unchanged",
      affected: result.cancelledApprovals.length,
    });
    return this.toDto(result.row, this.tokenPauseContext(principal));
  }

  /**
   * `POST /boards/:id/agent-sessions/:sessionId/pause` (TASK-166.3) —
   * session-only board ADMIN. Pausing only stops writes attributed to this
   * session; it does not release the claims the session holds.
   */
  async pauseSession(
    boardId: string,
    sessionId: string,
    actorId: string,
    reason: string | undefined,
  ): Promise<AgentSessionDto> {
    const session = await this.loadOnBoard(boardId, sessionId);
    if (isTerminal(session)) {
      throw new ForbiddenException({
        message: "Agent session is closed",
        code: "agent_session_closed",
        sessionId,
      });
    }
    const now = new Date();
    const result = await this.boardWrite.run(boardId, async (tx) => {
      const current = await tx.agentSession.findUniqueOrThrow({
        where: { id: session.id },
      });
      if (isTerminal(current)) {
        throw new ForbiddenException({
          message: "Agent session is closed",
          code: "agent_session_closed",
          sessionId,
        });
      }
      if (current.pausedAt !== null) {
        return { row: current, changed: false };
      }
      const row = await tx.agentSession.update({
        where: { id: session.id },
        data: {
          pausedAt: now,
          pausedBy: actorId,
          pausedReason: clean(reason),
        },
      });
      await tx.activity.create({
        data: {
          boardId,
          type: "agent_session_paused",
          actorId,
          actorType: "human",
          details: {
            sessionId: session.id,
            reason: row.pausedReason,
            pausedAt: now.getTime(),
          },
        },
      });
      return { row, changed: true };
    });
    if (result.changed) {
      this.realtime.publish(boardId, {
        type: "agent",
        op: "paused",
        sessionId: result.row.id,
        scope: "session",
        at: now.getTime(),
      });
    }
    return this.toDto(
      result.row,
      await this.tokenPauseContextById(session.apiTokenId),
    );
  }

  /** `POST /boards/:id/agent-sessions/:sessionId/resume` — session only. */
  async resumeSession(
    boardId: string,
    sessionId: string,
    actorId: string,
    reason: string | undefined,
  ): Promise<AgentSessionDto> {
    const session = await this.loadOnBoard(boardId, sessionId);
    if (isTerminal(session)) {
      throw new ForbiddenException({
        message: "Agent session is closed",
        code: "agent_session_closed",
        sessionId,
      });
    }
    const result = await this.boardWrite.run(
      boardId,
      async (tx) => {
        if (this.policy) {
          await this.activeBoard(tx, boardId);
          // Token revocation closes the session without the board advisory lock.
          await tx.$queryRaw`SELECT id FROM "AgentSession" WHERE id = ${session.id} FOR UPDATE`;
        }
        const current = await tx.agentSession.findUniqueOrThrow({
          where: { id: session.id },
        });
        if (isTerminal(current)) {
          throw new ForbiddenException({
            message: "Agent session is closed",
            code: "agent_session_closed",
            sessionId,
          });
        }
        if (current.pausedAt === null) {
          return { row: current, changed: false };
        }
        const row = await tx.agentSession.update({
          where: { id: session.id },
          data: { pausedAt: null, pausedBy: null, pausedReason: null },
        });
        await tx.activity.create({
          data: {
            boardId,
            type: "agent_session_resumed",
            actorId,
            actorType: "human",
            details: {
              sessionId: session.id,
              reason: clean(reason),
              resumedAt: Date.now(),
            },
          },
        });
        await this.policy?.direct(tx, {
          operation: "session.resume",
          reason: "explicit",
          actorId,
          sessionOwnerId: row.userId,
          boardId,
          apiTokenId: row.apiTokenId,
          sessionId: row.id,
        });
        return { row, changed: true };
      },
      undefined,
      this.policy ? { lockUserIds: [actorId, session.userId] } : undefined,
    );
    if (result.changed) {
      this.realtime.publish(boardId, {
        type: "agent",
        op: "resumed",
        sessionId: result.row.id,
        scope: "session",
        at: Date.now(),
      });
    }
    return this.toDto(
      result.row,
      await this.tokenPauseContextById(session.apiTokenId),
    );
  }

  /**
   * `POST /boards/:id/agents/pause` — session-only board ADMIN. Every PAT on
   * the board is blocked; the pause stamp lives on the board and is not
   * exported. Claims are untouched.
   */
  async pauseBoard(
    boardId: string,
    actorId: string,
    reason: string | undefined,
  ): Promise<BoardAgentPauseDto> {
    const board = await this.prisma.board.findFirst({
      where: { id: boardId, deletedAt: null },
      select: { id: true },
    });
    if (!board) throw new NotFoundException("Board not found");
    const now = new Date();
    const result = await this.boardWrite.run(boardId, async (tx) => {
      const current = await tx.board.findUniqueOrThrow({
        where: { id: boardId },
        select: {
          agentsPausedAt: true,
          agentsPausedBy: true,
          agentsPauseReason: true,
        },
      });
      if (current.agentsPausedAt !== null) {
        return { row: current, changed: false };
      }
      const updated = await tx.board.update({
        where: { id: boardId },
        data: {
          agentsPausedAt: now,
          agentsPausedBy: actorId,
          agentsPauseReason: clean(reason),
        },
        select: {
          agentsPausedAt: true,
          agentsPausedBy: true,
          agentsPauseReason: true,
        },
      });
      await tx.activity.create({
        data: {
          boardId,
          type: "agents_paused",
          actorId,
          actorType: "human",
          details: {
            reason: updated.agentsPauseReason,
            pausedAt: now.getTime(),
          },
        },
      });
      return { row: updated, changed: true };
    });
    if (result.changed) {
      this.realtime.publish(boardId, {
        type: "agent",
        op: "paused",
        scope: "board",
        at: now.getTime(),
      });
    }
    noteFacts({
      scope: "board",
      change: result.changed ? "updated" : "unchanged",
    });
    return toBoardPauseDto(boardId, result.row);
  }

  /** `POST /boards/:id/agents/resume` — session-only board ADMIN. */
  async resumeBoard(
    boardId: string,
    actorId: string,
    reason: string | undefined,
  ): Promise<BoardAgentPauseDto> {
    const board = await this.prisma.board.findFirst({
      where: { id: boardId, deletedAt: null },
      select: { id: true },
    });
    if (!board) throw new NotFoundException("Board not found");
    const result = await this.boardWrite.run(boardId, async (tx) => {
      const current = await tx.board.findUniqueOrThrow({
        where: { id: boardId },
        select: {
          agentsPausedAt: true,
          agentsPausedBy: true,
          agentsPauseReason: true,
        },
      });
      if (current.agentsPausedAt === null)
        return { row: current, changed: false };
      const updated = await tx.board.update({
        where: { id: boardId },
        data: {
          agentsPausedAt: null,
          agentsPausedBy: null,
          agentsPauseReason: null,
        },
        select: {
          agentsPausedAt: true,
          agentsPausedBy: true,
          agentsPauseReason: true,
        },
      });
      await tx.activity.create({
        data: {
          boardId,
          type: "agents_resumed",
          actorId,
          actorType: "human",
          details: { reason: clean(reason), resumedAt: Date.now() },
        },
      });
      await this.policy?.direct(tx, {
        operation: "session.resumeScope",
        actorId,
        scope: "board",
        boardId,
      });
      return { row: updated, changed: true };
    });
    if (result.changed) {
      this.realtime.publish(boardId, {
        type: "agent",
        op: "resumed",
        scope: "board",
        at: Date.now(),
      });
    }
    noteFacts({
      scope: "board",
      change: result.changed ? "updated" : "unchanged",
    });
    return toBoardPauseDto(boardId, result.row);
  }

  /** `GET /boards/:id/agent-sessions?active=1` — any board member. */
  async list(
    boardId: string,
    active = false,
    limit?: number,
  ): Promise<AgentSessionDto[]> {
    const board = await this.prisma.board.findFirst({
      where: { id: boardId, deletedAt: null },
      select: { id: true, agentsPausedAt: true },
    });
    if (!board) throw new NotFoundException("Board not found");
    const rows = await this.prisma.agentSession.findMany({
      where: {
        boardId,
        ...(active ? { status: { in: [...NON_TERMINAL] } } : {}),
      },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      ...(limit !== undefined ? { take: limit } : {}),
    });
    const [tokens, cards] = await Promise.all([
      this.tokenPauseContexts(rows.map((row) => row.apiTokenId)),
      this.sessionCardContexts(boardId, rows),
    ]);
    const now = await this.sessionNow();
    return rows.map((row) => ({
      ...toAgentSessionDto(
        row,
        {
          ...(tokens.get(row.apiTokenId) ?? {
            tokenPaused: false,
            tokenName: null,
          }),
          boardPausedAt: board.agentsPausedAt,
        },
        now,
      ),
      ...(row.currentCardId === null ? {} : cards.get(row.currentCardId)),
    }));
  }

  /** GET /boards/:id/agent-sessions/:sessionId — any board member. */
  async get(boardId: string, sessionId: string): Promise<AgentSessionDto> {
    const session = await this.loadOnBoard(boardId, sessionId);
    const [token, cards] = await Promise.all([
      this.tokenPauseContextById(session.apiTokenId),
      this.sessionCardContexts(boardId, [session]),
    ]);
    return {
      ...(await this.toDto(session, token)),
      ...(session.currentCardId === null
        ? {}
        : cards.get(session.currentCardId)),
    };
  }

  private async sessionCardContexts(
    boardId: string,
    sessions: readonly Pick<AgentSession, "currentCardId">[],
  ): Promise<Map<string, Pick<AgentSessionDto, "cardTitle" | "cardIssueKey">>> {
    const ids = [
      ...new Set(
        sessions.flatMap(({ currentCardId }) =>
          currentCardId === null ? [] : [currentCardId],
        ),
      ),
    ];
    if (ids.length === 0) return new Map();
    const cards = await this.prisma.card.findMany({
      where: { id: { in: ids }, deletedAt: null, column: { boardId } },
      select: { id: true, title: true, issueKey: true },
    });
    return new Map(
      cards.map(({ id, title, issueKey }) => [
        id,
        {
          cardTitle: title,
          ...(issueKey === null ? {} : { cardIssueKey: issueKey }),
        },
      ]),
    );
  }

  private async activeBoard(tx: Prisma.TransactionClient, boardId: string) {
    const board = await tx.board.findFirst({
      where: { id: boardId, deletedAt: null },
      select: { id: true, agentsPausedAt: true },
    });
    if (!board) throw new NotFoundException("Board not found");
    return board;
  }

  private async loadOnBoard(
    boardId: string,
    sessionId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<AgentSession> {
    const session = await tx.agentSession.findUnique({
      where: { id: sessionId },
    });
    if (!session) {
      throw new NotFoundException("Agent session not found");
    }
    if (session.boardId !== boardId) {
      throw new ForbiddenException({
        message: "Agent session does not belong to this token and board",
        code: "agent_session_invalid",
        sessionId,
      });
    }
    noteEntity("session", session.id, "target", boardId);
    noteEntity("token", session.apiTokenId, "parent", boardId);
    noteEntity("card", session.currentCardId, "source", boardId);
    noteFacts({ scope: "session", paused: !!session.pausedAt });
    return session;
  }

  private async loadOwned(
    boardId: string,
    sessionId: string,
    userId: string,
    apiTokenId: string,
    tx: Prisma.TransactionClient,
  ): Promise<AgentSession> {
    const session = await this.loadOnBoard(boardId, sessionId, tx);
    if (session.userId !== userId || session.apiTokenId !== apiTokenId) {
      throw new ForbiddenException({
        message: "Agent session does not belong to this token and board",
        code: "agent_session_invalid",
        sessionId,
      });
    }
    return session;
  }

  private async assertCardOnBoard(
    tx: Prisma.TransactionClient,
    boardId: string,
    cardId: string,
  ): Promise<void> {
    const card = await tx.card.findFirst({
      where: { id: cardId, deletedAt: null, column: { boardId } },
      select: { id: true },
    });
    if (!card) {
      throw new NotFoundException("Card not found on this board");
    }
    noteEntity("card", cardId, "destination", boardId);
  }

  private requirePat(
    principal: AuthPrincipal | undefined,
    endpoint: "start" | "heartbeat",
  ): {
    apiTokenId: string;
    apiTokenName?: string;
  } {
    if (principal?.via !== "pat" || principal.apiTokenId === undefined) {
      throw new ForbiddenException({
        message: "Agent sessions are available to personal API tokens",
        code: "pat_required",
        endpoint,
      });
    }
    return {
      apiTokenId: principal.apiTokenId,
      apiTokenName: principal.apiTokenName,
    };
  }

  private tokenPauseContext(
    principal: AuthPrincipal | undefined,
  ): PauseContext {
    return {
      tokenPaused: principal?.tokenIdentity?.paused ?? false,
      tokenName: principal?.apiTokenName ?? null,
      boardPausedAt: null,
    };
  }

  private async tokenPauseContextById(
    apiTokenId: string,
  ): Promise<PauseContext> {
    const token = await this.prisma.apiToken.findUnique({
      where: { id: apiTokenId },
      select: {
        name: true,
        individualPausedAt: true,
        stopAllPausedAt: true,
      },
    });
    return {
      tokenPaused:
        token !== null &&
        (token.individualPausedAt !== null || token.stopAllPausedAt !== null),
      tokenName: token?.name ?? null,
      boardPausedAt: null,
    };
  }

  private async tokenPauseContexts(
    apiTokenIds: string[],
  ): Promise<Map<string, PauseContext>> {
    const unique = [...new Set(apiTokenIds)];
    if (unique.length === 0) return new Map();
    const tokens = await this.prisma.apiToken.findMany({
      where: { id: { in: unique } },
      select: {
        id: true,
        name: true,
        individualPausedAt: true,
        stopAllPausedAt: true,
      },
    });
    return new Map(
      tokens.map((token) => [
        token.id,
        {
          tokenPaused:
            token.individualPausedAt !== null || token.stopAllPausedAt !== null,
          tokenName: token.name,
          boardPausedAt: null,
        },
      ]),
    );
  }

  private async sessionNow(): Promise<number> {
    return this.policy || env.AGENT_REQUIRE_SESSION
      ? (await databaseNow(this.prisma)).getTime()
      : Date.now();
  }

  /** The full DTO also needs the board pause overlay. */
  private async toDto(
    session: AgentSession,
    token: PauseContext,
  ): Promise<AgentSessionDto> {
    const board = await this.prisma.board.findUnique({
      where: { id: session.boardId },
      select: { agentsPausedAt: true },
    });
    return toAgentSessionDto(
      session,
      {
        tokenPaused: token.tokenPaused,
        boardPausedAt: board?.agentsPausedAt ?? null,
      },
      await this.sessionNow(),
    );
  }
}

/** Pure projection so the stale/pause contract is unit-testable. */
export function toAgentSessionDto(
  row: AgentSession,
  pause: PauseContext,
  now: number,
): AgentSessionDto {
  const status = isAgentSessionStatus(row.status) ? row.status : "active";
  const terminal = TERMINAL.has(status);
  const sessionPaused = !terminal && row.pausedAt !== null;
  const paused =
    !terminal &&
    (pause.tokenPaused || pause.boardPausedAt !== null || sessionPaused);
  return {
    id: row.id,
    userId: row.userId,
    apiTokenId: row.apiTokenId,
    tokenName: pause.tokenName ?? null,
    boardId: row.boardId,
    name: row.name,
    clientName: row.clientName,
    model: row.model,
    status,
    currentCardId: row.currentCardId,
    currentRunId: row.currentRunId,
    startedAt: row.startedAt.getTime(),
    lastHeartbeatAt: row.lastHeartbeatAt.getTime(),
    stale:
      !terminal &&
      now - row.lastHeartbeatAt.getTime() >= AGENT_SESSION_STALE_MS,
    paused,
    pausedAt: terminal ? null : (row.pausedAt?.getTime() ?? null),
    pausedBy: terminal ? null : row.pausedBy,
    pausedReason: terminal ? null : row.pausedReason,
    pauseScope: terminal
      ? null
      : pause.tokenPaused
        ? "token"
        : pause.boardPausedAt !== null
          ? "board"
          : sessionPaused
            ? "session"
            : null,
    endedAt: row.endedAt?.getTime() ?? null,
    endReason: row.endReason,
    summary: row.summary,
  };
}

function isTerminal(row: AgentSession): boolean {
  return row.endedAt !== null || TERMINAL.has(row.status as AgentSessionStatus);
}

function isAgentSessionStatus(value: string): value is AgentSessionStatus {
  return ALL_STATUSES.has(value as AgentSessionStatus);
}

function clean(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

function toBoardPauseDto(
  boardId: string,
  row: {
    agentsPausedAt: Date | null;
    agentsPausedBy: string | null;
    agentsPauseReason: string | null;
  },
): BoardAgentPauseDto {
  return {
    scope: "board",
    boardId,
    paused: row.agentsPausedAt !== null,
    pausedAt: row.agentsPausedAt?.getTime() ?? null,
    pausedBy: row.agentsPausedBy,
    reason: row.agentsPauseReason,
  };
}

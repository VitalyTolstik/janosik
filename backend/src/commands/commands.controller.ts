import { commandRef, noteEntity, noteFacts } from "@/common/journal-entities";
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { type BoardMember, Role } from "@prisma/client";
import {
  isBoardActionType,
  type CommandBatchResponse,
  type CommandResponse,
} from "@janosik/shared";
import type { AuthUser } from "@/auth/auth.types";
import type { AgentSessionContext, AuthPrincipal } from "@/auth/auth-principal";
import {
  actorTypeOf,
  CurrentAgentSession,
  CurrentPrincipal,
} from "@/auth/auth-principal";
import { requestAttribution } from "@/auth/request-attribution";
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
import {
  commandContext,
  commandResult,
  markRequestLog,
} from "@/common/request-log";
import { env } from "@/config/env";
import { sseHardLimitBytes } from "@/realtime/sse-frames";
import { CommandsService } from "./commands.service";
import { CreateCommandBatchDto } from "./dto/create-command-batch.dto";
import { CreateCommandDto } from "./dto/create-command.dto";
import { parseSince } from "./parse-since";

function commandLogAction(type: unknown, fallback: string): string {
  return typeof type === "string" && isBoardActionType(type)
    ? type.toLowerCase()
    : fallback;
}

/** Response header of a delta that must not be trusted (B-3). */
export const DELTA_RESYNC_HEADER = "X-Delta-Resync";

/**
 * Command transport (§7.4): `POST /boards/:id/commands` applies a reducer
 * action; `GET .../commands?since=` is the delta catch-up after an SSE gap.
 *
 * `MembershipGuard` resolves the board and enforces roles: mutations are
 * ADMIN/MEMBER only (VIEWER reads), while the delta feed is readable by any
 * member, VIEWER included.
 */
@Controller("boards/:id/commands")
export class CommandsController {
  constructor(
    private readonly commands: CommandsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @UseGuards(MembershipGuard)
  @BoardRoles(Role.ADMIN, Role.MEMBER)
  @Post()
  @HttpCode(HttpStatus.OK)
  async create(
    @Param("id") id: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @CurrentAgentSession() session: AgentSessionContext | undefined,
    @CurrentMembership() membership: BoardMember,
    @Headers("x-approval-id") approvalId: string | undefined,
    @Body() dto: CreateCommandDto,
    @Headers("idempotency-key") rawKey?: string,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<CommandResponse> {
    markRequestLog(res, {
      context: commandContext(dto.action.cardId, dto.ifMatchVersions),
      commandId: dto.commandId,
      action: commandLogAction(dto.action.type, "commands.create"),
    });
    const apply = async (): Promise<CommandResponse> => {
      const response = await this.commands.apply(id, user.id, dto, {
        actorType: actorTypeOf(principal),
        actorRole: membership.role,
        attribution: requestAttribution(principal, session?.id),
        principal,
        ...(approvalId !== undefined ? { approvalId } : {}),
      });
      if (dto.action.type === "DUPLICATE_CARD") {
        // A REST replay bypasses apply(). Its transport ID is not evidence
        // of a persisted command. Only attest to the ID accepted by apply.
        res?.setHeader("X-Journal-Command", commandRef(dto.commandId));
      }
      commandResult(res, dto.action.cardId ?? dto.action.newCardId, response);
      // TASK-166.7/166.10: the structured request log attributes an operation
      // to its run from this response header; no run means no header.
      if (response.runId !== undefined && response.runId !== null) {
        res?.setHeader("X-Run-Id", response.runId);
      }
      return response;
    };
    // Commands are already idempotent through `commandId`; the ADR's
    // `duplicate_card` operation additionally accepts the REST-level
    // `Idempotency-Key` so an agent can retry a whole tool call.
    if (dto.action.type !== "DUPLICATE_CARD") return apply();
    const action = dto.action;
    const outcome = await this.idempotency.run({
      scope: "duplicate_card",
      key: normalizeIdempotencyKey(rawKey),
      actorKey: idempotencyActorKey(user.id, principal),
      // `at` and `commandId` are transport stamps, not intent: an honest
      // retry may carry a later clock and still must replay.
      requestHash: hashIdempotentRequest({
        boardId: id,
        type: action.type,
        cardId: action.cardId,
        newCardId: action.newCardId,
        title: action.title,
      }),
      run: async () => {
        const response = await apply();
        return {
          body: response,
          status: 200,
          resourceId:
            typeof dto.action.newCardId === "string"
              ? dto.action.newCardId
              : null,
        };
      },
    });
    if (outcome.replayed) {
      // A refused attempt retains its command ID for diagnostics. A successful
      // REST replay, however, must never claim to have applied the retry ID.
      markRequestLog(res, { commandId: undefined });
      // The REST key covers both card IDs, but not commandId or timestamps.
      // A reducer no-op returns no version for a new card.
      noteFacts({ change: "replayed" });
      const copy = outcome.resourceId;
      if (
        copy &&
        copy === action.newCardId &&
        Number.isSafeInteger(outcome.body.versions?.["card:" + copy])
      ) {
        noteEntity("card", action.cardId, "source", id);
        noteEntity("card", copy, "target", id);
      }
      commandResult(res, action.cardId, outcome.body);
    }
    return outcome.body;
  }

  /**
   * Apply several commands in one transaction (TASK-160): one board lock and
   * one aggregate load for the whole batch, so an agent's multi-step edit
   * (create a card, then set its fields) is one round-trip instead of one per
   * command. All-or-nothing — any command's failure rolls the batch back.
   */
  @UseGuards(MembershipGuard)
  @BoardRoles(Role.ADMIN, Role.MEMBER)
  @Post("batch")
  @HttpCode(HttpStatus.OK)
  async batch(
    @Param("id") id: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @CurrentAgentSession() session: AgentSessionContext | undefined,
    @CurrentMembership() membership: BoardMember,
    @Headers("x-approval-id") approvalId: string | undefined,
    @Body() dto: CreateCommandBatchDto,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<CommandBatchResponse> {
    const single = dto.commands.length === 1 ? dto.commands[0] : undefined;
    markRequestLog(res, {
      context: {
        batchSize: dto.commands.length,
        ...commandContext(single?.action.cardId, single?.ifMatchVersions),
      },
      commandId: single?.commandId,
      action: commandLogAction(single?.action.type, "commands.batch"),
    });
    const results = await this.commands.applyBatch(id, user.id, dto.commands, {
      actorType: actorTypeOf(principal),
      actorRole: membership.role,
      attribution: requestAttribution(principal, session?.id),
      principal,
      // TASK-166.7: a PAT batch always creates one board-scoped run. A browser
      // batch stays outside the run log (D16) and keeps its local undo.
      ...(principal?.via === "pat"
        ? {
            run: {
              kind: "batch" as const,
              ...(dto.clientRunId !== undefined
                ? { clientRunId: dto.clientRunId }
                : {}),
            },
          }
        : {}),
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
    if (results.runId !== null) {
      // TASK-166.7/166.10: see the single-command path; a human batch has no
      // run and therefore no header.
      res?.setHeader("X-Run-Id", results.runId);
    }
    return { runId: results.runId, results: results.results };
  }

  /**
   * The delta since `?since=`. B-3: when the gap cannot be replayed (the
   * page hit its cap, or the baseline was trimmed from the log) the answer
   * carries `X-Delta-Resync: 1` and an empty body — the client must re-read
   * the board (`GET /boards/:id` + `X-Board-Seq`) instead of applying a
   * partial history.
   */
  @UseGuards(MembershipGuard)
  @Get()
  async list(
    @Param("id") id: string,
    @Res() res: Response,
    @Query("since") since?: string,
    @Query("runId") runId?: string,
    @Query("apiTokenId") apiTokenId?: string,
    @Query("agentSessionId") agentSessionId?: string,
  ): Promise<void> {
    const delta = await this.commands.deltaSince(
      id,
      parseSince(since),
      undefined,
      {
        ...(runId !== undefined && runId !== "" ? { runId } : {}),
        ...(apiTokenId !== undefined && apiTokenId !== ""
          ? { apiTokenId }
          : {}),
        ...(agentSessionId !== undefined && agentSessionId !== ""
          ? { agentSessionId }
          : {}),
      },
      undefined,
      // REST delta catch-up shares the SSE hard guard and global budget; a
      // too-large page answers the resync header instead of loading rows.
      sseHardLimitBytes(env.SSE_MAX_BUFFER_BYTES),
    );
    if (delta.resync) {
      res.setHeader(DELTA_RESYNC_HEADER, "1");
      res.json([]);
      delta.release?.();
      return;
    }
    // JSON.stringify runs inside `res.json`; keep the catch-up reservation
    // (and its transient entries) alive until that synchronous serialization
    // finished, then release it.
    res.json(delta.entries);
    delta.release?.();
  }
}

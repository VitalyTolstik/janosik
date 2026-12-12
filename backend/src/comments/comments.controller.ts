import { noteFacts } from "@/common/journal-entities";
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import type {
  CommentDto,
  CommentPage,
  CommentRevisionPage,
} from "@janosik/shared";
import type { AuthUser } from "@/auth/auth.types";
import type { AgentSessionContext, AuthPrincipal } from "@/auth/auth-principal";
import { CurrentAgentSession, CurrentPrincipal } from "@/auth/auth-principal";
import { requestAttribution } from "@/auth/request-attribution";
import { CurrentUser } from "@/auth/current-user.decorator";
import { BoardRoles } from "@/common/board-roles.decorator";
import { CardAccessGuard } from "@/common/card-access.guard";
import { CurrentMembership } from "@/common/current-membership.decorator";
import type { BoardMember } from "@prisma/client";
import {
  hashIdempotentRequest,
  idempotencyActorKey,
  IdempotencyService,
  normalizeIdempotencyKey,
} from "@/common/idempotency.service";
import { CommentRevisionsService } from "./comment-revisions.service";
import { CommentsService } from "./comments.service";
import { CreateCommentDto } from "./dto/create-comment.dto";
import { UpdateCommentDto } from "./dto/update-comment.dto";

/**
 * Card comments (§7.4, TASK-28): write/read/edit/delete. `CardAccessGuard`
 * resolves the card's board and enforces membership; writing is
 * ADMIN/MEMBER (VIEWER reads), editing and deletion belong to the author.
 */
@Controller()
export class CommentsController {
  constructor(
    private readonly comments: CommentsService,
    private readonly revisionsService: CommentRevisionsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @UseGuards(CardAccessGuard)
  @Get(["cards/:cardId/board-context", "comments/:commentId/board-context"])
  boardContext(@CurrentMembership() membership: BoardMember): {
    boardId: string;
  } {
    return { boardId: membership.boardId };
  }

  @UseGuards(CardAccessGuard)
  @BoardRoles(Role.ADMIN, Role.MEMBER)
  @Post("cards/:cardId/comments")
  async create(
    @Param("cardId") cardId: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @CurrentAgentSession() session: AgentSessionContext | undefined,
    @Body() dto: CreateCommentDto,
    @Headers("idempotency-key") rawKey?: string,
  ): Promise<CommentDto> {
    const outcome = await this.idempotency.run({
      scope: "add_comment",
      key: normalizeIdempotencyKey(rawKey),
      actorKey: idempotencyActorKey(user.id, principal),
      // `commandId` is the comment-transport idempotency key; the REST-level
      // key identifies the same intent even if a retry mints a new commandId.
      requestHash: hashIdempotentRequest({
        cardId,
        text: dto.text,
        kind: dto.kind,
      }),
      run: async () => {
        const comment = await this.comments.create(
          cardId,
          user.id,
          dto,
          requestAttribution(principal, session?.id),
          principal,
        );
        return { body: comment, status: 201, resourceId: comment.id };
      },
    });
    noteFacts({
      commentKind: outcome.body.kind,
      ...(outcome.replayed ? { change: "replayed" as const } : {}),
    });
    return outcome.body;
  }

  @UseGuards(CardAccessGuard)
  @Get("cards/:cardId/comments")
  list(
    @Param("cardId") cardId: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
    @Query("kind") kind?: string,
  ): Promise<CommentPage> {
    return this.comments.list(cardId, cursor, limit, kind);
  }

  /**
   * Read-only edit history (TASK-185.3, §3.3). Every accepted discussion
   * reader gets it: board `ADMIN`, `MEMBER` and an active `VIEWER`; the guard
   * rejects non-members and expired memberships. Writing stays author-only
   * through `PATCH /comments/:commentId`.
   */
  @UseGuards(CardAccessGuard)
  @Get([
    "comments/:commentId/revisions",
    "cards/:cardId/comments/:commentId/revisions",
  ])
  revisions(
    @Param("commentId") commentId: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
    @Param("cardId") cardId?: string,
  ): Promise<CommentRevisionPage> {
    return this.revisionsService.list(commentId, cursor, limit, cardId);
  }

  @UseGuards(CardAccessGuard)
  @BoardRoles(Role.ADMIN, Role.MEMBER)
  @Patch("comments/:commentId")
  async update(
    @Param("commentId") commentId: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @CurrentAgentSession() session: AgentSessionContext | undefined,
    @Body() dto: UpdateCommentDto,
  ): Promise<CommentDto> {
    return this.comments.update(
      commentId,
      user.id,
      dto,
      requestAttribution(principal, session?.id),
      principal,
    );
  }

  @UseGuards(CardAccessGuard)
  @BoardRoles(Role.ADMIN, Role.MEMBER)
  @Delete("comments/:commentId")
  @HttpCode(HttpStatus.OK)
  async remove(
    @Param("commentId") commentId: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @CurrentAgentSession() session: AgentSessionContext | undefined,
  ): Promise<{ status: "ok" }> {
    await this.comments.remove(
      commentId,
      user.id,
      requestAttribution(principal, session?.id),
      principal,
    );
    return { status: "ok" };
  }
}

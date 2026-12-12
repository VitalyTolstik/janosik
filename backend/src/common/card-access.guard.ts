import {
  ConflictException,
  Injectable,
  type ExecutionContext,
} from "@nestjs/common";
import { noteEntity } from "./journal-entities";
import { Reflector } from "@nestjs/core";
import { ApiTokenService } from "@/auth/api-token.service";
import { isWriteMethod } from "@/auth/agent-pause";
import type { AuthUser } from "@/auth/auth.types";
import { HotPathCacheService } from "@/common/hot-path-cache.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { ARCHIVED_BOARD_MESSAGE } from "./archived-board";
import { GuardedRequest, MembershipGuard } from "./membership.guard";

/**
 * Board access for card-scoped and comment-scoped routes (TASK-28).
 *
 * Cards and comments do not carry a board id in the URL, so this guard
 * resolves the owning board first (`cardId` → card → column → board,
 * `commentId` → comment → card → …) and then runs the same membership,
 * expiry and `@BoardRoles()` checks as `MembershipGuard`. Unknown or
 * soft-deleted entities answer 404 without leaking board existence.
 */
@Injectable()
export class CardAccessGuard extends MembershipGuard {
  private readonly parentCard = new WeakMap<GuardedRequest, string>();
  constructor(
    reflector: Reflector,
    prisma: PrismaService,
    apiTokens: ApiTokenService,
    hotPathCache: HotPathCacheService,
  ) {
    super(reflector, prisma, apiTokens, hotPathCache);
  }

  /**
   * Card-scoped writes (comments, comment edits/deletes, attachment uploads
   * and deletes) bypass the command path. The board lock serializes them but
   * does not know about the archive; refuse them here, after membership and
   * role checks so the answer does not leak the board to an outsider. Reads
   * stay open: an archived card is still a readable view.
   */
  protected override async enforceMembership(
    context: ExecutionContext,
    request: GuardedRequest,
    user: AuthUser,
    boardId: string,
  ): Promise<boolean> {
    const allowed = await super.enforceMembership(
      context,
      request,
      user,
      boardId,
    );
    if (!allowed) return false;
    noteEntity(
      "card",
      this.parentCard.get(request) ?? request.params?.cardId,
      request.params?.cardId ? "target" : "parent",
      boardId,
    );
    // A card-scoped revisions URL still has to verify that the comment
    // belongs to that card. Only the single-ID routes resolved it here.
    if (!request.params?.cardId) {
      noteEntity("comment", request.params?.commentId, "target", boardId);
      noteEntity("attachment", request.params?.attachmentId, "target", boardId);
    }
    if (!isWriteMethod(request.method)) return true;
    const board = await this.prisma.board.findFirst({
      where: { id: boardId, deletedAt: null },
      select: { archivedAt: true },
    });
    if (board?.archivedAt != null) {
      throw new ConflictException(ARCHIVED_BOARD_MESSAGE);
    }
    return true;
  }

  protected override async resolveBoardId(
    request: GuardedRequest,
  ): Promise<string | undefined> {
    const cardId = request.params?.cardId;
    if (cardId) {
      const card = await this.prisma.card.findFirst({
        where: { id: cardId, deletedAt: null },
        select: { column: { select: { boardId: true } } },
      });
      return card?.column.boardId;
    }

    const commentId = request.params?.commentId;
    if (commentId) {
      const comment = await this.prisma.comment.findFirst({
        where: { id: commentId, deletedAt: null },
        select: {
          cardId: true,
          card: {
            select: {
              deletedAt: true,
              // A deleted parent has no accessible board: answer 404 before
              // membership so a non-member cannot turn it into 403 (TASK-185.3).
              column: {
                select: { boardId: true, deletedAt: true },
              },
            },
          },
        },
      });
      if (
        !comment ||
        comment.card.deletedAt !== null ||
        comment.card.column.deletedAt !== null
      )
        return undefined;
      this.parentCard.set(request, comment.cardId);
      return comment.card.column.boardId;
    }

    // Attachments (TASK-47) resolve through their card the same way. The row
    // may be soft-deleted: DELETE then answers an idempotent no-op, while the
    // content routes keep their own live-row 404.
    const attachmentId = request.params?.attachmentId;
    if (attachmentId) {
      const attachment = await this.prisma.attachment.findFirst({
        where: { id: attachmentId },
        select: {
          cardId: true,
          card: {
            select: { deletedAt: true, column: { select: { boardId: true } } },
          },
        },
      });
      if (!attachment || attachment.card.deletedAt !== null) return undefined;
      this.parentCard.set(request, attachment.cardId);
      return attachment.card.column.boardId;
    }

    return undefined;
  }
}

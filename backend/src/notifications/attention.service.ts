import { noteEntity, noteFacts } from "@/common/journal-entities";
import { currentRequestId } from "@/common/request-context";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import {
  NOTIFICATION_CATEGORY_FILTERS,
  NOTIFICATION_TYPES_BY_CATEGORY,
  commentPlainExcerpt,
  extractMentionUserIds,
  isNotificationCategoryFilter,
  notificationCategory,
  notificationFilterCategory,
} from "@janosik/shared";
import type {
  AttentionNotificationCardState,
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationListQuery,
  AttentionNotificationPage,
  AttentionNotificationReadAllResponse,
  AttentionNotificationType,
  NotificationCategory,
  NotificationCategoryFilter,
  NotificationSettingsDto,
  UpdateNotificationSettingsRequest,
} from "@janosik/shared";
import { privateCardUrl } from "@/common/private-card-url";
import { activeMembershipWhere } from "@/common/membership";
import { PrismaService } from "@/common/prisma/prisma.service";
import {
  NotificationDeliveryService,
  notificationMailId,
} from "@/mailer/notification-delivery.service";
import type { MailLocale } from "@/mailer/mail.types";
import {
  attentionEmail,
  mentionInboxBody,
  type AttentionEmailVars,
} from "@/mailer/templates";
import { EmailTemplateService } from "@/ops/email-template.service";
import { RealtimeService } from "@/realtime/realtime.service";
import { escapeLikePrefix } from "./mention-attention";

/** Default/maximum page size of the in-app attention inbox. */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
/** How many card titles an assignment body repeats before “and N more”. */
const ASSIGNMENT_TITLE_LIMIT = 3;
// Prisma transmits Date values as RFC 3339, whose year has four digits.
const MAX_CURSOR_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
/** How long a repeated quota warning stays deduplicated (one UTC day). */
const QUOTA_DEDUP_WINDOW_MS = 86_400_000;

const RECIPIENT_SELECT = {
  id: true,
  email: true,
  displayName: true,
  locale: true,
  notifyAttention: true,
  notifyMentions: true,
  disabledAt: true,
} as const;

interface AttentionRecipient {
  id: string;
  email: string;
  displayName: string | null;
  locale: string | null;
  notifyAttention: boolean;
  notifyMentions: boolean;
  disabledAt: Date | null;
}

/** One event fanned out to already-audited recipients. */
interface AttentionInput {
  type: AttentionNotificationType;
  boardId: string | null;
  /** Exact card target for card-scoped categories. */
  cardId?: string | null;
  /** Exact comment target for comment-scoped categories. */
  commentId?: string | null;
  /** Stable base key; the recipient id is appended by the service. */
  dedupKey: string;
  recipients: AttentionRecipient[];
  emailVars: (locale: MailLocale) => AttentionEmailVars;
  /** Localized in-app body when it must differ from the private e-mail body. */
  inboxBody?: (locale: MailLocale) => string;
  data?: Record<string, unknown>;
}

interface NotificationContext {
  cardId: string | null;
  cardState: AttentionNotificationCardState | null;
  cardIssueKey?: string;
  cardTitle?: string;
  boardArchived: boolean;
}

export interface CommentAttentionInput {
  boardId: string;
  cardId: string;
  commentId: string;
  kind: "blocker" | "handoff";
  agentName: string | null;
}

export interface CommentMentionInput {
  boardId: string;
  cardId: string;
  commentId: string;
  /** The comment author; never notified even when they mention themselves. */
  authorId: string;
  actorName: string | null;
  /** Already validated against the live roster by the comment service. */
  mentionedUserIds: string[];
  /** Short plain-text preview; safe as text, escaped by the mail layer. */
  excerpt: string;
}

export interface ClaimExpiredInput {
  boardId: string;
  cardId: string;
  cardIssueKey?: string | null;
  cardTitle: string;
  claimedBy: string | null;
  agentName: string | null;
  leaseUntil: Date;
}

/** One committed assignment change; `assigneeId: null` is an unassign. */
export interface CardAssignmentChange {
  cardId: string;
  assigneeId: string | null;
  seq: number;
}

export interface CardsAssignedInput {
  boardId: string;
  actorId: string;
  /** Applied events in command order; the last change per card wins. */
  assignments: CardAssignmentChange[];
}

/**
 * TASK-166.9 — the attention inbox and its immediate e-mail fan-out.
 *
 * Every producer calls one of the `notify*` methods **after** its own write
 * has committed. A notification is best-effort: a failure is logged and never
 * turns a successful approval/decision/comment into a 5xx. The unique
 * `dedupKey` (type + object id + recipient) is the contract that makes retries,
 * concurrent tabs and repeated maintenance sweeps send exactly one row and one
 * letter. E-mail is fire-and-forget through the existing mail queue, so the
 * request path pays for the in-app insert only.
 *
 * Audiences are resolved here, not by callers: board ADMINs for approval and
 * blocker events, the requester/decision actor for a decision, cancellation
 * or consumption, the claimant plus ADMINs for an expired claim, the account
 * itself for a quota warning, and the owner alone for a revoked API token.
 * Disabled accounts and expired memberships are dropped. A PAT is never a
 * recipient — the query always reads `User.email`, never a token.
 */
@Injectable()
export class AttentionService {
  private readonly logger = new Logger(AttentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly delivery: NotificationDeliveryService,
    private readonly templates: EmailTemplateService,
    private readonly realtime: RealtimeService,
  ) {}

  /** `approval_requested` → every active board ADMIN (ADR §10.5). */
  async notifyApprovalRequested(row: {
    id: string;
    boardId: string;
    actionType: string;
    summary: string;
    risk: string;
    expiresAt: Date;
  }): Promise<void> {
    try {
      const board = await this.boardTitle(row.boardId);
      if (board === null) return;
      const recipients = await this.boardAdmins(row.boardId);
      await this.notify({
        type: "approval.requested",
        boardId: row.boardId,
        dedupKey: `approval.requested:${row.id}`,
        recipients,
        emailVars: () => ({
          board,
          summary: row.summary,
          risk: row.risk,
          action: row.actionType,
          expiresAt: row.expiresAt.toISOString(),
        }),
        data: {
          approvalId: row.id,
          action: row.actionType,
          risk: row.risk,
          expiresAt: row.expiresAt.getTime(),
        },
      });
    } catch {
      this.warn("approval requested");
    }
  }

  /** `approval_approved`/`rejected` → requester + decision actor. */
  async notifyApprovalDecided(
    row: {
      id: string;
      boardId: string;
      actionType: string;
      summary: string;
      requestedBy: string;
      decidedBy: string | null;
    },
    decision: "approve" | "reject",
    comment: string | null,
  ): Promise<void> {
    try {
      const board = await this.boardTitle(row.boardId);
      if (board === null) return;
      const recipients = await this.members(row.boardId, [
        row.requestedBy,
        ...(row.decidedBy === null ? [] : [row.decidedBy]),
      ]);
      await this.notify({
        type: "approval.decided",
        boardId: row.boardId,
        dedupKey: `approval.decided:${row.id}:${decision}`,
        recipients,
        emailVars: () => ({
          board,
          summary: row.summary,
          action: row.actionType,
          status: decision === "approve" ? "approved" : "rejected",
          ...(comment !== null ? { comment } : {}),
        }),
        data: {
          approvalId: row.id,
          decision: decision === "approve" ? "approved" : "rejected",
          action: row.actionType,
        },
      });
    } catch {
      this.warn("approval decided");
    }
  }

  /** `approval_cancelled` → requester + the cancelling user. */
  async notifyApprovalCancelled(
    row: {
      id: string;
      boardId: string;
      actionType: string;
      summary: string;
      requestedBy: string;
    },
    actorId: string,
  ): Promise<void> {
    try {
      const board = await this.boardTitle(row.boardId);
      if (board === null) return;
      const recipients = await this.members(row.boardId, [
        row.requestedBy,
        actorId,
      ]);
      await this.notify({
        type: "approval.cancelled",
        boardId: row.boardId,
        dedupKey: `approval.cancelled:${row.id}`,
        recipients,
        emailVars: () => ({
          board,
          summary: row.summary,
          action: row.actionType,
        }),
        data: {
          approvalId: row.id,
          action: row.actionType,
        },
      });
    } catch {
      this.warn("approval cancelled");
    }
  }

  /** `approval_consumed` → requester + decision actor, post-commit only. */
  async notifyApprovalConsumed(row: {
    id: string;
    boardId: string;
    actionType: string;
    summary: string;
    requestedBy: string;
    decidedBy: string | null;
    runId: string | null;
  }): Promise<void> {
    try {
      const board = await this.boardTitle(row.boardId);
      if (board === null) return;
      const recipients = await this.members(row.boardId, [
        row.requestedBy,
        ...(row.decidedBy === null ? [] : [row.decidedBy]),
      ]);
      await this.notify({
        type: "approval.consumed",
        boardId: row.boardId,
        dedupKey: `approval.consumed:${row.id}`,
        recipients,
        emailVars: () => ({
          board,
          summary: row.summary,
          action: row.actionType,
          ...(row.runId !== null ? { runId: row.runId } : {}),
        }),
        data: {
          approvalId: row.id,
          action: row.actionType,
          ...(row.runId !== null ? { runId: row.runId } : {}),
        },
      });
    } catch {
      this.warn("approval consumed");
    }
  }

  /** `approval_expired` → requester and, when known, the decision actor. */
  async notifyApprovalExpired(row: {
    id: string;
    boardId: string;
    actionType: string;
    summary: string;
    requestedBy: string;
    decidedBy: string | null;
  }): Promise<void> {
    try {
      const board = await this.boardTitle(row.boardId);
      if (board === null) return;
      const recipients = await this.members(row.boardId, [
        row.requestedBy,
        ...(row.decidedBy === null ? [] : [row.decidedBy]),
      ]);
      await this.notify({
        type: "approval.expired",
        boardId: row.boardId,
        dedupKey: `approval.expired:${row.id}`,
        recipients,
        emailVars: () => ({
          board,
          summary: row.summary,
          action: row.actionType,
        }),
        data: {
          approvalId: row.id,
          action: row.actionType,
        },
      });
    } catch {
      this.warn("approval expired");
    }
  }

  /**
   * A typed `blocker`/`handoff` comment from an agent → board ADMINs. A human
   * comment never triggers this path, so ordinary conversation stays quiet.
   */
  async notifyCommentAttention(input: CommentAttentionInput): Promise<void> {
    try {
      const [board, card] = await Promise.all([
        this.boardTitle(input.boardId),
        this.prisma.card.findFirst({
          where: {
            id: input.cardId,
            deletedAt: null,
            column: { boardId: input.boardId },
          },
          select: { title: true, issueKey: true },
        }),
      ]);
      if (board === null || card === null) return;
      const type =
        input.kind === "blocker" ? "agent.blocked" : "agent.needs_human";
      const recipients = await this.boardAdmins(input.boardId);
      await this.notify({
        type,
        boardId: input.boardId,
        cardId: input.cardId,
        commentId: input.commentId,
        dedupKey: `${type}:${input.commentId}`,
        recipients,
        emailVars: () => ({
          board,
          card: [card.issueKey, card.title].filter(Boolean).join(" · "),
          cardUrl: privateCardUrl(
            input.boardId,
            input.cardId,
            card.issueKey,
            input.commentId,
          ),
          agent: input.agentName ?? "agent",
        }),
        data: {
          cardId: input.cardId,
          commentId: input.commentId,
          kind: input.kind,
          agentName: input.agentName,
        },
      });
    } catch {
      this.warn("agent blocker");
    }
  }

  /**
   * TASK-177.12 — one mention row per mentioned member, never the author.
   *
   * The comment id is the dedup base, so the same person mentioned twice in
   * one comment (or a later edit that keeps the token) gets exactly one row.
   * The live comment is re-checked here: a delete that raced the fan-out must
   * not create a row the service would then have to hide.
   */
  async notifyCommentMention(input: CommentMentionInput): Promise<void> {
    try {
      const [board, card, comment] = await Promise.all([
        this.boardTitle(input.boardId),
        this.prisma.card.findFirst({
          where: {
            id: input.cardId,
            deletedAt: null,
            column: { boardId: input.boardId, deletedAt: null },
          },
          select: { title: true, issueKey: true },
        }),
        this.prisma.comment.findFirst({
          where: {
            id: input.commentId,
            deletedAt: null,
            cardId: input.cardId,
            card: {
              deletedAt: null,
              column: { boardId: input.boardId, deletedAt: null },
            },
          },
          select: { id: true },
        }),
      ]);
      if (board === null || card === null || comment === null) return;
      const recipients = (
        await this.members(input.boardId, input.mentionedUserIds)
      ).filter((recipient) => recipient.id !== input.authorId);
      if (recipients.length === 0) return;
      // INBOX-06: the row snapshot is plain text only. The service boundary
      // re-runs the excerpt helper so an unexpected caller can never persist
      // markup, HTML or more than the documented 160 characters.
      const excerpt = commentPlainExcerpt(input.excerpt);
      await this.notify({
        type: "comment.mention",
        boardId: input.boardId,
        cardId: input.cardId,
        commentId: input.commentId,
        dedupKey: `comment.mention:${input.commentId}`,
        recipients,
        // The letter intentionally stays excerpt-free; only the inbox row
        // gets the snapshot below.
        emailVars: () => ({
          board,
          card: [card.issueKey, card.title].filter(Boolean).join(" · "),
          cardUrl: privateCardUrl(
            input.boardId,
            input.cardId,
            card.issueKey,
            input.commentId,
          ),
          actor: input.actorName ?? "",
        }),
        inboxBody: (locale) =>
          mentionInboxBody(
            {
              board,
              card: card.title,
              actor: input.actorName,
              excerpt,
            },
            locale,
          ),
        data: {
          // INBOX-06 structured snapshot for a rich in-app row. `authorId` /
          // `authorName` remain as compatibility aliases for rows and clients
          // written before the rename.
          cardId: input.cardId,
          commentId: input.commentId,
          actorId: input.authorId,
          ...(input.actorName !== null ? { actorName: input.actorName } : {}),
          boardTitle: board,
          cardTitle: card.title,
          excerpt,
          authorId: input.authorId,
          ...(input.actorName !== null ? { authorName: input.actorName } : {}),
        },
      });
    } catch {
      this.warn("comment mention");
    }
  }

  /**
   * TASK-177.11: has this comment already raised blocker/handoff attention?
   * The create path keys rows on `agent.blocked:<commentId>` or
   * `agent.needs_human:<commentId>` plus the recipient, so either prefix means
   * the event was delivered (or deliberately swallowed) before. A kind edit
   * uses this to avoid sending a second letter for the same comment.
   */
  async hasCommentAttention(commentId: string): Promise<boolean> {
    try {
      const escaped = escapeLikePrefix(commentId);
      const count = await this.prisma.attentionNotification.count({
        where: {
          OR: [
            {
              commentId,
              type: { in: ["agent.blocked", "agent.needs_human"] },
            },
            // Legacy rows written before the exact column existed.
            { dedupKey: { startsWith: `agent.blocked:${escaped}:` } },
            { dedupKey: { startsWith: `agent.needs_human:${escaped}:` } },
          ],
        },
      });
      return count > 0;
    } catch {
      // Fail closed: an unreadable dedup store must not become a duplicate
      // letter. The write already committed, so this only skips the fan-out.
      this.warn("comment attention lookup");
      return true;
    }
  }

  /**
   * TASK-177.20 — the new assignee of one or more cards in a committed batch.
   *
   * The caller passes every applied `SET_CARD_ASSIGN` in command order. The
   * last change per card wins here too (A→B notifies only B; a trailing
   * unassign notifies nobody), then one coalesced row is written per assignee
   * for the whole batch. The board, cards and recipient are re-read live, so a
   * board/card deleted or archived between commit and fan-out, a removed member
   * or a disabled account produces nothing. Assigning a card to yourself is
   * skipped. The dedupe base is the batch's seq range, which is stable for a
   * retry and distinct for the next batch.
   */
  async notifyCardsAssigned(input: CardsAssignedInput): Promise<void> {
    try {
      const latest = new Map<string, CardAssignmentChange>();
      for (const change of input.assignments) {
        if (change.cardId === "") continue;
        if (!Number.isSafeInteger(change.seq) || change.seq < 0) continue;
        const assigneeId =
          change.assigneeId === null ? "" : change.assigneeId.trim();
        latest.set(change.cardId, {
          cardId: change.cardId,
          assigneeId: assigneeId === "" ? null : assigneeId,
          seq: change.seq,
        });
      }
      const byAssignee = new Map<string, CardAssignmentChange[]>();
      for (const change of latest.values()) {
        if (change.assigneeId === null) continue;
        if (change.assigneeId === input.actorId) continue;
        const list = byAssignee.get(change.assigneeId) ?? [];
        list.push(change);
        byAssignee.set(change.assigneeId, list);
      }
      if (byAssignee.size === 0) return;

      const [board, cards, actor] = await Promise.all([
        this.prisma.board.findFirst({
          where: {
            id: input.boardId,
            deletedAt: null,
            archivedAt: null,
          },
          select: { title: true },
        }),
        this.prisma.card.findMany({
          where: {
            id: { in: [...latest.keys()] },
            deletedAt: null,
            archivedAt: null,
            column: { boardId: input.boardId, deletedAt: null },
          },
          select: { id: true, title: true, issueKey: true, assigneeId: true },
        }),
        this.prisma.user.findUnique({
          where: { id: input.actorId },
          select: { displayName: true },
        }),
      ]);
      if (board === null || cards.length === 0) return;
      const cardById = new Map(cards.map((card) => [card.id, card]));
      const actorName = actor?.displayName?.trim() || null;
      const recipients = await this.members(input.boardId, [
        ...byAssignee.keys(),
      ]);
      const recipientById = new Map(
        recipients.map((recipient) => [recipient.id, recipient]),
      );

      for (const [assigneeId, changes] of byAssignee) {
        const recipient = recipientById.get(assigneeId);
        if (recipient === undefined) continue;
        const live = changes
          .filter((change) => {
            const card = cardById.get(change.cardId);
            // A concurrent batch may have reassigned the card between our
            // commit and this read. Only the current assignee is notified.
            return card !== undefined && card.assigneeId === change.assigneeId;
          })
          .sort((left, right) => left.seq - right.seq);
        if (live.length === 0) continue;
        const liveCards = live.map((change) => cardById.get(change.cardId)!);
        const titles = liveCards.map(({ issueKey, title }) =>
          [issueKey, title].filter(Boolean).join(" · "),
        );
        const cardIds = liveCards.map(({ id }) => id);
        const singleCard = liveCards.length === 1 ? liveCards[0] : undefined;
        const minSeq = live[0]!.seq;
        const maxSeq = live[live.length - 1]!.seq;
        await this.notify({
          type: "card.assigned",
          boardId: input.boardId,
          cardId: singleCard?.id ?? null,
          dedupKey: `card.assigned:${minSeq}-${maxSeq}`,
          recipients: [recipient],
          emailVars: (locale) => ({
            board: board.title,
            cards: assignmentCardList(titles, locale),
            ...(singleCard === undefined
              ? {}
              : {
                  cardUrl: privateCardUrl(
                    input.boardId,
                    singleCard.id,
                    singleCard.issueKey,
                  ),
                }),
            count: live.length,
            actor: actorName ?? "",
          }),
          inboxBody: (locale) =>
            assignmentInboxBody(
              {
                board: board.title,
                titles,
                count: live.length,
                actorName,
              },
              locale,
            ),
          data: {
            assigneeId,
            cardIds,
            ...(cardIds.length === 1 ? { cardId: cardIds[0] } : {}),
            ...(actorName !== null ? { actorName } : {}),
          },
        });
      }
    } catch {
      this.warn("card assigned");
    }
  }

  /** A lapsed lease → board ADMINs plus the claimant when still a member. */
  async notifyClaimExpired(input: ClaimExpiredInput): Promise<void> {
    try {
      const board = await this.boardTitle(input.boardId);
      if (board === null) return;
      const admins = await this.boardAdmins(input.boardId);
      const claimant =
        input.claimedBy === null
          ? null
          : await this.activeMember(input.boardId, input.claimedBy);
      await this.notify({
        type: "claim.expired",
        boardId: input.boardId,
        cardId: input.cardId,
        dedupKey: `claim.expired:${input.cardId}:${input.leaseUntil.getTime()}`,
        recipients: [...admins, ...(claimant === null ? [] : [claimant])],
        emailVars: () => ({
          board,
          card: [input.cardIssueKey, input.cardTitle]
            .filter(Boolean)
            .join(" · "),
          cardUrl: privateCardUrl(
            input.boardId,
            input.cardId,
            input.cardIssueKey,
          ),
          agent: input.agentName ?? "agent",
        }),
        data: {
          cardId: input.cardId,
          claimedBy: input.claimedBy,
          agentName: input.agentName,
          leaseUntil: input.leaseUntil.getTime(),
        },
      });
    } catch {
      this.warn("claim expired");
    }
  }

  /**
   * A board/plan limit was refused. Account-level (no board) and board-scoped
   * plan limits share one event; the UTC-day bucket keeps a retry loop from
   * turning one operator cap into a mailbox full of letters.
   */
  async notifyQuotaExceeded(input: {
    userId: string;
    limit: number;
    current: number;
    resource: "board" | "plan";
    boardId?: string | null;
  }): Promise<void> {
    try {
      const recipient = await this.prisma.user.findFirst({
        where: { id: input.userId, disabledAt: null },
        select: RECIPIENT_SELECT,
      });
      if (recipient === null) return;
      const bucket = Math.floor(Date.now() / QUOTA_DEDUP_WINDOW_MS);
      await this.notify({
        type: "quota.exceeded",
        boardId: input.boardId ?? null,
        dedupKey: `quota.exceeded:${input.userId}:${input.resource}:${input.limit}:${bucket}`,
        recipients: [recipient],
        emailVars: () => ({
          limit: input.limit,
          current: input.current,
          resource: input.resource,
        }),
        data: {
          resource: input.resource,
          limit: input.limit,
          current: input.current,
          ...(input.boardId ? { boardId: input.boardId } : {}),
        },
      });
    } catch {
      this.warn("quota exceeded");
    }
  }

  /**
   * `token.revoked` — the owner is the only recipient. The revoked key's
   * agent sessions are already cancelled by `revokeApiTokens`; a PAT can never
   * read this inbox or receive this letter. The dedup key is the token id, so
   * a repeated DELETE or a retry does not produce a second letter.
   */
  async notifyTokenRevoked(input: {
    userId: string;
    tokenId: string;
    tokenName: string;
    reason?: string;
  }): Promise<void> {
    try {
      const recipient = await this.prisma.user.findFirst({
        where: { id: input.userId, disabledAt: null },
        select: RECIPIENT_SELECT,
      });
      if (recipient === null) return;
      await this.notify({
        type: "token.revoked",
        boardId: null,
        dedupKey: `token.revoked:${input.tokenId}`,
        recipients: [recipient],
        emailVars: () => ({ token: input.tokenName }),
        data: {
          tokenId: input.tokenId,
          tokenName: input.tokenName,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
      });
    } catch {
      this.warn("token revoked");
    }
  }

  /**
   * Parse `409 limit_exceeded` from the shared error envelope and record the
   * attention event without changing the original error the caller throws.
   */
  async notifyLimitExceeded(
    userId: string,
    error: unknown,
    options: { boardId?: string | null; resource?: "board" | "plan" } = {},
  ): Promise<void> {
    const response =
      typeof error === "object" && error !== null
        ? (error as { getResponse?: () => unknown }).getResponse?.()
        : undefined;
    if (
      typeof response !== "object" ||
      response === null ||
      (response as { code?: unknown }).code !== "limit_exceeded"
    ) {
      return;
    }
    const limit = Number((response as { limit?: unknown }).limit);
    const current = Number((response as { current?: unknown }).current);
    if (!Number.isFinite(limit) || !Number.isFinite(current)) return;
    await this.notifyQuotaExceeded({
      userId,
      limit,
      current,
      resource: options.resource ?? "board",
      boardId: options.boardId ?? null,
    });
  }

  /* ------------------------------------------------------------------ *
   * In-app surface (session-only; mounted under /users/me)
   * ------------------------------------------------------------------ */

  async list(
    userId: string,
    query: AttentionNotificationListQuery,
  ): Promise<AttentionNotificationPage> {
    const limit = parseLimit(query.limit);
    const cursor =
      query.cursor === undefined ? null : parseCursor(query.cursor);
    const category = query.category ?? "all";
    if (!isNotificationCategoryFilter(category)) {
      throw new BadRequestException(
        `category must be one of ${NOTIFICATION_CATEGORY_FILTERS.join(", ")}`,
      );
    }
    const boardIds = await this.accessibleBoardIds(userId);
    if (
      query.boardId !== undefined &&
      query.boardId !== "" &&
      !boardIds.has(query.boardId)
    ) {
      throw new ForbiddenException({
        message: "You are not a member of this board",
        code: "scope_denied",
        requiredRoles: ["ADMIN", "MEMBER", "VIEWER"],
        retryable: false,
      });
    }
    const boardFilter =
      query.boardId !== undefined && query.boardId !== ""
        ? { boardId: query.boardId }
        : { OR: [{ boardId: null }, { boardId: { in: [...boardIds] } }] };
    const categoryFilter = categoryTypeFilter(category);
    const filters: Prisma.AttentionNotificationWhereInput[] = [boardFilter];
    if (categoryFilter !== null) filters.push(categoryFilter);
    if (cursor !== null) {
      filters.push({
        OR: [
          { createdAt: { lt: cursor.at } },
          { createdAt: cursor.at, id: { lt: cursor.id } },
        ],
      });
    }
    const where: Prisma.AttentionNotificationWhereInput = {
      userId,
      AND: filters,
      ...(query.unreadOnly === true ? { readAt: null } : {}),
    };
    // Counts are the unread tab badges for the board scope. They are not
    // narrowed by the selected category, cursor or `unreadOnly` toggle: every
    // tab needs the full unread breakdown, and `counts.all` stays equal to
    // `unreadCount` when no category is selected. One groupBy feeds all four.
    const [rows, categoryUnreadCount, counts] = await Promise.all([
      this.prisma.attentionNotification.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      }),
      // The All tab takes its unread count from the same grouped result below,
      // so `counts.all` and `unreadCount` cannot disagree if a row is marked
      // read between the two statements. Other categories still need the
      // narrower count because the grouped result is not category-scoped.
      category === "all"
        ? Promise.resolve(null)
        : this.prisma.attentionNotification.count({
            where: {
              userId,
              ...boardFilter,
              readAt: null,
              ...(categoryFilter ?? {}),
            },
          }),
      this.unreadCounts(userId, boardFilter),
    ]);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    // INBOX-11: a row's card may have been deleted after the notification was
    // written (legacy rows, or a card deleted before this release). Resolve
    // the page's card/board context once so the client can render "Card
    // deleted" / "Archived board" without probing the board route itself.
    const contextById = await this.notificationContext(page);
    return {
      items: page.map((row) => toAttentionDto(row, contextById.get(row.id))),
      nextCursor:
        hasMore && last !== undefined
          ? `${last.createdAt.getTime()}:${last.id}`
          : null,
      unreadCount: category === "all" ? counts.all : (categoryUnreadCount ?? 0),
      counts,
    };
  }

  async markRead(
    userId: string,
    id: string,
  ): Promise<AttentionNotificationDto> {
    const existing = await this.findReadableNotification(userId, id);
    // One timestamp for the write and the optimistic response: a repeated
    // read then returns exactly the value persisted by the first call.
    const now = new Date();
    if (existing.readAt === null) {
      const result = await this.prisma.attentionNotification.updateMany({
        where: { id, userId, readAt: null },
        data: { readAt: now },
      });
      if (result.count > 0) {
        // INBOX-09: only the tab that actually changed the row publishes; a
        // repeated call (from another tab or a retried request) must not
        // decrement every open tab again. The event is best-effort: a count
        // query or bus failure must not turn a persisted read into a 5xx.
        try {
          this.realtime.publishUser(userId, {
            type: "notification.read",
            id,
            unreadCount: await this.globalUnreadCount(userId),
          });
        } catch {
          this.warn("read event");
        }
      }
    }
    const updated =
      existing.readAt === null ? { ...existing, readAt: now } : existing;
    const context = (await this.notificationContext([updated])).get(updated.id);
    return toAttentionDto(updated, context);
  }

  /** Undo of markRead; idempotent and blocked for inaccessible rows. */
  async markUnread(
    userId: string,
    id: string,
  ): Promise<AttentionNotificationDto> {
    const existing = await this.findReadableNotification(userId, id);
    if (existing.readAt !== null) {
      const result = await this.prisma.attentionNotification.updateMany({
        where: { id, userId, readAt: { not: null } },
        data: { readAt: null },
      });
      if (result.count > 0) {
        try {
          this.realtime.publishUser(userId, {
            type: "notification.unread",
            id,
            unreadCount: await this.globalUnreadCount(userId),
          });
        } catch {
          this.warn("unread event");
        }
      }
    }
    const updated =
      existing.readAt !== null ? { ...existing, readAt: null } : existing;
    const context = (await this.notificationContext([updated])).get(updated.id);
    return toAttentionDto(updated, context);
  }

  async markAllRead(
    userId: string,
    boardId?: string,
    category: NotificationCategoryFilter = "all",
  ): Promise<AttentionNotificationReadAllResponse> {
    if (!isNotificationCategoryFilter(category)) {
      throw new BadRequestException(
        `category must be one of ${NOTIFICATION_CATEGORY_FILTERS.join(", ")}`,
      );
    }
    const explicit = boardId !== undefined && boardId !== "";
    const accessible = await this.accessibleBoardIds(userId);
    if (explicit && !accessible.has(boardId)) {
      throw new ForbiddenException({
        message: "You are not a member of this board",
        code: "scope_denied",
        requiredRoles: ["ADMIN", "MEMBER", "VIEWER"],
        retryable: false,
      });
    }
    const boardFilter: Prisma.AttentionNotificationWhereInput = explicit
      ? { boardId }
      : { OR: [{ boardId: null }, { boardId: { in: [...accessible] } }] };
    const categoryFilter = categoryTypeFilter(category);
    const result = await this.prisma.attentionNotification.updateMany({
      where: {
        userId,
        readAt: null,
        ...boardFilter,
        ...(categoryFilter ?? {}),
      },
      data: { readAt: new Date() },
    });
    if (explicit) noteEntity("board", boardId, "scope", boardId);
    noteFacts({
      channel: "inbox",
      scope: explicit ? "board" : "all",
      affected: result.count,
    });
    // Counts are the remaining unread badges for the same board scope, not
    // the selected category: the other tabs must stay accurate after a
    // scoped "mark all read".
    const counts = await this.unreadCounts(userId, boardFilter);
    // INBOX-09: other tabs replace their counts from this one frame instead
    // of each running their own read-all; `updated` is 0 on a repeat.
    this.realtime.publishUser(userId, {
      type: "notification.read_all",
      category,
      updated: result.count,
      counts,
    });
    return {
      updated: result.count,
      counts,
    };
  }

  /**
   * INBOX-11: resolve card and board lifecycle for one inbox page (or one
   * mark-read response). Two bounded queries per call; an empty page costs
   * nothing. A card on another board is treated as deleted so a malformed row
   * can never turn into a cross-board deep link.
   */
  private async notificationContext(
    rows: ReadonlyArray<{
      id: string;
      boardId: string | null;
      type: string;
      cardId: string | null;
      data: Prisma.JsonValue | null;
    }>,
  ): Promise<Map<string, NotificationContext>> {
    const context = new Map<string, NotificationContext>();
    if (rows.length === 0) return context;
    const cardRefs = [
      ...new Set(
        rows
          .map((row) => notificationCardId(row))
          .filter((id): id is string => id !== null),
      ),
    ];
    const boardRefs = [
      ...new Set(
        rows
          .map((row) => row.boardId)
          .filter((id): id is string => id !== null),
      ),
    ];
    const [cards, boards] = await Promise.all([
      cardRefs.length === 0
        ? Promise.resolve([])
        : this.prisma.card.findMany({
            where: { id: { in: cardRefs } },
            select: {
              id: true,
              deletedAt: true,
              archivedAt: true,
              issueKey: true,
              title: true,
              column: { select: { boardId: true, deletedAt: true } },
            },
          }),
      boardRefs.length === 0
        ? Promise.resolve([])
        : this.prisma.board.findMany({
            where: { id: { in: boardRefs } },
            select: { id: true, archivedAt: true },
          }),
    ]);
    const cardById = new Map(cards.map((card) => [card.id, card]));
    const archivedBoardIds = new Set(
      boards
        .filter((board) => board.archivedAt !== null)
        .map((board) => board.id),
    );
    for (const row of rows) {
      const cardId = notificationCardId(row);
      const cardState = cardStateOf(row, cardById);
      const card =
        cardState === "live" && cardId !== null
          ? cardById.get(cardId)
          : undefined;
      context.set(row.id, {
        cardId,
        cardState,
        ...(card?.issueKey ? { cardIssueKey: card.issueKey } : {}),
        ...(card?.title !== undefined ? { cardTitle: card.title } : {}),
        boardArchived:
          row.boardId !== null && archivedBoardIds.has(row.boardId),
      });
    }
    return context;
  }

  private async findReadableNotification(userId: string, id: string) {
    const existing = await this.prisma.attentionNotification.findFirst({
      where: { id, userId },
    });
    if (existing === null) throw this.notFound(id);
    if (
      existing.boardId !== null &&
      !(await this.accessibleBoardIds(userId)).has(existing.boardId)
    ) {
      // A board the user left must not resurface through a read-by-id call.
      throw this.notFound(id);
    }
    noteEntity(
      "notification",
      existing.id,
      "target",
      existing.boardId ?? undefined,
    );
    noteEntity(
      "card",
      existing.cardId,
      "parent",
      existing.boardId ?? undefined,
    );
    noteFacts({ scope: "single", channel: "inbox" });
    return existing;
  }

  /**
   * INBOX-09: the recipient's unread total over every board they can still
   * read. The personal stream's read frame carries it so another tab's badge
   * can settle without a second list request.
   */
  private async globalUnreadCount(userId: string): Promise<number> {
    const accessible = await this.accessibleBoardIds(userId);
    const counts = await this.unreadCounts(userId, {
      OR: [{ boardId: null }, { boardId: { in: [...accessible] } }],
    });
    return counts.all;
  }

  /** One grouped query for all four unread tab badges. */
  private async unreadCounts(
    userId: string,
    boardFilter: Prisma.AttentionNotificationWhereInput,
  ): Promise<AttentionNotificationCounts> {
    const grouped = await this.prisma.attentionNotification.groupBy({
      by: ["type"],
      where: { userId, ...boardFilter, readAt: null },
      _count: { _all: true },
    });
    return countCategories(grouped);
  }

  async settings(userId: string): Promise<NotificationSettingsDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        notifyDigest: true,
        notifyAttention: true,
        notifyMentions: true,
      },
    });
    if (user === null) throw new NotFoundException("User not found");
    return user;
  }

  async updateSettings(
    userId: string,
    dto: UpdateNotificationSettingsRequest,
  ): Promise<NotificationSettingsDto> {
    const data: Prisma.UserUpdateInput = {};
    if (typeof dto.notifyDigest === "boolean") {
      data.notifyDigest = dto.notifyDigest;
    }
    if (typeof dto.notifyAttention === "boolean") {
      data.notifyAttention = dto.notifyAttention;
    }
    if (typeof dto.notifyMentions === "boolean") {
      data.notifyMentions = dto.notifyMentions;
    }
    const user = await this.prisma.user.update({
      where: { id: userId },
      data,
      select: {
        notifyDigest: true,
        notifyAttention: true,
        notifyMentions: true,
      },
    });
    noteFacts(
      Object.keys(data).length
        ? { change: "updated", changedFields: ["notifications"] }
        : { change: "unchanged" },
    );
    return user;
  }

  /* ------------------------------------------------------------------ *
   * Fan-out primitives
   * ------------------------------------------------------------------ */

  /**
   * Insert the inbox row and its optional email atomically. The dedup key
   * keeps repeat events from staging a second letter.
   */
  private async notify(input: AttentionInput): Promise<number> {
    const seen = new Set<string>();
    let created = 0;
    // INBOX-11: one resolved lifecycle snapshot for every recipient row of
    // this one event. The card/board are shared, so the stream must not send
    // `boardArchived: false` by default and then correct it on the next list.
    let streamContext: NotificationContext | undefined;
    let streamContextResolved = false;
    for (const recipient of input.recipients) {
      if (seen.has(recipient.id) || recipient.disabledAt !== null) continue;
      seen.add(recipient.id);
      const locale: MailLocale = recipient.locale === "ru" ? "ru" : "en";
      const letter = attentionEmail(
        input.type,
        input.emailVars(locale),
        locale,
      );
      const [title = "Attention", ...rest] = letter.text.split("\n");
      const body = (input.inboxBody?.(locale) ?? rest.join("\n")).trim();
      const dedupKey = `${input.dedupKey}:${recipient.id}`;
      // INBOX-08: a personal mention follows its own switch. Operational
      // letters (approvals, assignments, quota, agents) keep notifyAttention.
      const emailEnabled =
        input.type === "comment.mention"
          ? recipient.notifyMentions
          : recipient.notifyAttention;
      const attentionMailId = emailEnabled
        ? notificationMailId("attention", dedupKey)
        : null;
      const data = {
        userId: recipient.id,
        boardId: input.boardId,
        type: input.type,
        cardId: input.cardId ?? null,
        commentId: input.commentId ?? null,
        dedupKey,
        title,
        body: body === "" ? null : body,
        data: input.data as Prisma.InputJsonValue | undefined,
        attentionMailId,
      };
      let createdRow: {
        id: string;
        type: string;
        boardId: string | null;
        cardId: string | null;
        title: string;
        body: string | null;
        data: Prisma.JsonValue | null;
        readAt: Date | null;
        createdAt: Date;
      } | null = null;
      try {
        if (attentionMailId === null && input.type !== "comment.mention") {
          createdRow = await this.prisma.attentionNotification.create({ data });
        } else {
          const message =
            attentionMailId === null
              ? null
              : await this.templates
                  .attentionEmail(input.type, input.emailVars(locale), locale)
                  .catch(() => {
                    this.warn(`attention template ${input.type}`);
                    return letter;
                  });
          createdRow = await this.prisma.$transaction(async (tx) => {
            // Fan-out follows the comment transaction. A later edit may
            // already have removed this mention and cleared its outbox row.
            if (input.type === "comment.mention") {
              if (!input.boardId || !input.commentId || !input.cardId)
                return null;
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.boardId}, 0))`;
              const current = await tx.comment.findFirst({
                where: {
                  id: input.commentId,
                  cardId: input.cardId,
                  deletedAt: null,
                  card: {
                    deletedAt: null,
                    column: { boardId: input.boardId, deletedAt: null },
                  },
                },
                select: { text: true },
              });
              if (
                !current ||
                !extractMentionUserIds(current.text).includes(recipient.id)
              )
                return null;
            }
            const created = await tx.attentionNotification.create({ data });
            if (attentionMailId === null || message === null) return created;
            await tx.notificationMail.create({
              data: {
                id: attentionMailId,
                kind: "attention",
                requestId: currentRequestId(),
                userId: recipient.id,
                boardIds: input.boardId === null ? [] : [input.boardId],
                message: { to: recipient.email, ...message },
              },
            });
            return created;
          });
        }
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          continue;
        }
        this.warn(`attention ${input.type}`);
        continue;
      }
      if (createdRow === null) continue;
      noteEntity(
        "notification",
        createdRow.id,
        "destination",
        input.boardId ?? undefined,
      );
      noteEntity(
        "email",
        attentionMailId,
        "destination",
        input.boardId ?? undefined,
      );
      created += 1;
      if (!streamContextResolved) {
        streamContextResolved = true;
        try {
          streamContext = (await this.notificationContext([createdRow])).get(
            createdRow.id,
          );
        } catch {
          // The row is committed; a failed context read must not suppress the
          // stream frame or the queued letter. The next list fetch resolves it.
          this.warn("notification stream context");
        }
      }
      const createdDto = toAttentionDto(createdRow, streamContext);
      // INBOX-09: the row is committed, so the recipient's personal stream
      // can show it immediately. Best-effort — a Redis outage must not turn
      // a successful notification into a failed action; the client's poll
      // heals a missed frame.
      this.realtime.publishUser(recipient.id, {
        type: "notification.created",
        item: createdDto,
      });
      if (attentionMailId !== null) void this.delivery.kick();
    }
    return created;
  }

  private async boardTitle(boardId: string): Promise<string | null> {
    const board = await this.prisma.board.findFirst({
      where: { id: boardId, deletedAt: null },
      select: { title: true },
    });
    return board?.title ?? null;
  }

  private async boardAdmins(boardId: string): Promise<AttentionRecipient[]> {
    const now = new Date();
    const rows = await this.prisma.boardMember.findMany({
      where: {
        boardId,
        role: Role.ADMIN,
        ...activeMembershipWhere(now),
      },
      select: { user: { select: RECIPIENT_SELECT } },
    });
    return rows
      .map((row) => row.user)
      .filter((user) => user.disabledAt === null);
  }

  private async members(
    boardId: string,
    userIds: string[],
  ): Promise<AttentionRecipient[]> {
    if (userIds.length === 0) return [];
    const now = new Date();
    const rows = await this.prisma.boardMember.findMany({
      where: {
        boardId,
        userId: { in: [...new Set(userIds)] },
        ...activeMembershipWhere(now),
      },
      select: { user: { select: RECIPIENT_SELECT } },
    });
    return rows
      .map((row) => row.user)
      .filter((user) => user.disabledAt === null);
  }

  private async activeMember(
    boardId: string,
    userId: string,
  ): Promise<AttentionRecipient | null> {
    const rows = await this.members(boardId, [userId]);
    return rows[0] ?? null;
  }

  private async accessibleBoardIds(userId: string): Promise<Set<string>> {
    const rows = await this.prisma.boardMember.findMany({
      where: {
        userId,
        board: { deletedAt: null },
        ...activeMembershipWhere(new Date()),
      },
      select: { boardId: true },
    });
    return new Set(rows.map((row) => row.boardId));
  }

  private notFound(id: string): NotFoundException {
    return new NotFoundException({
      message: "Notification not found",
      code: "not_found",
      resource: "notification",
      notificationId: id,
      retryable: false,
    });
  }

  private warn(scope: string): void {
    this.logger.warn({ event: "attention_delivery_failed", scope });
  }
}

/**
 * Translate the public tab filter into a `type` predicate. System is defined
 * by exclusion so a persisted type that predates the shared map still lands
 * in the same fallback bucket as its DTO category.
 */
function categoryTypeFilter(
  category: NotificationCategoryFilter,
): Prisma.AttentionNotificationWhereInput | null {
  const selected = notificationFilterCategory(category);
  if (selected === null) return null;
  if (selected === "system") {
    return {
      type: {
        notIn: [
          ...NOTIFICATION_TYPES_BY_CATEGORY.mention,
          ...NOTIFICATION_TYPES_BY_CATEGORY.approval,
        ],
      },
    };
  }
  return { type: { in: [...NOTIFICATION_TYPES_BY_CATEGORY[selected]] } };
}

/** Fold one grouped-by-type result into the four public counts. */
function countCategories(
  grouped: ReadonlyArray<{ type: string; _count: { _all: number } }>,
): AttentionNotificationCounts {
  const counts: AttentionNotificationCounts = {
    all: 0,
    mentions: 0,
    approvals: 0,
    system: 0,
  };
  for (const group of grouped) {
    const count = group._count._all;
    counts.all += count;
    const category: NotificationCategory = notificationCategory(group.type);
    if (category === "mention") counts.mentions += count;
    else if (category === "approval") counts.approvals += count;
    else counts.system += count;
  }
  return counts;
}

/** Types that cannot make sense without one specific card. */
const CARD_REQUIRED_TYPES: ReadonlySet<string> = new Set([
  "comment.mention",
  "agent.blocked",
  "agent.needs_human",
  "claim.expired",
]);

/** `data.cardId` from a legacy row, without trusting malformed JSON. */
function jsonCardId(data: Prisma.JsonValue | null): string | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return null;
  }
  const value = (data as Record<string, unknown>).cardId;
  return typeof value === "string" && value !== "" ? value : null;
}

/** The indexed column wins; the INBOX-06 snapshot covers pre-migration rows. */
function notificationCardId(row: {
  cardId?: string | null;
  data: Prisma.JsonValue | null;
}): string | null {
  return row.cardId ?? jsonCardId(row.data);
}

function cardStateOf(
  row: {
    type: string;
    boardId: string | null;
    cardId?: string | null;
    data: Prisma.JsonValue | null;
  },
  cardById: ReadonlyMap<
    string,
    {
      deletedAt: Date | null;
      archivedAt: Date | null;
      column: { boardId: string; deletedAt: Date | null };
    }
  >,
): AttentionNotificationCardState | null {
  const cardId = notificationCardId(row);
  if (cardId === null) {
    // A legacy mention/agent/claim row without any card reference cannot be
    // navigated anywhere; render it as a deleted card rather than a dead link.
    return CARD_REQUIRED_TYPES.has(row.type) ? "deleted" : null;
  }
  const card = cardById.get(cardId);
  if (
    card === undefined ||
    card.deletedAt !== null ||
    // DELETE_COLUMN stamps active cards with `deletedAt` and moves archived
    // cards into the invisible orphan column. An archived card is alive: its
    // column being soft-deleted is not a card tombstone.
    (card.column.deletedAt !== null && card.archivedAt === null) ||
    card.column.boardId !== row.boardId
  ) {
    return "deleted";
  }
  return "live";
}

function toAttentionDto(
  row: {
    id: string;
    type: string;
    boardId: string | null;
    cardId?: string | null;
    title: string;
    body: string | null;
    data: Prisma.JsonValue | null;
    readAt: Date | null;
    createdAt: Date;
  },
  context?: NotificationContext,
): AttentionNotificationDto {
  const cardId = context?.cardId ?? notificationCardId(row);
  return {
    id: row.id,
    type: row.type as AttentionNotificationType,
    category: notificationCategory(row.type),
    boardId: row.boardId,
    cardId,
    ...(context?.cardIssueKey !== undefined
      ? { cardIssueKey: context.cardIssueKey }
      : {}),
    // A freshly-created streamed row was verified live by its producer; the
    // next list fetch supplies the authoritative state.
    cardState: context?.cardState ?? (cardId === null ? null : "live"),
    boardArchived: context?.boardArchived ?? false,
    ...(context?.cardTitle !== undefined
      ? { cardTitle: context.cardTitle }
      : {}),
    title: row.title,
    body: row.body,
    data:
      typeof row.data === "object" && row.data !== null
        ? (row.data as Record<string, unknown>)
        : null,
    readAt: row.readAt?.getTime() ?? null,
    createdAt: row.createdAt.getTime(),
  };
}

/** A bounded, human card list: three titles then “and N more”. */
function assignmentCardList(titles: string[], locale: MailLocale): string {
  const shown = titles.slice(0, ASSIGNMENT_TITLE_LIMIT);
  const more = titles.length - shown.length;
  if (more === 0) return shown.join(", ");
  return locale === "ru"
    ? `${shown.join(", ")} и ещё ${more}`
    : `${shown.join(", ")}, and ${more} more`;
}

/** Authenticated in-app body; the attention letter uses `emailVars` instead. */
function assignmentInboxBody(
  input: {
    board: string;
    titles: string[];
    count: number;
    actorName: string | null;
  },
  locale: MailLocale,
): string {
  const ru = locale === "ru";
  const who =
    input.actorName?.trim() || (ru ? "Участник доски" : "A board member");
  const list = assignmentCardList(input.titles, locale);
  if (input.count === 1) {
    return ru
      ? `${who} назначил(а) вам карточку «${list}» на доске «${input.board}». Откройте карточку, чтобы посмотреть детали.`
      : `${who} assigned you a card “${list}” on board “${input.board}”. Open the card to see the details.`;
  }
  // Neutral count wording: “новые карточки (21)” stays grammatical for every
  // Russian plural form instead of producing “21 карточек”.
  return ru
    ? `${who} назначил(а) вам новые карточки (${input.count}) на доске «${input.board}»: ${list}. Откройте доску с фильтром по вашим карточкам.`
    : `${who} assigned you ${input.count} cards on board “${input.board}”: ${list}. Open the board filtered to your cards.`;
}

function parseLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(raw), 1), MAX_LIMIT);
}

interface AttentionCursor {
  at: Date;
  id: string;
}

function parseCursor(raw: string): AttentionCursor {
  const match = /^(\d+):(.+)$/.exec(raw);
  if (match === null) {
    throw new BadRequestException("cursor is malformed");
  }
  const at = Number(match[1]);
  if (!Number.isSafeInteger(at) || at > MAX_CURSOR_MS) {
    throw new BadRequestException("cursor is malformed");
  }
  return { at: new Date(at), id: match[2]! };
}

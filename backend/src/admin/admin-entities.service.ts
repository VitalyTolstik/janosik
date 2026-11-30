import { Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type {
  AdminActivityRowDto,
  AdminAnnouncementDto,
  AdminAttachmentRowDto,
  AdminBoardDetailDto,
  AdminBoardEpicRowDto,
  AdminBoardMemberRowDto,
  AdminCardDetailDto,
  AdminCardLabelRowDto,
  AdminCardLinkRowDto,
  AdminCardRowDto,
  AdminChecklistItemRowDto,
  AdminChecklistRowDto,
  AdminColumnRowDto,
  AdminCommandRowDto,
  AdminDetailWindowDto,
  AdminEntity,
  AdminEntityRowMap,
  AdminGlobalSearchDto,
  AdminLabelRowDto,
  AdminPage,
  AdminSessionRowDto,
  AdminTokenRowDto,
  AdminUserDetailDto,
  AdminUserRowDto,
} from "@janosik/shared";
import {
  ADMIN_DETAIL_LIMITS,
  ADMIN_PAGE_LIMITS,
  countEpicProgress,
  readBoardWorkflow,
} from "@janosik/shared";
import { PrismaService } from "@/common/prisma/prisma.service";
import { commandDetailMap } from "@/commands/command-detail-store";
import {
  isCommentActivity,
  visibleActivityIdPage,
} from "@/activity/activity-visibility";
import type {
  AdminCardDetailQueryDto,
  AdminUserDetailQueryDto,
} from "./dto/admin-detail-query.dto";
import type { AdminListQueryDto } from "./dto/admin-list-query.dto";
import { auditIdsForCommands } from "./audit-correlation";
import {
  ADMIN_COMMENT_ROW_SELECT,
  toAdminCommentRow,
} from "./admin-comment-row";
import { AdminService } from "./admin.service";
import { CommsService } from "./comms.service";

/**
 * Admin v2 (TASK-48): full Prisma coverage for the support panel.
 *
 * `AdminService` keeps the ten original typed listings and every mutation;
 * this service adds the missing entity listings (columns, labels, checklists,
 * links, members, attachments, activity), the entity detail graphs and the
 * cross-entity search behind the omnibox. The generic `listEntity` switch is
 * the only place that maps an `AdminEntity` name to a query — the wire shape
 * per entity stays a typed DTO from `@janosik/shared`.
 */

/** Page window shared by every listing (clamped, never dumps whole tables). */
function window(query: AdminListQueryDto): { limit: number; offset: number } {
  const limit = Math.min(
    Math.max(query.limit ?? ADMIN_PAGE_LIMITS.default, ADMIN_PAGE_LIMITS.min),
    ADMIN_PAGE_LIMITS.max,
  );
  return {
    limit,
    offset: Math.min(
      Math.max(query.offset ?? 0, 0),
      ADMIN_PAGE_LIMITS.maxOffset,
    ),
  };
}

/** Clamped window of a detail tab (TASK-176.3). */
function detailWindow(
  query: { limit?: number; offset?: number },
  defaultLimit: number,
): { limit: number; offset: number } {
  const limit = Math.min(
    Math.max(query.limit ?? defaultLimit, ADMIN_PAGE_LIMITS.min),
    ADMIN_DETAIL_LIMITS.max,
  );
  const offset = Math.min(
    Math.max(query.offset ?? 0, 0),
    ADMIN_DETAIL_LIMITS.maxOffset,
  );
  return { limit, offset };
}

/** Honest `N of M` window: `total` is never the length of this response. */
function windowOf(
  offset: number,
  limit: number,
  total: number,
  loaded: number,
  includeDeleted: boolean,
  anchor: string | null = null,
): AdminDetailWindowDto {
  return {
    offset,
    limit,
    total,
    // The offset is capped (TASK-176.3): stop offering `Load more` at the
    // cap instead of sending an offset the query DTO would reject.
    hasMore:
      offset + limit < ADMIN_DETAIL_LIMITS.maxOffset && offset + loaded < total,
    includeDeleted,
    anchor,
  };
}

/** Where the window around an anchored row starts. */
function centredOffset(index: number, limit: number): number {
  return Math.min(
    Math.max(index - Math.floor(limit / 2), 0),
    ADMIN_DETAIL_LIMITS.maxOffset,
  );
}

const MS = (value: Date | null): number | null =>
  value ? value.getTime() : null;

/** Search helper: insensitive `contains` for every OR branch. */
function like(value: string): Prisma.StringFilter {
  return { contains: value, mode: "insensitive" };
}

/**
 * Card relation scope for the structural filters (TASK-176.6). `boardId`
 * reaches the card through its column, `labelId` through its label links, so
 * a row from another board can never satisfy the same query by coincidence.
 */
function cardScope(query: AdminListQueryDto): Prisma.CardWhereInput | null {
  const scope: Prisma.CardWhereInput = {};
  if (query.cardId) scope.id = query.cardId;
  if (query.columnId) scope.columnId = query.columnId;
  if (query.boardId) scope.column = { boardId: query.boardId };
  if (query.singleLabelId)
    scope.labels = { some: { labelId: query.singleLabelId } };
  return Object.keys(scope).length === 0 ? null : scope;
}

interface CardRowJoin {
  id: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  deletedAt: Date | null;
  columnId: string;
  priority: string | null;
  dueDate: Date | null;
  assignee: { id: string; email: string; displayName: string | null } | null;
  column: { title: string; boardId: string; board: { title: string } };
  comments: Array<{ id: string }>;
}

function toCardRow(card: CardRowJoin): AdminCardRowDto {
  return {
    id: card.id,
    title: card.title,
    boardId: card.column.boardId,
    boardTitle: card.column.board.title,
    columnId: card.columnId,
    columnTitle: card.column.title,
    commentIds: card.comments.map((comment) => comment.id),
    createdAt: card.createdAt.getTime(),
    updatedAt: card.updatedAt.getTime(),
    priority: card.priority,
    dueDate: MS(card.dueDate),
    assigneeId: card.assignee?.id ?? null,
    assigneeEmail: card.assignee?.email ?? null,
    archivedAt: MS(card.archivedAt),
    deletedAt: MS(card.deletedAt),
  };
}

const CARD_ROW_SELECT = {
  id: true,
  title: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
  deletedAt: true,
  columnId: true,
  priority: true,
  dueDate: true,
  assignee: {
    select: { id: true, email: true, displayName: true },
  },
  column: {
    select: { title: true, boardId: true, board: { select: { title: true } } },
  },
  comments: {
    where: { deletedAt: null },
    orderBy: { createdAt: "asc" as const },
    select: { id: true },
  },
} satisfies Prisma.CardSelect;

@Injectable()
export class AdminEntitiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: AdminService,
    private readonly comms: CommsService,
  ) {}

  async listEntity<E extends AdminEntity>(
    entity: E,
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminEntityRowMap[E]>> {
    switch (entity) {
      case "users":
        return (await this.admin.listUsers(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "boards":
        return (await this.admin.listBoards(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "cards":
        return (await this.admin.listCards(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "comments":
        return (await this.admin.listComments(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "sessions":
        return (await this.admin.listSessions(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "tokens":
        return (await this.admin.listTokens(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "commands":
        return (await this.admin.listCommands(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "audit":
        return (await this.admin.listAudit(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "admins":
        throw new NotFoundException(
          "Masters keep their owner-only endpoint: GET /admin/admins",
        );
      case "boardMembers":
        return (await this.listBoardMembers(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "columns":
        return (await this.listColumns(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "cardLinks":
        return (await this.listCardLinks(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "labels":
        return (await this.listLabels(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "cardLabels":
        return (await this.listCardLabels(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "checklists":
        return (await this.listChecklists(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "checklistItems":
        return (await this.listChecklistItems(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "attachments":
        return (await this.listAttachments(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "activity":
        return (await this.listActivity(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      case "announcements":
        return (await this.listAnnouncements(query)) as AdminPage<
          AdminEntityRowMap[E]
        >;
      default:
        throw new NotFoundException(`Unknown entity: ${String(entity)}`);
    }
  }

  // ------------------------------------------------------------- new lists

  async listBoardMembers(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminBoardMemberRowDto>> {
    const where: Prisma.BoardMemberWhereInput = {};
    if (query.boardId) where.boardId = query.boardId;
    if (query.search) {
      const roleHit = (["ADMIN", "MEMBER", "VIEWER"] as const).find(
        (role) => role.toLowerCase() === query.search?.toLowerCase(),
      );
      where.OR = [
        { id: { contains: query.search } },
        { boardId: { contains: query.search } },
        { userId: { contains: query.search } },
        { board: { title: like(query.search) } },
        { user: { email: like(query.search) } },
        { user: { displayName: like(query.search) } },
        { invitedBy: { email: like(query.search) } },
      ];
      if (roleHit) where.OR.push({ role: roleHit });
    }
    if (query.status === "active") {
      where.acceptedAt = { not: null };
    }
    if (query.status === "disabled") {
      // Pending invitations.
      where.acceptedAt = null;
    }

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.boardMember.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: offset,
        take: limit,
        select: {
          id: true,
          userId: true,
          role: true,
          expiresAt: true,
          acceptedAt: true,
          createdAt: true,
          boardId: true,
          invitedById: true,
          board: { select: { title: true, deletedAt: true } },
          user: {
            select: { email: true, displayName: true, disabledAt: true },
          },
          invitedBy: { select: { email: true } },
        },
      }),
      this.prisma.boardMember.count({ where }),
    ]);

    return {
      items: items.map((member) => ({
        id: member.id,
        boardId: member.boardId,
        boardTitle: member.board.title,
        boardDeletedAt: MS(member.board.deletedAt),
        userId: member.userId,
        userEmail: member.user.email,
        userDisplayName: member.user.displayName,
        userDisabledAt: MS(member.user.disabledAt),
        role: member.role,
        expiresAt: MS(member.expiresAt),
        acceptedAt: MS(member.acceptedAt),
        invitedById: member.invitedById,
        invitedByEmail: member.invitedBy?.email ?? null,
        createdAt: member.createdAt.getTime(),
      })),
      total,
      limit,
      offset,
    };
  }

  async listColumns(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminColumnRowDto>> {
    const where: Prisma.ColumnWhereInput = {};
    if (query.boardId) where.boardId = query.boardId;
    if (query.columnId) where.id = query.columnId;
    if (query.cardId) where.cards = { some: { id: query.cardId } };
    if (query.singleLabelId) {
      where.board = { labels: { some: { id: query.singleLabelId } } };
    }
    if (query.search) {
      where.OR = [
        { id: { contains: query.search } },
        { title: like(query.search) },
        { boardId: { contains: query.search } },
        { board: { title: like(query.search) } },
      ];
    }
    if (query.status === "active") where.deletedAt = null;
    if (query.status === "deleted") where.deletedAt = { not: null };

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.column.findMany({
        where,
        orderBy: { updatedAt: "desc" },
        skip: offset,
        take: limit,
        select: {
          id: true,
          title: true,
          wipLimit: true,
          position: true,
          deletedAt: true,
          version: true,
          createdAt: true,
          updatedAt: true,
          boardId: true,
          board: { select: { title: true } },
        },
      }),
      this.prisma.column.count({ where }),
    ]);

    // Count only the columns on this page; a global `_count` would scan every
    // card before the page is known. See the labels list below.
    const counts =
      items.length === 0
        ? []
        : await this.prisma.card.groupBy({
            by: ["columnId"],
            where: {
              columnId: { in: items.map((column) => column.id) },
              deletedAt: null,
            },
            _count: { _all: true },
          });
    const cardCounts = new Map(
      counts.map((row) => [row.columnId, row._count._all]),
    );

    return {
      items: items.map((column) => ({
        id: column.id,
        boardId: column.boardId,
        boardTitle: column.board.title,
        title: column.title,
        wipLimit: column.wipLimit,
        position: column.position,
        cardCount: cardCounts.get(column.id) ?? 0,
        deletedAt: MS(column.deletedAt),
        version: column.version,
        createdAt: column.createdAt.getTime(),
        updatedAt: column.updatedAt.getTime(),
      })),
      total,
      limit,
      offset,
    };
  }

  async listCardLinks(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminCardLinkRowDto>> {
    const where: Prisma.CardLinkWhereInput = {};
    if (query.boardId) where.boardId = query.boardId;
    if (query.type?.length) where.type = { in: query.type };
    if (query.cardId) {
      where.AND = [
        {
          OR: [{ fromCardId: query.cardId }, { toCardId: query.cardId }],
        },
      ];
    }
    if (query.search) {
      where.OR = [
        { id: { contains: query.search } },
        { type: like(query.search) },
        { boardId: { contains: query.search } },
        { fromCardId: { contains: query.search } },
        { toCardId: { contains: query.search } },
        { board: { title: like(query.search) } },
        { fromCard: { title: like(query.search) } },
        { toCard: { title: like(query.search) } },
      ];
    }
    if (query.status === "active") where.deletedAt = null;
    if (query.status === "deleted") where.deletedAt = { not: null };

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.cardLink.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: offset,
        take: limit,
        select: {
          id: true,
          type: true,
          position: true,
          deletedAt: true,
          createdAt: true,
          boardId: true,
          fromCardId: true,
          toCardId: true,
          board: { select: { title: true } },
          fromCard: { select: { title: true } },
          toCard: { select: { title: true } },
        },
      }),
      this.prisma.cardLink.count({ where }),
    ]);

    return {
      items: items.map((link) => ({
        id: link.id,
        boardId: link.boardId,
        boardTitle: link.board.title,
        fromCardId: link.fromCardId,
        fromCardTitle: link.fromCard.title,
        toCardId: link.toCardId,
        toCardTitle: link.toCard.title,
        type: link.type,
        position: link.position,
        deletedAt: MS(link.deletedAt),
        createdAt: link.createdAt.getTime(),
      })),
      total,
      limit,
      offset,
    };
  }

  async listLabels(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminLabelRowDto>> {
    const where: Prisma.LabelWhereInput = {};
    if (query.boardId) where.boardId = query.boardId;
    if (query.singleLabelId) where.id = query.singleLabelId;
    if (query.cardId || query.columnId) {
      where.cards = {
        some: {
          ...(query.cardId ? { cardId: query.cardId } : {}),
          ...(query.columnId ? { card: { columnId: query.columnId } } : {}),
        },
      };
    }
    if (query.search) {
      where.OR = [
        { id: { contains: query.search } },
        { name: like(query.search) },
        { color: like(query.search) },
        { boardId: { contains: query.search } },
        { board: { title: like(query.search) } },
      ];
    }
    if (query.status === "active") where.deletedAt = null;
    if (query.status === "deleted") where.deletedAt = { not: null };

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.label.findMany({
        where,
        orderBy: [{ boardId: "asc" }, { position: "asc" }],
        skip: offset,
        take: limit,
        select: {
          id: true,
          name: true,
          color: true,
          position: true,
          deletedAt: true,
          version: true,
          boardId: true,
          board: { select: { title: true } },
        },
      }),
      this.prisma.label.count({ where }),
    ]);

    // Count only the labels on this page. Prisma's `_count` aggregates every
    // label in the table before the page is known, which scans the whole
    // CardLabel relation at 25k. This page-scoped group uses the
    // CardLabel(labelId, cardId) and Card(id, deletedAt) indexes.
    const counts =
      items.length === 0
        ? []
        : await this.prisma.cardLabel.groupBy({
            by: ["labelId"],
            where: {
              labelId: { in: items.map((label) => label.id) },
              card: { deletedAt: null },
            },
            _count: { _all: true },
          });
    const cardCounts = new Map(
      counts.map((row) => [row.labelId, row._count._all]),
    );

    return {
      items: items.map((label) => ({
        id: label.id,
        boardId: label.boardId,
        boardTitle: label.board.title,
        name: label.name,
        color: label.color,
        position: label.position,
        cardCount: cardCounts.get(label.id) ?? 0,
        deletedAt: MS(label.deletedAt),
        version: label.version,
      })),
      total,
      limit,
      offset,
    };
  }

  async listCardLabels(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminCardLabelRowDto>> {
    const where: Prisma.CardLabelWhereInput = {};
    if (query.singleLabelId) where.labelId = query.singleLabelId;
    if (query.cardId) where.cardId = query.cardId;
    if (query.boardId || query.columnId) {
      where.card = {
        ...(query.columnId ? { columnId: query.columnId } : {}),
        ...(query.boardId ? { column: { boardId: query.boardId } } : {}),
      };
    }
    if (query.search) {
      where.OR = [
        { cardId: { contains: query.search } },
        { labelId: { contains: query.search } },
        { card: { title: like(query.search) } },
        { label: { name: like(query.search) } },
        { card: { column: { board: { title: like(query.search) } } } },
      ];
    }

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.cardLabel.findMany({
        where,
        orderBy: [{ cardId: "asc" }, { position: "asc" }],
        skip: offset,
        take: limit,
        select: {
          cardId: true,
          labelId: true,
          position: true,
          card: {
            select: {
              title: true,
              column: {
                select: { boardId: true, board: { select: { title: true } } },
              },
            },
          },
          label: { select: { name: true, color: true } },
        },
      }),
      this.prisma.cardLabel.count({ where }),
    ]);

    return {
      items: items.map((row) => ({
        cardId: row.cardId,
        cardTitle: row.card.title,
        labelId: row.labelId,
        labelName: row.label.name,
        labelColor: row.label.color,
        boardId: row.card.column.boardId,
        boardTitle: row.card.column.board.title,
        position: row.position,
      })),
      total,
      limit,
      offset,
    };
  }

  async listChecklists(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminChecklistRowDto>> {
    const where: Prisma.ChecklistWhereInput = {};
    const scope = cardScope(query);
    if (scope !== null) where.card = scope;
    if (query.search) {
      where.OR = [
        { id: { contains: query.search } },
        { title: like(query.search) },
        { cardId: { contains: query.search } },
        { card: { title: like(query.search) } },
        { card: { column: { board: { title: like(query.search) } } } },
      ];
    }
    if (query.status === "active") where.deletedAt = null;
    if (query.status === "deleted") where.deletedAt = { not: null };

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.checklist.findMany({
        where,
        orderBy: [{ cardId: "asc" }, { position: "asc" }],
        skip: offset,
        take: limit,
        select: {
          id: true,
          title: true,
          position: true,
          deletedAt: true,
          version: true,
          cardId: true,
          card: {
            select: {
              title: true,
              column: {
                select: { boardId: true, board: { select: { title: true } } },
              },
            },
          },
          items: {
            where: { deletedAt: null },
            select: { done: true },
          },
        },
      }),
      this.prisma.checklist.count({ where }),
    ]);

    return {
      items: items.map((checklist) => ({
        id: checklist.id,
        cardId: checklist.cardId,
        cardTitle: checklist.card.title,
        boardId: checklist.card.column.boardId,
        boardTitle: checklist.card.column.board.title,
        title: checklist.title,
        position: checklist.position,
        itemCount: checklist.items.length,
        doneCount: checklist.items.filter((item) => item.done).length,
        deletedAt: MS(checklist.deletedAt),
        version: checklist.version,
      })),
      total,
      limit,
      offset,
    };
  }

  async listChecklistItems(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminChecklistItemRowDto>> {
    const where: Prisma.ChecklistItemWhereInput = {};
    const scope = cardScope(query);
    if (scope !== null) where.checklist = { card: scope };
    if (query.search) {
      where.OR = [
        { id: { contains: query.search } },
        { text: like(query.search) },
        { checklistId: { contains: query.search } },
        { checklist: { title: like(query.search) } },
        { checklist: { card: { title: like(query.search) } } },
        {
          checklist: {
            card: { column: { board: { title: like(query.search) } } },
          },
        },
      ];
    }
    if (query.status === "active") where.deletedAt = null;
    if (query.status === "deleted") where.deletedAt = { not: null };

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.checklistItem.findMany({
        where,
        orderBy: [{ checklistId: "asc" }, { position: "asc" }],
        skip: offset,
        take: limit,
        select: {
          id: true,
          text: true,
          done: true,
          position: true,
          deletedAt: true,
          version: true,
          checklistId: true,
          checklist: {
            select: {
              title: true,
              cardId: true,
              card: {
                select: {
                  title: true,
                  column: {
                    select: {
                      boardId: true,
                      board: { select: { title: true } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.checklistItem.count({ where }),
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        checklistId: item.checklistId,
        checklistTitle: item.checklist.title,
        cardId: item.checklist.cardId,
        cardTitle: item.checklist.card.title,
        boardId: item.checklist.card.column.boardId,
        boardTitle: item.checklist.card.column.board.title,
        text: item.text,
        done: item.done,
        position: item.position,
        deletedAt: MS(item.deletedAt),
        version: item.version,
      })),
      total,
      limit,
      offset,
    };
  }

  async listAttachments(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminAttachmentRowDto>> {
    const where: Prisma.AttachmentWhereInput = {
      uploadedById: query.uploadedById,
      transcodeStatus: query.transcode,
      mimeFamily: query.mime,
      createdAt: this.admin.dateRange(query),
    };
    if (query.boardId) where.boardId = query.boardId;
    if (query.cardId) where.cardId = query.cardId;
    if (query.columnId || query.singleLabelId) {
      where.card = {
        ...(query.columnId ? { columnId: query.columnId } : {}),
        ...(query.singleLabelId
          ? { labels: { some: { labelId: query.singleLabelId } } }
          : {}),
      };
    }
    if (query.search) {
      where.OR = [
        { id: { contains: query.search } },
        { fileName: like(query.search) },
        { storedName: like(query.search) },
        { mimeType: like(query.search) },
        { cardId: { contains: query.search } },
        { boardId: { contains: query.search } },
        { card: { title: like(query.search) } },
        { uploadedBy: { email: like(query.search) } },
      ];
    }
    if (query.status === "active") where.deletedAt = null;
    if (query.status === "deleted") where.deletedAt = { not: null };

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.attachment.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: offset,
        take: limit,
        select: ATTACHMENT_SELECT,
      }),
      this.prisma.attachment.count({ where }),
    ]);

    return {
      items: items.map(toAttachmentRow),
      total,
      limit,
      offset,
    };
  }

  async listActivity(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminActivityRowDto>> {
    const { limit, offset } = window(query);
    // TASK-185.2: the live-comment predicate runs inside the ID/count query,
    // so a deleted edit cannot occupy a slot or inflate the total. Admin
    // search/facets stay exact because they are part of the same SQL page.
    const { ids, total } = await visibleActivityIdPage(
      this.prisma,
      {
        ...(query.boardId ? { boardId: query.boardId } : {}),
        ...(query.cardId ? { cardId: query.cardId } : {}),
        ...(query.actorId ? { actorIds: query.actorId } : {}),
        ...(query.type ? { types: query.type } : {}),
        ...(query.columnId ? { columnId: query.columnId } : {}),
        ...(query.singleLabelId ? { labelId: query.singleLabelId } : {}),
        ...(query.search ? { search: query.search } : {}),
        ...(query.from !== undefined ? { from: new Date(query.from) } : {}),
        ...(query.to !== undefined ? { to: new Date(query.to) } : {}),
      },
      limit,
      offset,
    );
    const rows =
      ids.length === 0
        ? []
        : await this.prisma.activity.findMany({
            where: { id: { in: ids } },
            select: ACTIVITY_SELECT,
          });
    const byId = new Map(rows.map((row) => [row.id, row] as const));

    return {
      items: ids.flatMap((id) => {
        const entry = byId.get(id);
        return entry ? [toActivityRow(entry)] : [];
      }),
      total,
      limit,
      offset,
    };
  }

  // ------------------------------------------------------- announcements

  /** `GET /admin/entities/announcements` — the announcement/news history. */
  async listAnnouncements(
    query: AdminListQueryDto,
  ): Promise<AdminPage<AdminAnnouncementDto>> {
    const where: Prisma.AnnouncementWhereInput = {};
    if (query.search) {
      where.OR = [
        { id: { contains: query.search } },
        { title: like(query.search) },
        { body: like(query.search) },
        { createdBy: like(query.search) },
        {
          translations: {
            some: {
              OR: [{ title: like(query.search) }, { body: like(query.search) }],
            },
          },
        },
      ];
    }
    if (query.status === "active") where.active = true;
    if (query.status === "disabled" || query.status === "deleted") {
      where.active = false;
    }

    const { limit, offset } = window(query);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.announcement.findMany({
        where,
        include: { translations: true },
        orderBy: { createdAt: "desc" },
        skip: offset,
        take: limit,
      }),
      this.prisma.announcement.count({ where }),
    ]);

    return {
      items: items.map((row) => this.comms.toAnnouncement(row)),
      total,
      limit,
      offset,
    };
  }

  // ---------------------------------------------------------------- search

  /** Cross-entity top matches for the omnibox (`GET /admin/search`). */
  async globalSearch(rawQuery: string): Promise<AdminGlobalSearchDto> {
    const q = rawQuery.trim();
    if (!q) {
      return {
        users: [],
        boards: [],
        cards: [],
        comments: [],
        attachments: [],
        labels: [],
      };
    }
    const idMatch = { contains: q };
    const [users, boards, cards, comments, attachments, labels] =
      await this.prisma.$transaction([
        this.prisma.user.findMany({
          where: {
            OR: [{ id: idMatch }, { email: like(q) }, { displayName: like(q) }],
          },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: {
            id: true,
            email: true,
            displayName: true,
            createdAt: true,
            disabledAt: true,
            emailVerifiedAt: true,
          },
        }),
        this.prisma.board.findMany({
          where: {
            OR: [
              { id: idMatch },
              { title: like(q) },
              { members: { some: { user: { email: like(q) } } } },
            ],
          },
          orderBy: { updatedAt: "desc" },
          take: 5,
          select: {
            id: true,
            title: true,
            createdAt: true,
            updatedAt: true,
            archivedAt: true,
            deletedAt: true,
            members: {
              where: { role: "ADMIN", acceptedAt: { not: null } },
              orderBy: { createdAt: "asc" },
              take: 1,
              select: { userId: true, user: { select: { email: true } } },
            },
          },
        }),
        this.prisma.card.findMany({
          where: {
            OR: [
              { id: idMatch },
              { title: like(q) },
              { description: like(q) },
              { comments: { some: { text: like(q) } } },
              { labels: { some: { label: { name: like(q) } } } },
              {
                assignee: {
                  OR: [{ email: like(q) }, { displayName: like(q) }],
                },
              },
            ],
          },
          orderBy: { updatedAt: "desc" },
          take: 8,
          select: CARD_ROW_SELECT,
        }),
        this.prisma.comment.findMany({
          where: {
            OR: [
              { id: idMatch },
              { text: like(q) },
              { author: { email: like(q) } },
            ],
          },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: ADMIN_COMMENT_ROW_SELECT,
        }),
        this.prisma.attachment.findMany({
          where: {
            OR: [
              { id: idMatch },
              { fileName: like(q) },
              { storedName: like(q) },
            ],
          },
          orderBy: { createdAt: "desc" },
          take: 4,
          select: ATTACHMENT_SELECT,
        }),
        this.prisma.label.findMany({
          where: {
            OR: [
              { id: idMatch },
              { name: like(q) },
              { board: { title: like(q) } },
            ],
          },
          orderBy: [{ boardId: "asc" as const }, { position: "asc" as const }],
          take: 4,
          select: {
            id: true,
            name: true,
            color: true,
            position: true,
            deletedAt: true,
            version: true,
            boardId: true,
            board: { select: { title: true } },
            _count: {
              select: { cards: { where: { card: { deletedAt: null } } } },
            },
          },
        }),
      ]);

    return {
      users: users.map((user) => ({
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        createdAt: user.createdAt.getTime(),
        disabledAt: MS(user.disabledAt),
        emailVerifiedAt: MS(user.emailVerifiedAt),
      })),
      boards: boards.map((board) => ({
        id: board.id,
        title: board.title,
        userId: board.members[0]?.userId ?? null,
        ownerEmail: board.members[0]?.user.email ?? null,
        createdAt: board.createdAt.getTime(),
        updatedAt: board.updatedAt.getTime(),
        archivedAt: MS(board.archivedAt),
        deletedAt: MS(board.deletedAt),
      })),
      cards: cards.map(toCardRow),
      comments: comments.map(toAdminCommentRow),
      attachments: attachments.map(toAttachmentRow),
      labels: labels.map((label) => ({
        id: label.id,
        boardId: label.boardId,
        boardTitle: label.board.title,
        name: label.name,
        color: label.color,
        position: label.position,
        cardCount: label._count.cards,
        deletedAt: MS(label.deletedAt),
        version: label.version,
      })),
    };
  }

  // --------------------------------------------------------------- details

  /**
   * `GET /admin/users/:id/detail` — the full user graph, windowed (TASK-176.3).
   * Every tab list is a page: its `windows.<tab>` carries the exact server
   * total, so the UI never presents a sample as a complete list. The
   * moderation tabs default to live rows; `includeDeleted` adds the hidden
   * ones without letting them push live rows out of the window.
   */
  async userDetail(
    userId: string,
    query: AdminUserDetailQueryDto = {},
  ): Promise<AdminUserDetailDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        displayName: true,
        createdAt: true,
        disabledAt: true,
        emailVerifiedAt: true,
      },
    });
    if (!user) throw new NotFoundException("User not found");

    const section = query.section;
    const includeDeleted = query.includeDeleted === true;
    const { limit, offset } = detailWindow(query, ADMIN_DETAIL_LIMITS.user);
    const now = new Date();
    const createCommands = {
      actorId: userId,
      type: { in: ["ADD_CARD", "DUPLICATE_CARD"] },
    } satisfies Prisma.CommandWhereInput;
    const wants = (key: string) => section === undefined || section === key;
    // TASK-185.2: the exact total and the page both come from the visible-ID
    // query; deleted comment edits never enter either.
    const activityPage = await visibleActivityIdPage(
      this.prisma,
      { actorIds: [userId] },
      limit,
      offset,
    );

    const [
      membershipsTotal,
      createCommandsTotal,
      cardsAssigned,
      commentsLive,
      commentsDeleted,
      attachmentsLive,
      attachmentsDeleted,
      sessionsLive,
      sessionsHidden,
      tokensLive,
      tokensHidden,
      commandCount,
      boardCount,
    ] = await this.prisma.$transaction([
      this.prisma.boardMember.count({ where: { userId } }),
      this.prisma.command.count({ where: createCommands }),
      this.prisma.card.count({
        where: { assigneeId: userId, deletedAt: null },
      }),
      this.prisma.comment.count({
        where: { authorId: userId, deletedAt: null },
      }),
      this.prisma.comment.count({
        where: { authorId: userId, deletedAt: { not: null } },
      }),
      this.prisma.attachment.count({
        where: { uploadedById: userId, deletedAt: null },
      }),
      this.prisma.attachment.count({
        where: { uploadedById: userId, deletedAt: { not: null } },
      }),
      this.prisma.refreshToken.count({
        where: { userId, revokedAt: null, expiresAt: { gt: now } },
      }),
      this.prisma.refreshToken.count({
        where: {
          userId,
          OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }],
        },
      }),
      this.prisma.apiToken.count({ where: { userId, revokedAt: null } }),
      this.prisma.apiToken.count({
        where: { userId, revokedAt: { not: null } },
      }),
      this.prisma.command.count({ where: { actorId: userId } }),
      this.prisma.boardMember.count({
        where: {
          userId,
          acceptedAt: { not: null },
          board: { deletedAt: null },
        },
      }),
    ]);

    const [
      memberships,
      createCommandPage,
      assignedCards,
      comments,
      attachments,
      sessions,
      tokens,
      recentCommands,
      recentActivity,
    ] = await Promise.all([
      wants("memberships")
        ? this.prisma.boardMember.findMany({
            where: { userId },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: offset,
            take: limit,
            select: {
              id: true,
              role: true,
              acceptedAt: true,
              expiresAt: true,
              createdAt: true,
              boardId: true,
              invitedById: true,
              board: { select: { title: true, deletedAt: true } },
              invitedBy: { select: { email: true } },
            },
          })
        : Promise.resolve([]),
      wants("cards")
        ? this.prisma.command.findMany({
            where: createCommands,
            orderBy: { seq: "desc" },
            skip: offset,
            take: limit,
            select: { payload: true },
          })
        : Promise.resolve([]),
      wants("assignedCards")
        ? this.prisma.card.findMany({
            where: { assigneeId: userId, deletedAt: null },
            select: CARD_ROW_SELECT,
            orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
            skip: offset,
            take: limit,
          })
        : Promise.resolve([]),
      wants("comments")
        ? this.prisma.comment.findMany({
            where: {
              authorId: userId,
              ...(includeDeleted ? {} : { deletedAt: null }),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: offset,
            take: limit,
            select: ADMIN_COMMENT_ROW_SELECT,
          })
        : Promise.resolve([]),
      wants("attachments")
        ? this.prisma.attachment.findMany({
            where: {
              uploadedById: userId,
              ...(includeDeleted ? {} : { deletedAt: null }),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: offset,
            take: limit,
            select: ATTACHMENT_SELECT,
          })
        : Promise.resolve([]),
      wants("sessions")
        ? this.prisma.refreshToken.findMany({
            where: includeDeleted
              ? { userId }
              : { userId, revokedAt: null, expiresAt: { gt: now } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: offset,
            take: limit,
            select: SESSION_SELECT,
          })
        : Promise.resolve([]),
      wants("tokens")
        ? this.prisma.apiToken.findMany({
            where: includeDeleted ? { userId } : { userId, revokedAt: null },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: offset,
            take: limit,
            select: TOKEN_SELECT,
          })
        : Promise.resolve([]),
      wants("commands")
        ? this.prisma.command.findMany({
            where: { actorId: userId },
            orderBy: [{ seq: "desc" }],
            skip: offset,
            take: limit,
            select: COMMAND_SELECT,
          })
        : Promise.resolve([]),
      wants("activity") && activityPage.ids.length > 0
        ? this.prisma.activity.findMany({
            where: { id: { in: activityPage.ids } },
            select: ACTIVITY_SELECT,
          })
        : Promise.resolve([]),
    ]);

    const activityById = new Map(
      recentActivity.map((row) => [row.id, row] as const),
    );
    const orderedActivity = activityPage.ids.flatMap((id) => {
      const row = activityById.get(id);
      return row ? [toActivityRow(row)] : [];
    });

    // Created cards are a window over the user's create commands: the total
    // is the exact number of recorded creates, not the length of a card page.
    const createdIds = [
      ...new Set(
        createCommandPage
          .map((row) => (row.payload as Record<string, unknown>).newCardId)
          .filter((value): value is string => typeof value === "string"),
      ),
    ];
    const createdRows =
      createdIds.length === 0
        ? []
        : await this.prisma.card.findMany({
            where: { id: { in: createdIds } },
            select: CARD_ROW_SELECT,
          });
    const createdById = new Map(
      createdRows.map((row) => [row.id, row] as const),
    );
    const createdCards = createdIds.flatMap((id) => {
      const row = createdById.get(id);
      return row ? [toCardRow(row)] : [];
    });

    const userRow: AdminUserRowDto = {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      createdAt: user.createdAt.getTime(),
      disabledAt: MS(user.disabledAt),
      emailVerifiedAt: MS(user.emailVerifiedAt),
    };
    const commentsTotal = commentsLive + (includeDeleted ? commentsDeleted : 0);
    const attachmentsTotal =
      attachmentsLive + (includeDeleted ? attachmentsDeleted : 0);
    const sessionsTotal = sessionsLive + (includeDeleted ? sessionsHidden : 0);
    const tokensTotal = tokensLive + (includeDeleted ? tokensHidden : 0);

    return {
      user: userRow,
      counters: {
        boards: boardCount,
        cardsCreated: createCommandsTotal,
        cardsAssigned,
        comments: commentsLive,
        attachments: attachmentsLive,
        sessions: sessionsLive,
        tokens: tokensLive,
        commands: commandCount,
      },
      windows: {
        memberships: windowOf(
          offset,
          limit,
          membershipsTotal,
          memberships.length,
          false,
        ),
        cards: windowOf(
          offset,
          limit,
          createCommandsTotal,
          createdCards.length,
          false,
        ),
        assignedCards: windowOf(
          offset,
          limit,
          cardsAssigned,
          assignedCards.length,
          false,
        ),
        comments: windowOf(
          offset,
          limit,
          commentsTotal,
          comments.length,
          includeDeleted,
        ),
        attachments: windowOf(
          offset,
          limit,
          attachmentsTotal,
          attachments.length,
          includeDeleted,
        ),
        sessions: windowOf(
          offset,
          limit,
          sessionsTotal,
          sessions.length,
          includeDeleted,
        ),
        tokens: windowOf(
          offset,
          limit,
          tokensTotal,
          tokens.length,
          includeDeleted,
        ),
        commands: windowOf(
          offset,
          limit,
          commandCount,
          recentCommands.length,
          false,
        ),
        activity: windowOf(
          offset,
          limit,
          activityPage.total,
          recentActivity.length,
          false,
        ),
      },
      hidden: {
        comments: commentsDeleted,
        attachments: attachmentsDeleted,
        sessions: sessionsHidden,
        tokens: tokensHidden,
      },
      memberships: memberships.map((membership) => ({
        id: membership.id,
        boardId: membership.boardId,
        boardTitle: membership.board.title,
        boardDeletedAt: MS(membership.board.deletedAt),
        role: membership.role,
        acceptedAt: MS(membership.acceptedAt),
        expiresAt: MS(membership.expiresAt),
        invitedById: membership.invitedById,
        invitedByEmail: membership.invitedBy?.email ?? null,
        createdAt: membership.createdAt.getTime(),
      })),
      createdCards,
      assignedCards: assignedCards.map(toCardRow),
      comments: comments.map(toAdminCommentRow),
      attachments: attachments.map(toAttachmentRow),
      sessions: sessions.map(toSessionRow),
      tokens: tokens.map(toTokenRow),
      recentCommands: recentCommands.map(toCommandRow),
      recentActivity: orderedActivity,
    };
  }

  /**
   * `GET /admin/cards/:id/detail` — the full card graph with windowed
   * comments, attachments and timeline (TASK-176.3). Soft-deleted rows are
   * excluded by default; `includeDeleted` adds them and an `anchor` centres
   * the window on the comment/attachment a search result pointed at.
   */
  async cardDetail(
    cardId: string,
    query: AdminCardDetailQueryDto = {},
  ): Promise<AdminCardDetailDto> {
    const card = await this.prisma.card.findUnique({
      where: { id: cardId },
      select: {
        id: true,
        title: true,
        description: true,
        coverType: true,
        coverValue: true,
        dueDate: true,
        priority: true,
        assignee: { select: { id: true, email: true, displayName: true } },
        archivedAt: true,
        deletedAt: true,
        version: true,
        position: true,
        attachmentCount: true,
        createdAt: true,
        updatedAt: true,
        lastActorId: true,
        columnId: true,
        column: {
          select: {
            title: true,
            boardId: true,
            board: { select: { title: true } },
          },
        },
        labels: {
          orderBy: { position: "asc" },
          select: {
            position: true,
            label: { select: { id: true, name: true, color: true } },
          },
        },
        checklists: {
          orderBy: { position: "asc" },
          select: {
            id: true,
            title: true,
            position: true,
            deletedAt: true,
            items: {
              orderBy: { position: "asc" },
              select: {
                id: true,
                text: true,
                done: true,
                position: true,
                deletedAt: true,
              },
            },
          },
        },
        linksFrom: {
          select: {
            id: true,
            type: true,
            deletedAt: true,
            createdAt: true,
            toCardId: true,
            toCard: { select: { title: true, deletedAt: true } },
          },
        },
        linksTo: {
          select: {
            id: true,
            type: true,
            deletedAt: true,
            createdAt: true,
            fromCardId: true,
            fromCard: { select: { title: true, deletedAt: true } },
          },
        },
        comments: {
          where: { deletedAt: null },
          orderBy: { createdAt: "asc" },
          select: { id: true },
        },
      },
    });
    if (!card) throw new NotFoundException("Card not found");

    const section = query.section;
    const includeDeleted = query.includeDeleted === true;
    const { limit, offset: requestedOffset } = detailWindow(
      query,
      ADMIN_DETAIL_LIMITS.card,
    );
    const wants = (key: string) => section === undefined || section === key;
    const cardTouch = `card:${cardId}`;

    // `Card` carries no creator column — derive it from the command log:
    // the oldest ADD_CARD / DUPLICATE_CARD command whose payload names this
    // card. Rows predating the log (or IMPORT_BOARDS) stay null.
    const creationCommands = await this.prisma.command.findMany({
      where: {
        type: { in: ["ADD_CARD", "DUPLICATE_CARD"] },
        OR: [
          { touches: { has: `card:${cardId}` } },
          { payload: { string_contains: cardId } },
        ],
      },
      orderBy: { seq: "asc" },
      take: 20,
      select: {
        actorId: true,
        payload: true,
        createdAt: true,
        actor: { select: { email: true } },
      },
    });
    const creation = creationCommands.find(
      (row) => (row.payload as Record<string, unknown>).newCardId === cardId,
    );
    const createdBy = creation
      ? {
          actorId: creation.actorId,
          actorEmail: creation.actor.email,
          at: creation.createdAt.getTime(),
        }
      : null;

    const lastActorEmail = card.lastActorId
      ? ((
          await this.prisma.user.findUnique({
            where: { id: card.lastActorId },
            select: { email: true },
          })
        )?.email ?? null)
      : null;

    const [
      commentsLive,
      commentsDeleted,
      attachmentsLive,
      attachmentsDeleted,
      commandTotal,
    ] = await this.prisma.$transaction([
      this.prisma.comment.count({ where: { cardId, deletedAt: null } }),
      this.prisma.comment.count({
        where: { cardId, deletedAt: { not: null } },
      }),
      this.prisma.attachment.count({ where: { cardId, deletedAt: null } }),
      this.prisma.attachment.count({
        where: { cardId, deletedAt: { not: null } },
      }),
      this.prisma.command.count({ where: { touches: { has: cardTouch } } }),
    ]);

    // A search result may point at a soft-deleted row, so the anchor lookup
    // ignores the live filter and the anchored section includes deleted rows.
    let anchorSection: "comments" | "attachments" | null = null;
    let anchorId: string | null = null;
    let commentsOffset = requestedOffset;
    let attachmentsOffset = requestedOffset;
    if (query.anchor) {
      const commentAnchor = await this.prisma.comment.findFirst({
        where: { id: query.anchor, cardId },
        select: { createdAt: true },
      });
      if (commentAnchor) {
        anchorSection = "comments";
        anchorId = query.anchor;
        const before = await this.prisma.comment.count({
          where: {
            cardId,
            OR: [
              { createdAt: { gt: commentAnchor.createdAt } },
              {
                createdAt: commentAnchor.createdAt,
                id: { gt: query.anchor },
              },
            ],
          },
        });
        commentsOffset = centredOffset(before, limit);
      } else {
        const attachmentAnchor = await this.prisma.attachment.findFirst({
          where: { id: query.anchor, cardId },
          select: { createdAt: true },
        });
        if (attachmentAnchor) {
          anchorSection = "attachments";
          anchorId = query.anchor;
          const before = await this.prisma.attachment.count({
            where: {
              cardId,
              OR: [
                { createdAt: { gt: attachmentAnchor.createdAt } },
                {
                  createdAt: attachmentAnchor.createdAt,
                  id: { gt: query.anchor },
                },
              ],
            },
          });
          attachmentsOffset = centredOffset(before, limit);
        }
      }
    }
    const includeDeletedComments =
      includeDeleted || anchorSection === "comments";
    const includeDeletedAttachments =
      includeDeleted || anchorSection === "attachments";

    const [comments, attachments] = await Promise.all([
      wants("comments")
        ? this.prisma.comment.findMany({
            where: {
              cardId,
              ...(includeDeletedComments ? {} : { deletedAt: null }),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: commentsOffset,
            take: limit,
            select: ADMIN_COMMENT_ROW_SELECT,
          })
        : Promise.resolve([]),
      wants("attachments")
        ? this.prisma.attachment.findMany({
            where: {
              cardId,
              ...(includeDeletedAttachments ? {} : { deletedAt: null }),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: attachmentsOffset,
            take: limit,
            select: ATTACHMENT_SELECT,
          })
        : Promise.resolve([]),
    ]);

    // The merged timeline is windowed over both sources (Activity rows and
    // commands whose `touches` include the card); the total is their exact
    // sum, so the UI can say `50 of N` instead of silently slicing.
    const timelineTake = requestedOffset + limit;
    // TASK-185.2: visible IDs first, so a deleted edit is excluded from both
    // the merged timeline and its exact total.
    const activityPage = await visibleActivityIdPage(
      this.prisma,
      { cardId },
      timelineTake,
      0,
    );
    const [activityRows, commands] = await Promise.all([
      activityPage.ids.length === 0 || !wants("timeline")
        ? Promise.resolve([])
        : this.prisma.activity.findMany({
            where: { id: { in: activityPage.ids } },
            select: ACTIVITY_SELECT,
          }),
      wants("timeline")
        ? this.prisma.command.findMany({
            where: { touches: { has: cardTouch } },
            // Same ordering as the merged list, so an offset never skips a
            // row that the merge would have placed on the previous page.
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: timelineTake,
            select: COMMAND_SELECT,
          })
        : Promise.resolve([]),
    ]);
    const activityById = new Map(
      activityRows.map((row) => [row.id, row] as const),
    );
    const activity = activityPage.ids.flatMap((id) => {
      const row = activityById.get(id);
      return row ? [row] : [];
    });
    const details = await commandDetailMap(
      this.prisma,
      card.column.boardId,
      commands.map((command) => command.id),
    );

    const timeline = [
      ...activity.map((entry) => ({
        id: entry.id,
        kind: "activity" as const,
        type: entry.type,
        actorId: entry.actorId,
        actorEmail: entry.actor.email,
        auditId: null,
        details: isCommentActivity(entry.type)
          ? null
          : ((entry.details as Record<string, unknown> | null) ?? null),
        createdAt: entry.createdAt.getTime(),
      })),
      ...commands.map((entry) => ({
        id: entry.id,
        kind: "command" as const,
        type: entry.type,
        actorId: entry.actorId,
        actorEmail: entry.actor.email,
        auditId: null,
        details:
          (details.get(entry.id) as Record<string, unknown> | undefined) ??
          null,
        createdAt: entry.createdAt.getTime(),
      })),
    ]
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .slice(requestedOffset, requestedOffset + limit);
    // Resolve correlation only for the rows this page returns (the window can
    // be large while the page stays at most `limit` rows). Historical rows
    // stay `null`; there is no backfill.
    const timelineCommandsById = new Map(
      commands.map((command) => [command.id, command] as const),
    );
    const timelineAuditIds = await auditIdsForCommands(
      this.prisma,
      timeline
        .filter((entry) => entry.kind === "command")
        .flatMap((entry) => {
          const command = timelineCommandsById.get(entry.id);
          return command === undefined
            ? []
            : [
                {
                  id: command.id,
                  boardId: command.boardId,
                  seq: Number(command.seq),
                },
              ];
        }),
    );
    const timelineWithAudit = timeline.map((entry) => ({
      ...entry,
      auditId:
        entry.kind === "command"
          ? (timelineAuditIds.get(entry.id) ?? null)
          : null,
    }));
    const timelineTotal = activityPage.total + commandTotal;
    const commentsTotal =
      commentsLive + (includeDeletedComments ? commentsDeleted : 0);
    const attachmentsTotal =
      attachmentsLive + (includeDeletedAttachments ? attachmentsDeleted : 0);

    return {
      card: {
        id: card.id,
        title: card.title,
        boardId: card.column.boardId,
        boardTitle: card.column.board.title,
        columnId: card.columnId,
        columnTitle: card.column.title,
        commentIds: card.comments.map((comment) => comment.id),
        createdAt: card.createdAt.getTime(),
        updatedAt: card.updatedAt.getTime(),
        archivedAt: MS(card.archivedAt),
        deletedAt: MS(card.deletedAt),
        description: card.description,
        dueDate: MS(card.dueDate),
        priority: card.priority,
        assigneeId: card.assignee?.id ?? null,
        assigneeEmail: card.assignee?.email ?? null,
        assigneeDisplayName: card.assignee?.displayName ?? null,
        coverType: card.coverType,
        coverValue: card.coverValue,
        version: card.version,
        attachmentCount: card.attachmentCount,
        lastActorId: card.lastActorId,
        lastActorEmail,
      },
      labels: card.labels.map((row) => ({
        id: row.label.id,
        name: row.label.name,
        color: row.label.color,
        position: row.position,
      })),
      checklists: card.checklists.map((checklist) => ({
        id: checklist.id,
        title: checklist.title,
        position: checklist.position,
        deletedAt: MS(checklist.deletedAt),
        items: checklist.items.map((item) => ({
          id: item.id,
          text: item.text,
          done: item.done,
          position: item.position,
          deletedAt: MS(item.deletedAt),
        })),
      })),
      linksOut: card.linksFrom.map((link) => ({
        id: link.id,
        otherCardId: link.toCardId,
        otherCardTitle: link.toCard.title,
        otherCardDeleted: link.toCard.deletedAt !== null,
        type: link.type,
        deletedAt: MS(link.deletedAt),
        createdAt: link.createdAt.getTime(),
      })),
      linksIn: card.linksTo.map((link) => ({
        id: link.id,
        otherCardId: link.fromCardId,
        otherCardTitle: link.fromCard.title,
        otherCardDeleted: link.fromCard.deletedAt !== null,
        type: link.type,
        deletedAt: MS(link.deletedAt),
        createdAt: link.createdAt.getTime(),
      })),
      windows: {
        comments: windowOf(
          commentsOffset,
          limit,
          commentsTotal,
          comments.length,
          includeDeletedComments,
          anchorSection === "comments" ? anchorId : null,
        ),
        attachments: windowOf(
          attachmentsOffset,
          limit,
          attachmentsTotal,
          attachments.length,
          includeDeletedAttachments,
          anchorSection === "attachments" ? anchorId : null,
        ),
        timeline: windowOf(
          requestedOffset,
          limit,
          timelineTotal,
          timeline.length,
          false,
        ),
      },
      hidden: {
        comments: commentsDeleted,
        attachments: attachmentsDeleted,
      },
      comments: comments.map(toAdminCommentRow),
      attachments: attachments.map(toAttachmentRow),
      timeline: timelineWithAudit,
      createdBy,
    };
  }

  /** `GET /admin/boards/:id/meta` — counts, members, columns, labels and epics. */
  async boardDetail(boardId: string): Promise<AdminBoardDetailDto> {
    const board = await this.prisma.board.findUnique({
      where: { id: boardId },
      select: {
        id: true,
        title: true,
        version: true,
        workflow: true,
        createdAt: true,
        updatedAt: true,
        archivedAt: true,
        deletedAt: true,
        cardKeyNamespace: { select: { prefix: true } },
        members: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            role: true,
            expiresAt: true,
            acceptedAt: true,
            createdAt: true,
            boardId: true,
            invitedById: true,
            board: { select: { title: true, deletedAt: true } },
            user: {
              select: {
                id: true,
                email: true,
                displayName: true,
                disabledAt: true,
              },
            },
            invitedBy: { select: { email: true } },
          },
        },
        columns: {
          orderBy: { position: "asc" },
          select: {
            id: true,
            title: true,
            wipLimit: true,
            position: true,
            deletedAt: true,
            version: true,
            createdAt: true,
            updatedAt: true,
            boardId: true,
            board: { select: { title: true } },
            _count: { select: { cards: { where: { deletedAt: null } } } },
          },
        },
        labels: {
          orderBy: { position: "asc" },
          select: {
            id: true,
            name: true,
            color: true,
            position: true,
            deletedAt: true,
            version: true,
            boardId: true,
            board: { select: { title: true } },
            _count: {
              select: { cards: { where: { card: { deletedAt: null } } } },
            },
          },
        },
        epics: {
          where: { deletedAt: null },
          orderBy: [{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            title: true,
            status: true,
            owner: { select: { email: true } },
            createdAt: true,
            completedAt: true,
          },
        },
        _count: {
          select: {
            members: true,
            columns: true,
            labels: true,
            cardLinks: true,
            activity: true,
            commands: true,
          },
        },
      },
    });
    if (!board) throw new NotFoundException("Board not found");

    const boardRow = {
      id: board.id,
      title: board.title,
      version: board.version,
      createdAt: board.createdAt.getTime(),
      updatedAt: board.updatedAt.getTime(),
      archivedAt: MS(board.archivedAt),
      deletedAt: MS(board.deletedAt),
    };
    const owner = board.members.find(
      (member) => member.role === "ADMIN" && member.acceptedAt !== null,
    );
    const [cardCount, commentCount, attachmentCount] =
      await this.prisma.$transaction([
        this.prisma.card.count({
          where: { column: { boardId }, deletedAt: null },
        }),
        this.prisma.comment.count({
          where: { card: { column: { boardId } }, deletedAt: null },
        }),
        this.prisma.attachment.count({
          where: { boardId, deletedAt: null },
        }),
      ]);
    const workflow = readBoardWorkflow(board.workflow);
    const epicIds = board.epics.map(({ id }) => id);
    const placements = epicIds.length
      ? await this.prisma.card.groupBy({
          by: ["epicId", "columnId"],
          where: {
            epicId: { in: epicIds },
            deletedAt: null,
            archivedAt: null,
            column: { boardId, deletedAt: null },
          },
          _count: { _all: true },
        })
      : [];
    const progress = countEpicProgress(
      {
        workflow,
        columns: board.columns.filter(({ deletedAt }) => deletedAt === null),
      },
      epicIds,
      placements.map(({ epicId, columnId, _count }) => ({
        epicId,
        columnId,
        count: _count._all,
      })),
    );
    const epics: AdminBoardEpicRowDto[] = board.epics.map((epic) => {
      const counts = progress.get(epic.id) ?? { total: 0, done: 0, open: 0 };
      const status = epic.status === "completed" ? "completed" : "active";
      const health =
        status === "completed"
          ? counts.open > 0
            ? "completed_with_open"
            : "ok"
          : counts.total === 0
            ? "empty"
            : "ok";
      return {
        id: epic.id,
        title: epic.title,
        status,
        ownerEmail: epic.owner?.email ?? null,
        ...counts,
        cardCount: counts.total,
        createdAt: epic.createdAt.getTime(),
        completedAt: MS(epic.completedAt),
        health,
      };
    });

    return {
      board: {
        ...boardRow,
        userId: owner?.user.id ?? null,
        ownerEmail: owner?.user.email ?? null,
        counts: {
          members: board._count.members,
          columns: board._count.columns,
          cards: cardCount,
          labels: board._count.labels,
          epics: epics.length,
          links: board._count.cardLinks,
          comments: commentCount,
          attachments: attachmentCount,
          commands: board._count.commands,
          activity: board._count.activity,
        },
      },
      members: board.members.map((member) => ({
        id: member.id,
        boardId: member.boardId,
        boardTitle: member.board.title,
        boardDeletedAt: MS(member.board.deletedAt),
        userId: member.user.id,
        userEmail: member.user.email,
        userDisplayName: member.user.displayName,
        userDisabledAt: MS(member.user.disabledAt),
        role: member.role,
        expiresAt: MS(member.expiresAt),
        acceptedAt: MS(member.acceptedAt),
        invitedById: member.invitedById,
        invitedByEmail: member.invitedBy?.email ?? null,
        createdAt: member.createdAt.getTime(),
      })),
      cardKeyPrefix: board.cardKeyNamespace?.prefix ?? null,
      columns: board.columns.map((column) => ({
        id: column.id,
        boardId: column.boardId,
        boardTitle: column.board.title,
        title: column.title,
        wipLimit: column.wipLimit,
        position: column.position,
        cardCount: column._count.cards,
        deletedAt: MS(column.deletedAt),
        version: column.version,
        createdAt: column.createdAt.getTime(),
        updatedAt: column.updatedAt.getTime(),
      })),
      labels: board.labels.map((label) => ({
        id: label.id,
        boardId: label.boardId,
        boardTitle: label.board.title,
        name: label.name,
        color: label.color,
        position: label.position,
        cardCount: label._count.cards,
        deletedAt: MS(label.deletedAt),
        version: label.version,
      })),
      epics,
      workflowSummary: {
        present: workflow !== undefined,
        enabled: workflow?.enabled ?? false,
        transitions: workflow?.transitions.length ?? 0,
        activeTransitions:
          workflow?.transitions.filter(
            (transition) => transition.enabled !== false,
          ).length ?? 0,
        initialColumnId: workflow?.initialColumnId ?? null,
        doneColumnIds: workflow?.doneColumnIds ?? [],
      },
    };
  }

  // -------------------------------------------------------------- mappings
}

type AttachmentJoin = {
  id: string;
  fileName: string;
  storedName: string;
  mimeType: string;
  sizeBytes: number;
  transcodeStatus: string;
  isInline: boolean;
  descriptionDetached: boolean;
  deletedAt: Date | null;
  createdAt: Date;
  cardId: string;
  boardId: string;
  uploadedById: string;
  card: { title: string; column: { board: { title: string } } };
  uploadedBy: { email: string };
};

function toAttachmentRow(file: AttachmentJoin): AdminAttachmentRowDto {
  return {
    id: file.id,
    cardId: file.cardId,
    cardTitle: file.card.title,
    boardId: file.boardId,
    boardTitle: file.card.column.board.title,
    fileName: file.fileName,
    storedName: file.storedName,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    uploadedById: file.uploadedById,
    uploadedByEmail: file.uploadedBy.email,
    transcodeStatus: file.transcodeStatus,
    isInline: file.isInline,
    descriptionDetached: file.descriptionDetached,
    deletedAt: MS(file.deletedAt),
    createdAt: file.createdAt.getTime(),
  };
}

const ATTACHMENT_SELECT = {
  id: true,
  fileName: true,
  storedName: true,
  mimeType: true,
  sizeBytes: true,
  transcodeStatus: true,
  isInline: true,
  descriptionDetached: true,
  deletedAt: true,
  createdAt: true,
  cardId: true,
  boardId: true,
  uploadedById: true,
  card: {
    select: {
      title: true,
      column: { select: { board: { select: { title: true } } } },
    },
  },
  uploadedBy: { select: { email: true } },
} satisfies Prisma.AttachmentSelect;

type SessionJoin = {
  id: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  userId: string;
  ip: string | null;
  userAgent: string | null;
  user: { email: string };
};

function toSessionRow(session: SessionJoin): AdminSessionRowDto {
  return {
    id: session.id,
    userId: session.userId,
    userEmail: session.user.email,
    createdAt: session.createdAt.getTime(),
    expiresAt: session.expiresAt.getTime(),
    revokedAt: MS(session.revokedAt),
    ip: session.ip,
    userAgent: session.userAgent,
  };
}

const SESSION_SELECT = {
  id: true,
  createdAt: true,
  expiresAt: true,
  revokedAt: true,
  userId: true,
  ip: true,
  userAgent: true,
  user: { select: { email: true } },
} satisfies Prisma.RefreshTokenSelect;

type TokenJoin = {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  userId: string;
  user: { email: string };
};

function toTokenRow(token: TokenJoin): AdminTokenRowDto {
  return {
    id: token.id,
    userId: token.userId,
    userEmail: token.user.email,
    name: token.name,
    createdAt: token.createdAt.getTime(),
    lastUsedAt: MS(token.lastUsedAt),
    expiresAt: MS(token.expiresAt),
    revokedAt: MS(token.revokedAt),
  };
}

const TOKEN_SELECT = {
  id: true,
  name: true,
  createdAt: true,
  lastUsedAt: true,
  expiresAt: true,
  revokedAt: true,
  userId: true,
  user: { select: { email: true } },
} satisfies Prisma.ApiTokenSelect;

type CommandJoin = {
  id: string;
  type: string;
  seq: bigint;
  payload: Prisma.JsonValue | null;
  createdAt: Date;
  boardId: string;
  actorId: string;
  board: { title: string };
  actor: { email: string };
};

function toCommandRow(command: CommandJoin): AdminCommandRowDto {
  return {
    id: command.id,
    boardId: command.boardId,
    boardTitle: command.board.title,
    actorId: command.actorId,
    actorEmail: command.actor.email,
    type: command.type,
    seq: Number(command.seq),
    createdAt: command.createdAt.getTime(),
    payload: (command.payload as Record<string, unknown> | null) ?? null,
    // The user-profile block renders no audit link; correlation is resolved
    // only on the command log and the card timeline.
    auditId: null,
  };
}

const COMMAND_SELECT = {
  id: true,
  type: true,
  seq: true,
  payload: true,
  createdAt: true,
  boardId: true,
  actorId: true,
  board: { select: { title: true } },
  actor: { select: { email: true } },
} satisfies Prisma.CommandSelect;

type ActivityJoin = {
  id: string;
  type: string;
  details: Prisma.JsonValue | null;
  createdAt: Date;
  boardId: string;
  cardId: string | null;
  actorId: string;
  board: { title: string };
  card: { title: string } | null;
  actor: { email: string };
};

function toActivityRow(entry: ActivityJoin): AdminActivityRowDto {
  return {
    id: entry.id,
    boardId: entry.boardId,
    boardTitle: entry.board.title,
    cardId: entry.cardId,
    cardTitle: entry.card?.title ?? null,
    type: entry.type,
    actorId: entry.actorId,
    actorEmail: entry.actor.email,
    // TASK-185.2: the admin timeline/activity list uses the same allowlist
    // as the member feed — comment rows never expose raw deleted text.
    details: isCommentActivity(entry.type)
      ? null
      : ((entry.details as Record<string, unknown> | null) ?? null),
    createdAt: entry.createdAt.getTime(),
  };
}

const ACTIVITY_SELECT = {
  id: true,
  type: true,
  details: true,
  createdAt: true,
  boardId: true,
  cardId: true,
  actorId: true,
  board: { select: { title: true } },
  card: { select: { title: true } },
  actor: { select: { email: true } },
} satisfies Prisma.ActivitySelect;

import type {
  Board as BoardRow,
  BoardMember as BoardMemberRow,
  CardLink as CardLinkRow,
  Column as ColumnRow,
  Label as LabelRow,
  Epic as EpicRow,
  Prisma,
  User as UserRow,
} from "@prisma/client";
import type {
  BoardAggregate,
  BoardCounters,
  BoardMemberDto,
  BoardRole,
  BoardSummary,
  Card,
  CardCover,
  CardLink,
  Checklist,
  CoverColor,
  CoverGradient,
  Epic,
  LabelColor,
  UserAvatarColor,
} from "@janosik/shared";
import {
  COVER_COLORS,
  COVER_GRADIENTS,
  isCardLinkType,
  isColumnAccentStyle,
  readBoardAgentPolicy,
  readBoardWorkflow,
} from "@janosik/shared";

/** A card row with the relations the aggregate needs (labels + checklists). */
export type CardWithRelations = Prisma.CardGetPayload<{
  include: {
    labels: true;
    checklists: { include: { items: true } };
  };
}>;

/** A membership row with its user, as loaded for `GET /boards/:id/members`. */
export type MemberWithUser = BoardMemberRow & { user: UserRow };

/**
 * Load a board's aggregate with one query set, from either the pooled
 * `PrismaService` or an active transaction.
 *
 * Archived cards of a soft-deleted column stay visible: `DELETE_COLUMN`
 * keeps them in the reducer's `cards` map (only `column.cardIds` is
 * emptied), so the card filter walks live cards by `boardId` rather than
 * through `column.deletedAt`. Cards of a deleted board are filtered by the
 * board lookup itself and by their own `deletedAt` cascade.
 */
export async function loadBoardAggregate(
  db: Prisma.TransactionClient,
  boardId: string,
  options: {
    /**
     * A board row already read in the same transaction. The command path
     * needs the policy before it knows whether a snapshot is required, so it
     * passes that row here instead of issuing the same `Board` SELECT twice
     * (TASK-200.4). The caller owns the `deletedAt: null` filter.
     */
    board?: BoardRow;
  } = {},
): Promise<BoardAggregate | null> {
  const loaded = await loadBoardAggregateWithRevision(db, boardId, options);
  return loaded === null ? null : loaded.board;
}

/**
 * TASK-200.6: the aggregate together with the `Board.aggregateRevision` it
 * was built from. The read path needs both in the same REPEATABLE READ
 * snapshot; returning them from one load avoids a second Board SELECT.
 */
export async function loadBoardAggregateWithRevision(
  db: Prisma.TransactionClient,
  boardId: string,
  options: {
    board?: BoardRow;
  } = {},
): Promise<{ board: BoardAggregate; revision: bigint } | null> {
  const board =
    options.board ??
    (await db.board.findFirst({
      where: { id: boardId, deletedAt: null },
    }));
  if (!board) return null;

  const [columns, labels, cards, links, epics, cardKeyNamespace] =
    await Promise.all([
      db.column.findMany({
        where: { boardId, deletedAt: null },
        orderBy: { position: "asc" },
      }),
      db.label.findMany({
        where: { boardId, deletedAt: null },
        orderBy: { position: "asc" },
      }),
      db.card.findMany({
        where: { column: { boardId }, deletedAt: null },
        orderBy: { position: "asc" },
        include: {
          labels: true,
          checklists: {
            where: { deletedAt: null },
            orderBy: { position: "asc" },
            include: {
              items: {
                where: { deletedAt: null },
                orderBy: { position: "asc" },
              },
            },
          },
        },
      }),
      // The rows a card holds towards other cards (TASK-46). A link whose
      // target card is soft-deleted stays: the reducer never scrubs a
      // dangling row either, and restoring the target revives the link.
      // `id` breaks a `position` tie so the order is reproducible even if
      // two rows ever share one (they should not — `writeLinkPositions`
      // renumbers the card's whole list on every write).
      db.cardLink.findMany({
        where: { boardId, deletedAt: null },
        orderBy: [{ position: "asc" }, { id: "asc" }],
      }),
      db.epic.findMany({
        where: { boardId, deletedAt: null },
        orderBy: EPIC_ORDER,
      }),
      db.boardCardKeyNamespace.findUnique({
        where: { boardId },
        select: { prefix: true },
      }),
    ]);

  return {
    board: toBoardAggregate(
      board,
      columns,
      cards,
      labels,
      links,
      epics,
      cardKeyNamespace?.prefix,
    ),
    revision: board.aggregateRevision,
  };
}

/**
 * A content-free aggregate for the narrow policy/limit paths that have been
 * proven not to inspect board contents: no done-column target, no
 * column/workflow change and no card create in the plan. The caller owns
 * that proof; once any of those is possible, load the real board instead.
 * Keeping this explicit avoids a full-board load before the lock
 * (TASK-200.4); never use it for a write or a response.
 */
export function emptyBoardAggregate(boardId: string): BoardAggregate {
  return {
    id: boardId,
    title: "",
    columns: [],
    cards: {},
    labels: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

/**
 * Map normalized Prisma rows onto the frontend `Board` model (§7.4).
 *
 * Contract (ROADMAP §7.0 / TASK-25):
 * - `column.cardIds` holds **only active** cards, in `position` order;
 * - archived cards stay in the `cards` map and carry `archivedAt`;
 * - soft-deleted rows never reach here (callers filter `deletedAt: null`);
 * - timestamps are Unix ms, matching the UI model.
 */
export function toBoardAggregate(
  board: BoardRow,
  columns: ColumnRow[],
  cards: CardWithRelations[],
  labels: LabelRow[],
  links: CardLinkRow[] = [],
  epics: EpicRow[] = [],
  cardKeyPrefix?: string,
): BoardAggregate {
  const boardLabelIds = new Set(labels.map((label) => label.id));

  // Group the board's link rows by their source card (TASK-46); a row whose
  // type the app no longer knows (a hand-edited DB) is skipped rather than
  // poisoning the render.
  const linksBySource = new Map<string, CardLink[]>();
  for (const link of links) {
    if (!isCardLinkType(link.type)) continue;
    const rows = linksBySource.get(link.fromCardId) ?? [];
    rows.push({
      id: link.id,
      type: link.type,
      targetCardId: link.toCardId,
    });
    linksBySource.set(link.fromCardId, rows);
  }

  const cardsMap: Record<string, Card> = {};
  for (const card of cards) {
    cardsMap[card.id] = toCard(card, boardLabelIds, linksBySource.get(card.id));
  }
  const workflow = readBoardWorkflow(board.workflow);
  const agentPolicy = readBoardAgentPolicy(board.agentPolicy);
  // A stored workflow that cannot be read (corrupt JSONB, a future schema
  // version, a value from a newer client) must not silently unlock the
  // board. Expose an enabled, edge-less config: every cross-column move is
  // refused until an ADMIN repairs it, and the editor can see the problem.
  const workflowInvalid =
    board.workflow !== null &&
    board.workflow !== undefined &&
    workflow === undefined;
  const effectiveWorkflow = workflowInvalid
    ? {
        schemaVersion: 1 as const,
        enabled: true,
        doneColumnIds: [],
        transitions: [],
      }
    : workflow;

  return {
    id: board.id,
    title: board.title,
    ...(cardKeyPrefix !== undefined ? { cardKeyPrefix } : {}),
    columns: columns.map((column) => {
      const cardIds = cards
        .filter(
          (card) =>
            card.columnId === column.id &&
            card.archivedAt === null &&
            card.deletedAt === null,
        )
        .map((card) => card.id);
      const accent = columnAccent(column);
      return {
        id: column.id,
        title: column.title,
        cardIds,
        // Keep the "omit when unset" invariant of the UI model.
        ...(column.wipLimit !== null ? { wipLimit: column.wipLimit } : {}),
        ...(accent ? { accent } : {}),
        createdAt: column.createdAt.getTime(),
      };
    }),
    cards: cardsMap,
    ...(epics.length > 0 ? { epics: epics.map(toEpic) } : {}),
    labels: labels.map((label) => ({
      id: label.id,
      name: label.name,
      color: label.color as LabelColor,
    })),
    createdAt: board.createdAt.getTime(),
    updatedAt: board.updatedAt.getTime(),
    // Null in the DB = the default `signature` shape; omit it so an old
    // board's aggregate stays byte-identical to its stored/exported form.
    ...(isColumnAccentStyle(board.columnStyle)
      ? { columnStyle: board.columnStyle }
      : {}),
    // Absent in the aggregate = no workflow (old boards stay byte-identical).
    ...(effectiveWorkflow ? { workflow: effectiveWorkflow } : {}),
    ...(workflowInvalid ? { workflowInvalid: true as const } : {}),
    // TASK-166: absent means the safe defaults; old boards stay byte-identical.
    ...(agentPolicy ? { agentPolicy } : {}),
    ...(board.agentsPausedAt
      ? {
          agentsPausedAt: board.agentsPausedAt.getTime(),
          ...(board.agentsPausedBy
            ? { agentsPausedBy: board.agentsPausedBy }
            : {}),
          ...(board.agentsPauseReason
            ? { agentsPauseReason: board.agentsPauseReason }
            : {}),
        }
      : {}),
    ...(board.archivedAt ? { archivedAt: board.archivedAt.getTime() } : {}),
  };
}

export const EPIC_ORDER = [
  { position: "asc" },
  { createdAt: "asc" },
  { id: "asc" },
] satisfies Prisma.EpicOrderByWithRelationInput[];

export const EPIC_HEADER_SELECT = {
  id: true,
  issueNumber: true,
  title: true,
  status: true,
  ownerId: true,
  startDate: true,
  dueDate: true,
  position: true,
  completedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.EpicSelect;

type EpicHeader = Prisma.EpicGetPayload<{ select: typeof EPIC_HEADER_SELECT }>;

export function toEpic(
  row: EpicHeader & { description?: string | null },
): Epic {
  return {
    id: row.id,
    title: row.title,
    color: "rose",
    status: row.status === "completed" ? "completed" : "active",
    position: row.position,
    issueNumber: Number(row.issueNumber),
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
    ...(row.ownerId !== null ? { ownerId: row.ownerId } : {}),
    ...(row.startDate ? { startDate: row.startDate.getTime() } : {}),
    ...(row.dueDate ? { dueDate: row.dueDate.getTime() } : {}),
    ...(row.completedAt ? { completedAt: row.completedAt.getTime() } : {}),
    ...(row.description != null ? { description: row.description } : {}),
  };
}

/** The column's accent as a renderable pair, or undefined for garbage. */
function columnAccent(column: ColumnRow): CardCover | undefined {
  if (column.accentType === "color") {
    return (COVER_COLORS as readonly string[]).includes(
      column.accentValue as string,
    )
      ? { type: "color", value: column.accentValue as CoverColor }
      : undefined;
  }
  if (column.accentType === "gradient") {
    return (COVER_GRADIENTS as readonly string[]).includes(
      column.accentValue as string,
    )
      ? { type: "gradient", value: column.accentValue as CoverGradient }
      : undefined;
  }
  return undefined;
}

export function toCard(
  card: CardWithRelations,
  boardLabelIds: Set<string>,
  links?: CardLink[],
): Card {
  const labelIds = [...card.labels]
    .filter((link) => boardLabelIds.has(link.labelId))
    .sort((a, b) => a.position - b.position)
    .map((link) => link.labelId);

  const checklists = toChecklists(card.checklists);

  return {
    id: card.id,
    ...(card.issueKey !== null ? { issueKey: card.issueKey } : {}),
    title: card.title,
    ...(card.epicId ? { epicId: card.epicId } : {}),
    ...(card.description !== null ? { description: card.description } : {}),
    ...(checklists ? { checklists } : {}),
    ...(card.dueDate ? { dueDate: card.dueDate.getTime() } : {}),
    ...(card.priority ? { priority: card.priority as Card["priority"] } : {}),
    // Assignee (TASK-49): raw user id; display data resolves client-side
    // from the member directory.
    ...(card.assigneeId ? { assigneeId: card.assigneeId } : {}),
    // Claim (TASK-157): raw claimant id + lease expiry, both omitted when
    // unclaimed. Display data resolves client-side like the assignee.
    ...(card.claimedBy ? { claimedBy: card.claimedBy } : {}),
    ...(card.claimedByTokenId
      ? { claimedByTokenId: card.claimedByTokenId }
      : {}),
    ...(card.claimedBySessionId
      ? { claimedBySessionId: card.claimedBySessionId }
      : {}),
    ...(card.leaseUntil ? { leaseUntil: card.leaseUntil.getTime() } : {}),
    // Task contract (TASK-157): omitted when empty (optional-field rule).
    ...(card.acceptanceCriteria && card.acceptanceCriteria.length > 0
      ? { acceptanceCriteria: [...card.acceptanceCriteria] }
      : {}),
    ...(card.definitionOfDone && card.definitionOfDone.length > 0
      ? { definitionOfDone: [...card.definitionOfDone] }
      : {}),
    ...(links && links.length > 0 ? { links } : {}),
    ...(card.coverType && card.coverValue
      ? {
          cover: {
            type: card.coverType as CardCover["type"],
            value: card.coverValue as CardCover["value"],
          } as CardCover,
        }
      : {}),
    labelIds,
    createdAt: card.createdAt.getTime(),
    updatedAt: card.updatedAt.getTime(),
    // Attribution (TASK-36): omitted when unset, like every optional field.
    ...(card.lastActorId ? { lastActorId: card.lastActorId } : {}),
    // Attachments badge (TASK-47): server-side denormalized counter.
    ...(card.attachmentCount > 0
      ? { attachmentCount: card.attachmentCount }
      : {}),
    ...(card.archivedAt
      ? {
          archivedAt: card.archivedAt.getTime(),
          // Persisted on archive; the migration backfilled pre-feature rows.
          // A synthetic restore without the field stays field-less.
          ...(card.archivedFromColumnId
            ? { archivedFromColumnId: card.archivedFromColumnId }
            : {}),
        }
      : {}),
  };
}

function toChecklists(
  rows: CardWithRelations["checklists"],
): Checklist[] | undefined {
  if (rows.length === 0) {
    return undefined;
  }
  return [...rows]
    .sort((a, b) => a.position - b.position)
    .map((checklist) => ({
      id: checklist.id,
      title: checklist.title,
      items: [...checklist.items]
        .sort((a, b) => a.position - b.position)
        .map((item) => ({
          id: item.id,
          text: item.text,
          done: item.done,
        })),
    }));
}

/** `GET /boards` entry: identity + counters + the caller's role. */
export function toBoardSummary(
  board: BoardRow,
  counters: BoardCounters,
  role: BoardRole,
): BoardSummary {
  return {
    id: board.id,
    title: board.title,
    ...(board.archivedAt ? { archivedAt: board.archivedAt.getTime() } : {}),
    counters,
    role,
  };
}

/** `GET /boards/:id/members` row (§7.4). */
export function toMemberDto(member: MemberWithUser): BoardMemberDto {
  return {
    userId: member.userId,
    displayName: member.user.displayName,
    email: member.user.email,
    role: member.role,
    expiresAt: member.expiresAt ? member.expiresAt.getTime() : null,
    avatarColor: (member.user.avatarColor as UserAvatarColor | null) ?? null,
    avatarPath: member.user.avatarPath,
  };
}

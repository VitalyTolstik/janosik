import { isDeepStrictEqual } from "node:util";
import { BoardCascadeJournal } from "@/common/board-cascade-journal";
import { captureCommandTransaction } from "@/common/journal-commands";
import { PolicyGate } from "@/common/write-policy";
import { CommandsService } from "@/commands/commands.service";
import { checkNewBoards, initialCommands } from "./board-creation";
import { noteEntity, noteFacts } from "@/common/journal-entities";
import { noteMembership } from "@/common/journal-domains";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Role, Prisma } from "@prisma/client";
import type {
  AuthConfigResponse,
  BoardAgentPolicy,
  Board,
  BoardAgentPolicyStateDto,
  BoardAggregate,
  BoardCardLookupQuery,
  BoardCardSearchResult,
  BoardImportPreviewDto,
  BoardSearchMatch,
  BoardMemberDto,
  BoardPendingInvitationDto,
  BoardState,
  BoardSummary,
  WorkspaceReferenceMatch,
  WorkspaceSearchMatch,
  WorkspaceSearchResult,
} from "@janosik/shared";
import {
  cardIssueKeyNumber,
  DEFAULT_BOARD_AGENT_POLICY,
  LIMITS,
  parseCommentMentions,
  parseEpicIssueKey,
  parseExport,
  parseExportValue,
  serializeExport,
  stripMentionMarkup,
  validateBoardAgentPolicy,
} from "@janosik/shared";
import {
  type RequestAttribution,
  HUMAN_ATTRIBUTION,
  requestAttribution,
} from "@/auth/request-attribution";
import { REGISTRATION_FLOW } from "@/auth/registration-flow";
import {
  assertAgentCanWriteInTransaction,
  assertAgentTokenCanWriteInTransaction,
  pauseGateFor,
} from "@/auth/agent-pause";
import { CARD_ATTACHMENT_WHERE } from "@/attachments/card-attachments";
import type { AuthPrincipal } from "@/auth/auth-principal";
import { PrismaService } from "@/common/prisma/prisma.service";
import { ensureCardKeyNamespace } from "@/cards/card-issue-keys";
import {
  BoardWriteService,
  isTransactionTimeout,
} from "@/common/board-write.service";
import { activeMembershipWhere } from "@/common/membership";
import { lockUserMemberships } from "@/common/board-locks";
import { SecurityAuditService } from "@/common/security-audit/security-audit.service";
import {
  beforeWrite,
  isGuaranteedRollback,
  markGuaranteedRollback,
  rollbackOnThrow,
} from "@/common/rollback-certainty";
import { AttentionService } from "@/notifications/attention.service";
import { deleteBoardAttention } from "@/notifications/mention-attention";
import {
  cancelInvitationMail,
  stageInvitationMail,
} from "@/invitations/invitation-mail";
import { NotificationDeliveryService } from "@/mailer/notification-delivery.service";
import { RealtimeService } from "@/realtime/realtime.service";
import { toBoardSummary, toMemberDto } from "./board-aggregate";
import { searchBoardCardFaces } from "./board-card-search";
import { BoardAggregateLoader } from "./board-aggregate-loader";
import {
  assertBoardExportSize,
  assertBoardQuota,
  lockBoardQuota,
} from "./board-limits";
import { persistBoard } from "./board-import";
import type { CreateBoardDto } from "./dto/create-board.dto";
import type { InviteMemberDto } from "./dto/invite-member.dto";
import type { UpdateMemberDto } from "./dto/update-member.dto";

/** A refused invitation must roll back before its outcome is masked. */
class InvitationPolicyFailure extends Error {}

/** Undo a provisional seat without disclosing whether the recipient exists. */
class NoInvitationRecipient extends Error {}

const HOSTED_INVITEE = {
  emailVerifiedAt: { not: null },
  disabledAt: null,
} satisfies Prisma.UserWhereInput;

/** Approval actions form a set. Explicit defaults are distinct from a reset. */
function comparableAgentPolicy(policy: BoardAgentPolicy | null) {
  if (policy === null) return null;
  return { ...policy, requireApprovalFor: new Set(policy.requireApprovalFor) };
}

/**
 * Import timeout (TASK-149, B16). An interactive Prisma transaction defaults to
 * 5 s; a large envelope (several boards × 2400 cards) hits that and rolls back
 * halfway. Give it a real budget — the whole import is one transaction now, so
 * a failure leaves *no* boards behind instead of the first N-1.
 */
const IMPORT_TIMEOUT_MS = 120_000;

/**
 * Upper bound for a cross-board comment/attachment search (TASK-177.13).
 * The palette already caps each visible group at 200, so reading beyond that
 * only adds query cost; both source queries and the merged list stop here.
 */
const WORKSPACE_SEARCH_LIMIT = 200;

function workspaceSearchScope(
  userId: string,
  boardIdScope?: string | null,
): Prisma.BoardWhereInput {
  return {
    deletedAt: null,
    ...(boardIdScope ? { id: boardIdScope } : {}),
    members: { some: { userId, ...activeMembershipWhere() } },
  };
}

/**
 * Rows read per match source and the final `matches` length on the per-board
 * endpoint. `cardIds` stays complete: it comes from a separate ids-only read,
 * so a board with thousands of matching comments still reports every card
 * while the optional snippet list stays bounded (TASK-177.13 review).
 */
const BOARD_SEARCH_MATCH_LIMIT = 200;

/** Characters shown around a comment/checklist/attachment match. */
const SEARCH_SNIPPET_MAX = 180;

/**
 * Trim a search query and validate its length. Returns `null` for an empty
 * query (both search endpoints answer with an empty result, not an error).
 */
function normalizeSearchQuery(q: string): string | null {
  const query = q.trim();
  if (query.length === 0) return null;
  if (query.length > LIMITS.query) {
    throw new BadRequestException(
      `q is too long (max ${LIMITS.query} characters)`,
    );
  }
  return query;
}

/**
 * A short snippet around the first case-insensitive match, with ellipses.
 *
 * The text is converted to its readable form before slicing. Otherwise a
 * slice that starts inside `https://janosik.invalid/mention/<id>` cuts the
 * token in half and leaks a URL/id fragment to the search palette. When the
 * raw slice would land inside a mention token, start the snippet at the
 * token's readable `@Name` instead so the clipped context still names the
 * person.
 */
function searchSnippet(text: string, query: string): string {
  const plain = stripMentionMarkup(text);
  const index = plain.toLowerCase().indexOf(query.toLowerCase());
  if (index === -1) return plain.slice(0, SEARCH_SNIPPET_MAX);
  let start = Math.max(0, index - 40);

  const rawIndex = text.toLowerCase().indexOf(query.toLowerCase());
  if (rawIndex !== -1) {
    const rawStart = Math.max(0, rawIndex - 40);
    const clippedMention = parseCommentMentions(text).find(
      (token) =>
        token.index <= rawStart && rawStart < token.index + token.length,
    );
    if (clippedMention !== undefined) {
      start = Math.min(
        start,
        stripMentionMarkup(text.slice(0, clippedMention.index)).length,
      );
    }
  }

  const end = Math.min(plain.length, start + SEARCH_SNIPPET_MAX);
  return `${start > 0 ? "…" : ""}${plain.slice(start, end)}${
    end < plain.length ? "…" : ""
  }`;
}

/**
 * Boards aggregate + membership + import/export (§7.4, TASK-25).
 *
 * These are aggregate-level REST operations, not reducer commands: mutations
 * that are `BoardAction`s (columns/cards/labels/checklists) arrive through
 * the command log in TASK-26. Membership changes are the one board mutation
 * that is REST by design (they are not reducer actions).
 */
@Injectable()
export class BoardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardWrite: BoardWriteService,
    private readonly realtime: RealtimeService,
    private readonly attention: AttentionService,
    private readonly securityAudit: SecurityAuditService,
    private readonly boardAggregates: BoardAggregateLoader,
    private readonly delivery: NotificationDeliveryService,
    private readonly commands: CommandsService,
    @Optional() private readonly policy?: PolicyGate,
    @Optional()
    @Inject(REGISTRATION_FLOW)
    private readonly registrationFlow?:
      AuthConfigResponse["registrationFlow"] | null,
  ) {}

  /**
   * `GET /boards/:id/agent-policy` (TASK-166.15). The stored JSONB is
   * `null` when the board uses the safe defaults; `effective` is what the
   * server will actually enforce, and `version` is the CAS token for the next
   * PATCH. Pause stamps are operational state and are surfaced here only so
   * the policy dashboard can explain the current state without a second
   * request.
   */
  async getAgentPolicy(boardId: string): Promise<BoardAgentPolicyStateDto> {
    const [board, lastSaved] = await Promise.all([
      this.prisma.board.findFirst({
        where: { id: boardId, deletedAt: null },
        select: {
          agentPolicy: true,
          agentPolicyVersion: true,
          agentsPausedAt: true,
          agentsPausedBy: true,
          agentsPauseReason: true,
        },
      }),
      this.prisma.activity.findFirst({
        where: { boardId, type: "agent_policy_changed" },
        orderBy: { createdAt: "desc" },
        select: {
          createdAt: true,
          actor: { select: { displayName: true, email: true } },
        },
      }),
    ]);
    if (board === null) throw new NotFoundException("Board not found");
    const checked =
      board.agentPolicy === null
        ? null
        : validateBoardAgentPolicy(board.agentPolicy);
    const policy = checked?.ok === true ? checked.policy : null;
    return {
      policy,
      effective: policy ?? { ...DEFAULT_BOARD_AGENT_POLICY },
      version: board.agentPolicyVersion,
      paused: board.agentsPausedAt !== null,
      pausedAt: board.agentsPausedAt?.getTime() ?? null,
      pausedBy: board.agentsPausedBy,
      pauseReason: board.agentsPauseReason,
      lastSavedBy:
        lastSaved?.actor.displayName ?? lastSaved?.actor.email ?? null,
      lastSavedAt: lastSaved?.createdAt.getTime() ?? null,
    };
  }

  /**
   * `PATCH /boards/:id/agent-policy` — session-only board ADMIN (D14). The
   * version check is a compare-and-swap inside the board write lock, so two
   * admins cannot silently overwrite each other; `null` resets the stored
   * JSONB to the safe defaults. Every successful PATCH increments the version
   * and leaves both an Activity row and a SecurityAuditLog row.
   */
  async updateAgentPolicy(
    boardId: string,
    actorId: string,
    dto: { policy: unknown; version: number },
  ): Promise<BoardAgentPolicyStateDto> {
    if (dto.policy === undefined) {
      throw new BadRequestException({
        message: "policy is required (use null to restore defaults)",
        field: "policy",
      });
    }
    let policy: BoardAgentPolicy | null = null;
    if (dto.policy !== null) {
      const checked = validateBoardAgentPolicy(dto.policy);
      if (!checked.ok) {
        throw new BadRequestException({
          message: checked.message,
          field: "policy",
        });
      }
      policy = checked.policy;
    }

    const result = await this.boardWrite.run(boardId, async (tx) => {
      const current = await tx.board.findFirst({
        where: { id: boardId, deletedAt: null },
        select: { agentPolicyVersion: true, agentPolicy: true },
      });
      if (current === null) throw new NotFoundException("Board not found");
      noteFacts({ versionBefore: current.agentPolicyVersion });
      if (current.agentPolicyVersion !== dto.version) {
        throw this.policyConflict(current.agentPolicyVersion);
      }
      const changed = await tx.board.updateMany({
        where: {
          id: boardId,
          deletedAt: null,
          agentPolicyVersion: dto.version,
        },
        data: {
          agentPolicy:
            policy === null
              ? Prisma.DbNull
              : (policy as unknown as Prisma.InputJsonValue),
          agentPolicyVersion: { increment: 1 },
        },
      });
      if (changed.count === 0) {
        const latest = await tx.board.findFirst({
          where: { id: boardId },
          select: { agentPolicyVersion: true },
        });
        throw this.policyConflict(latest?.agentPolicyVersion ?? dto.version);
      }
      const nextVersion = dto.version + 1;
      const beforeChecked =
        current.agentPolicy === null
          ? null
          : validateBoardAgentPolicy(current.agentPolicy);
      const beforePolicy =
        beforeChecked?.ok === true ? beforeChecked.policy : null;
      // Repeated saves still advance the version and leave an audit trail.
      // Replacing an invalid stored policy is always a change, even on reset.
      if (
        beforeChecked?.ok === false ||
        !isDeepStrictEqual(
          comparableAgentPolicy(beforePolicy),
          comparableAgentPolicy(policy),
        )
      ) {
        await this.policy?.direct(tx, {
          operation: "board.agent-policy.update",
          actorId,
          boardId,
          apiTokenId: null,
        });
      }
      await tx.activity.create({
        data: {
          boardId,
          type: "agent_policy_changed",
          actorId,
          actorType: "human",
          details: {
            version: nextVersion,
            reset: policy === null,
            destructive: policy?.destructive ?? "approval",
            maxCommandsPerRun:
              policy?.maxCommandsPerRun ??
              DEFAULT_BOARD_AGENT_POLICY.maxCommandsPerRun,
            maxCardsPerRun:
              policy?.maxCardsPerRun ??
              DEFAULT_BOARD_AGENT_POLICY.maxCardsPerRun,
            approvalTtlMinutes:
              policy?.approvalTtlMinutes ??
              DEFAULT_BOARD_AGENT_POLICY.approvalTtlMinutes,
          },
        },
      });
      return {
        nextVersion,
        beforeVersion: current.agentPolicyVersion,
        beforePolicy,
      };
    });

    noteFacts({
      change: policy === null ? "restored" : "updated",
      versionAfter: result.nextVersion,
      changedFields: ["policy"],
    });
    await this.securityAudit.record({
      userId: actorId,
      actorId,
      actorType: "human",
      action: "board.agent_policy_changed",
      targetType: "board",
      targetId: boardId,
      details: {
        version: result.nextVersion,
        reset: policy === null,
        destructive: policy?.destructive ?? "approval",
        requireApprovalFor: policy?.requireApprovalFor ?? null,
        maxCommandsPerRun: policy?.maxCommandsPerRun ?? null,
        maxCardsPerRun: policy?.maxCardsPerRun ?? null,
        approvalTtlMinutes: policy?.approvalTtlMinutes ?? null,
        before: {
          version: result.beforeVersion,
          policy:
            (result.beforePolicy as unknown as Prisma.InputJsonValue) ?? null,
        },
        after: {
          version: result.nextVersion,
          policy: (policy as unknown as Prisma.InputJsonValue) ?? null,
        },
      },
    });

    return this.getAgentPolicy(boardId);
  }

  private policyConflict(currentVersion: number): ConflictException {
    return new ConflictException({
      message: "Agent policy changed — reload and try again",
      code: "version_conflict",
      conflict: "version",
      currentVersion,
      details: { currentVersion },
    });
  }

  /** Boards where the caller is a member (§7.4). Pending invitations don't
   * count, and neither does an expired VIEWER (TASK-147, B4): the row still
   * exists until a request lazily cleans it, so the expiry must be in the
   * query or a lapsed guest keeps the board in their listing.
   */
  async listBoards(userId: string): Promise<BoardSummary[]> {
    const memberships = await this.prisma.boardMember.findMany({
      where: {
        userId,
        board: { deletedAt: null },
        ...activeMembershipWhere(),
      },
      include: {
        board: {
          include: {
            _count: { select: { columns: { where: { deletedAt: null } } } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Card counts for every board in two constant-size queries (TASK-101):
    // a per-board `count()` was N+1. `Card` has no `boardId`, so group the
    // cards by column and fold each column into its board.
    const boardIds = memberships.map((membership) => membership.boardId);
    const cardCounts = new Map<string, number>();
    if (boardIds.length > 0) {
      const [groups, columns] = await Promise.all([
        this.prisma.card.groupBy({
          by: ["columnId"],
          where: {
            // TASK-153: the counter is the number of cards a view can show —
            // archived cards and cards of a soft-deleted column are not it.
            column: { boardId: { in: boardIds }, deletedAt: null },
            deletedAt: null,
            archivedAt: null,
          },
          _count: { _all: true },
        }),
        this.prisma.column.findMany({
          where: { boardId: { in: boardIds }, deletedAt: null },
          select: { id: true, boardId: true },
        }),
      ]);
      const columnToBoard = new Map(
        columns.map((column) => [column.id, column.boardId]),
      );
      for (const group of groups) {
        const boardId = columnToBoard.get(group.columnId);
        if (boardId === undefined) continue;
        cardCounts.set(
          boardId,
          (cardCounts.get(boardId) ?? 0) + group._count._all,
        );
      }
    }

    const summaries: BoardSummary[] = [];
    for (const membership of memberships) {
      summaries.push(
        toBoardSummary(
          membership.board,
          {
            cards: cardCounts.get(membership.boardId) ?? 0,
            columns: membership.board._count.columns,
          },
          membership.role,
        ),
      );
    }
    return summaries;
  }

  /** Create a board with the caller as its first ADMIN (§7.4). */
  async createBoard(
    userId: string,
    dto: CreateBoardDto,
    principal?: AuthPrincipal,
    origin: { internalId?: string; adminId?: string } = {},
  ): Promise<BoardAggregate> {
    const title = dto.title.trim();
    if (title.length === 0) {
      throw beforeWrite(new BadRequestException("title must not be blank"));
    }
    const hasTemplate = dto.template != null;
    const board = await captureCommandTransaction<{
      id: string;
      publish?: () => Promise<void>;
    }>(
      (work) =>
        this.prisma.$transaction(work, { timeout: 15_000, maxWait: 10_000 }),
      async (tx) =>
        rollbackOnThrow(async () => {
          // TASK-166 D19: the count and the insert share one transaction and
          // one per-account advisory lock, so two parallel creates cannot both
          // slip past an operator cap.
          await lockBoardQuota(tx, userId);
          // TASK-200.10: this path accepts the user as a member below;
          // take the user-membership key before the membership insert so
          // token revocation/account erasure cannot miss the board.
          await lockUserMemberships(tx, [userId]);
          if (!hasTemplate) {
            await assertAgentTokenCanWriteInTransaction(tx, principal);
          }
          await assertBoardQuota(tx, userId, 1);
          const created = await tx.board.create({
            data: { id: origin.internalId, title },
          });
          if (hasTemplate) {
            // Validate the PAT once for both the board and its commands.
            // The new ID is needed to reject a session from another board.
            await assertAgentCanWriteInTransaction(
              tx,
              created.id,
              principal,
              requestAttribution(principal).agentSessionId,
            );
          }
          // Reserve the board's card-key prefix in the same transaction as
          // the board itself. A collision with an existing (or deleted)
          // board is resolved with a numeric suffix under a global lock.
          await ensureCardKeyNamespace(tx, created.id, title, {
            backfillCompleted: true,
          });
          await tx.boardMember.create({
            data: {
              boardId: created.id,
              userId,
              role: Role.ADMIN,
              acceptedAt: new Date(),
            },
          });
          const initial = initialCommands(created.id, dto);
          if (this.policy) {
            await checkNewBoards(
              tx,
              this.policy,
              {
                ownerId: userId,
                apiTokenId: principal?.apiTokenId ?? null,
                adminId: origin.adminId ?? null,
                source: origin.adminId
                  ? "admin"
                  : initial
                    ? "template"
                    : "blank",
              },
              [{ boardId: created.id, createdObjects: 1 }],
            );
          }
          if (!initial) return { id: created.id };
          const publish = await this.commands.writeInitialBatch(
            tx,
            created.id,
            userId,
            initial,
            principal,
            origin.adminId,
          );
          return { id: created.id, publish };
        }),
    ).catch(async (error: unknown) => {
      // L24: only a timeout from the *write* transaction proves a rollback.
      // A later `getAggregate` P2028 runs outside this catch and stays
      // ambiguous, so the idempotency record is retained.
      if (isTransactionTimeout(error)) {
        if (hasTemplate) {
          // Preserve the starter writer's retry contract for the whole unit.
          const timeout = new ServiceUnavailableException({
            message: "The board is busy — retry the request",
            code: "board_write_timeout",
            retryable: true,
          });
          markGuaranteedRollback(timeout);
          throw timeout;
        }
        markGuaranteedRollback(error);
      }
      // TASK-166.9: the refusal already carries limit/current; record one
      // attention row, then rethrow the original 409 unchanged.
      await this.attention.notifyLimitExceeded(userId, error, {
        resource: "board",
      });
      throw error;
    });
    // The transaction has committed. An effect failure must never release the
    // idempotency key or remove an already initialized board.
    await board.publish?.();
    const code = board.publish ? "starter_read_failed" : "board_read_failed";
    // The board and membership are committed. A failed read must not look
    // like a failed create: retry briefly, then hand the caller a recoverable
    // error with the board id so the UI can open it instead of creating a
    // second board under a new key.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await this.getAggregate(board.id);
      } catch {
        if (attempt === 3) {
          throw new ServiceUnavailableException({
            message: "The board was created; open it from details.boardId",
            code,
            retryable: false,
            boardId: board.id,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
    // Unreachable; the loop either returns or throws.
    throw new ServiceUnavailableException({
      message: "The board was created; open it from details.boardId",
      code,
      retryable: false,
      boardId: board.id,
    });
  }

  /** The whole board aggregate in the frontend `Board` shape (§7.4). */
  async getAggregate(boardId: string): Promise<BoardAggregate> {
    const snapshot = await this.getAggregateWithSeq(boardId);
    return snapshot.board;
  }

  /**
   * TASK-200.6: the cheap metadata behind the board read validator.
   *
   * `aggregateRevision` is the monotonic content revision maintained by
   * database triggers: every Board update and every Card INSERT/UPDATE/DELETE
   * advances it. It is deliberately not `seq` (which can move backwards when
   * old commands are swept) and not `updatedAt` (which misses direct Card
   * writes such as comments, attachments and claim expiry). This query does
   * not load columns/cards/labels, so a conditional request that answers 304
   * never pays for the aggregate.
   */
  async getReadStamp(
    boardId: string,
    budget?: { maxWaitMs?: number; timeoutMs?: number },
  ): Promise<{ revision: bigint; seq: number } | null> {
    // One statement, one MVCC snapshot: the revision and the SSE baseline
    // must describe the same moment. Two independent reads could match a
    // cached revision and still report a newer seq, letting the client skip a
    // command that is not in its cached body.
    const sql = Prisma.sql`
      SELECT b."aggregateRevision" AS "aggregateRevision",
             (SELECT MAX(c."seq") FROM "Command" c WHERE c."boardId" = b."id") AS "seq"
      FROM "Board" b
      WHERE b."id" = ${boardId} AND b."deletedAt" IS NULL
      LIMIT 1
    `;
    type Row = { aggregateRevision: bigint; seq: bigint | null };
    const rows =
      budget?.timeoutMs === undefined
        ? await this.prisma.$queryRaw<Row[]>(sql)
        : await this.prisma.$transaction(
            async (tx) => {
              // Bound the SQL itself, not just the caller's promise. Without
              // this a cancelled conditional request could leave the raw query
              // running on the database after the HTTP response is gone.
              await tx.$queryRaw`SELECT set_config('statement_timeout', ${`${Math.max(1, budget.timeoutMs as number)}ms`}, true)`;
              return tx.$queryRaw<Row[]>(sql);
            },
            {
              ...(budget.maxWaitMs === undefined
                ? {}
                : { maxWait: Math.max(0, budget.maxWaitMs) }),
              timeout: Math.max(1, budget.timeoutMs),
            },
          );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      revision: row.aggregateRevision,
      seq: row.seq === null ? 0 : Number(row.seq),
    };
  }

  /**
   * Cards on a board whose title, description, a checklist item, a comment or
   * a visible attachment file name matches `q` (case-insensitive substring).
   * Comments and attachments live outside the board aggregate, so this is the
   * only way the MCP search can span the whole card (TASK-157, D11).
   *
   * `cardIds` is always complete (an ids-only read). `matches` is opt-in via
   * `includeMatches` and bounded: the board filter passes `false` because it
   * needs ids only, while the API's explanatory list never grows without
   * limit (TASK-177.13 review). Scoped to the board the guard already
   * resolved.
   */
  searchCardFaces(boardId: string, options: BoardCardLookupQuery) {
    const query = normalizeSearchQuery(options.query ?? "");
    return searchBoardCardFaces(this.prisma, boardId, {
      ...options,
      ...(query !== null ? { query } : { query: undefined }),
    });
  }

  async searchCards(
    boardId: string,
    q: string,
    includeMatches = true,
  ): Promise<BoardCardSearchResult> {
    const query = normalizeSearchQuery(q);
    if (query === null) {
      return {
        cardIds: [],
        matches: [],
        matchesTotal: 0,
        matchesTruncated: false,
      };
    }
    const contains = { contains: query, mode: "insensitive" as const };
    // Keys are stored upper-case; normalising the needle keeps the exact
    // lookup on the unique b-tree index (a lower()/ILIKE would not use it).
    const issueKey = query.toUpperCase();
    const cardWhere = {
      column: { boardId },
      deletedAt: null,
    } satisfies Prisma.CardWhereInput;
    const [cards, checklistItems, comments, attachments] = await Promise.all([
      this.prisma.card.findMany({
        where: {
          ...cardWhere,
          OR: [{ title: contains }, { description: contains }, { issueKey }],
        },
        select: { id: true, issueKey: true },
      }),
      this.prisma.checklistItem.findMany({
        where: {
          text: contains,
          deletedAt: null,
          checklist: { card: cardWhere },
        },
        select: { checklist: { select: { cardId: true } } },
      }),
      this.prisma.comment.findMany({
        where: { text: contains, deletedAt: null, card: cardWhere },
        select: { cardId: true },
      }),
      this.prisma.attachment.findMany({
        where: {
          fileName: contains,
          ...CARD_ATTACHMENT_WHERE,
          card: cardWhere,
        },
        select: { cardId: true },
      }),
    ]);

    const ids: string[] = [];
    const seenIds = new Set<string>();
    const addId = (cardId: string) => {
      if (seenIds.has(cardId)) return;
      seenIds.add(cardId);
      ids.push(cardId);
    };
    for (const card of cards) if (card.issueKey === issueKey) addId(card.id);
    for (const card of cards) addId(card.id);
    for (const item of checklistItems) addId(item.checklist.cardId);
    for (const comment of comments) addId(comment.cardId);
    for (const attachment of attachments) addId(attachment.cardId);

    if (!includeMatches) {
      return {
        cardIds: ids,
        matches: [],
        matchesTotal: 0,
        matchesTruncated: false,
      };
    }

    const [
      detailCards,
      detailChecklistItems,
      detailComments,
      detailAttachments,
      titleCards,
      descriptionCards,
      checklistMatches,
      commentMatches,
      attachmentMatches,
      issueKeyCards,
    ] = await Promise.all([
      this.prisma.card.findMany({
        where: {
          ...cardWhere,
          OR: [{ title: contains }, { description: contains }, { issueKey }],
        },
        select: {
          id: true,
          issueKey: true,
          title: true,
          description: true,
        },
        take: BOARD_SEARCH_MATCH_LIMIT,
      }),
      this.prisma.checklistItem.findMany({
        where: {
          text: contains,
          deletedAt: null,
          checklist: { card: cardWhere },
        },
        select: { text: true, checklist: { select: { cardId: true } } },
        take: BOARD_SEARCH_MATCH_LIMIT,
      }),
      this.prisma.comment.findMany({
        where: { text: contains, deletedAt: null, card: cardWhere },
        select: { id: true, cardId: true, text: true },
        orderBy: { createdAt: "desc" },
        take: BOARD_SEARCH_MATCH_LIMIT,
      }),
      this.prisma.attachment.findMany({
        where: {
          fileName: contains,
          ...CARD_ATTACHMENT_WHERE,
          card: cardWhere,
        },
        select: { id: true, cardId: true, fileName: true },
        orderBy: { createdAt: "desc" },
        take: BOARD_SEARCH_MATCH_LIMIT,
      }),
      // Complete per-kind card sets for the truncation signal. They select
      // ids only, so `cardIds` stays complete while the explanation list can
      // be honestly marked incomplete when its raw-row cap cut it short.
      this.prisma.card.findMany({
        where: { ...cardWhere, title: contains },
        select: { id: true },
      }),
      this.prisma.card.findMany({
        where: { ...cardWhere, description: contains },
        select: { id: true },
      }),
      this.prisma.checklistItem.findMany({
        where: {
          text: contains,
          deletedAt: null,
          checklist: { card: cardWhere },
        },
        select: { checklist: { select: { cardId: true } } },
      }),
      this.prisma.comment.findMany({
        where: { text: contains, deletedAt: null, card: cardWhere },
        select: { cardId: true },
      }),
      this.prisma.attachment.findMany({
        where: {
          fileName: contains,
          ...CARD_ATTACHMENT_WHERE,
          card: cardWhere,
        },
        select: { cardId: true },
      }),
      this.prisma.card.findMany({
        where: { ...cardWhere, issueKey },
        select: { id: true, title: true, issueKey: true },
      }),
    ]);

    const matchesTotal =
      new Set(titleCards.map((card) => card.id)).size +
      new Set(descriptionCards.map((card) => card.id)).size +
      new Set(issueKeyCards.map((card) => card.id)).size +
      new Set(checklistMatches.map((item) => item.checklist.cardId)).size +
      new Set(commentMatches.map((comment) => comment.cardId)).size +
      new Set(attachmentMatches.map((attachment) => attachment.cardId)).size;
    const matches: BoardSearchMatch[] = [];
    const seenMatches = new Set<string>();
    const addMatch = (match: BoardSearchMatch) => {
      const key = `${match.cardId}:${match.matchIn}`;
      if (seenMatches.has(key) || matches.length >= BOARD_SEARCH_MATCH_LIMIT) {
        return;
      }
      seenMatches.add(key);
      matches.push(match);
    };
    const needle = query.toLowerCase();
    for (const card of issueKeyCards) {
      addMatch({
        cardId: card.id,
        matchIn: "issueKey",
        cardTitle: card.title,
        issueKey: card.issueKey ?? undefined,
      });
    }
    for (const card of detailCards) {
      if (card.title.toLowerCase().includes(needle)) {
        addMatch({
          cardId: card.id,
          matchIn: "title",
          cardTitle: card.title,
          issueKey: card.issueKey ?? undefined,
        });
      }
      if (card.description?.toLowerCase().includes(needle)) {
        addMatch({
          cardId: card.id,
          matchIn: "description",
          text: searchSnippet(card.description, query),
        });
      }
    }
    for (const item of detailChecklistItems) {
      addMatch({
        cardId: item.checklist.cardId,
        matchIn: "checklist",
        text: searchSnippet(item.text, query),
      });
    }
    for (const comment of detailComments) {
      addMatch({
        cardId: comment.cardId,
        matchIn: "comment",
        text: searchSnippet(comment.text, query),
        commentId: comment.id,
      });
    }
    for (const attachment of detailAttachments) {
      addMatch({
        cardId: attachment.cardId,
        matchIn: "attachment",
        text: searchSnippet(attachment.fileName, query),
        attachmentId: attachment.id,
      });
    }
    return {
      cardIds: ids,
      matches,
      matchesTotal,
      matchesTruncated: matchesTotal > matches.length,
    };
  }

  /** Link picker identities across live memberships, without card content. */
  async searchReferencesAcrossBoards(
    userId: string,
    q: string,
    boardIdScope?: string | null,
  ): Promise<WorkspaceSearchResult> {
    const query = normalizeSearchQuery(q);
    const empty = { matches: [], total: 0, truncated: false };
    if (query === null) return { ...empty, referenceMatches: [] };

    const contains = { contains: query, mode: "insensitive" as const };
    const board = workspaceSearchScope(userId, boardIdScope);
    const cardWhere = { deletedAt: null, column: { board } };
    const epicWhere = { deletedAt: null, board };
    const cardSelect = {
      id: true,
      title: true,
      issueKey: true,
      column: { select: { boardId: true, board: { select: { title: true } } } },
    } as const;
    const epicSelect = {
      id: true,
      title: true,
      issueNumber: true,
      boardId: true,
      board: { select: { title: true } },
    } as const;
    const issueKey = query.toUpperCase();
    const epicNumber = parseEpicIssueKey(query);
    const [keyedCards, keyedEpics, titleCards, titleEpics] = await Promise.all([
      cardIssueKeyNumber(issueKey) === null
        ? []
        : this.prisma.card.findMany({
            where: { ...cardWhere, issueKey },
            select: cardSelect,
            take: WORKSPACE_SEARCH_LIMIT,
          }),
      epicNumber === undefined
        ? []
        : this.prisma.epic.findMany({
            where: { ...epicWhere, issueNumber: BigInt(epicNumber) },
            select: epicSelect,
            orderBy: { boardId: "asc" },
            take: WORKSPACE_SEARCH_LIMIT,
          }),
      this.prisma.card.findMany({
        where: {
          ...cardWhere,
          OR: [{ title: contains }, { column: { board: { title: contains } } }],
        },
        select: cardSelect,
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        take: WORKSPACE_SEARCH_LIMIT / 2,
      }),
      this.prisma.epic.findMany({
        where: {
          ...epicWhere,
          OR: [{ title: contains }, { board: { title: contains } }],
        },
        select: epicSelect,
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        take: WORKSPACE_SEARCH_LIMIT / 2,
      }),
    ]);
    const results = new Map<string, WorkspaceReferenceMatch>();
    for (const card of [...keyedCards, ...titleCards]) {
      results.set("card:" + card.id, {
        kind: "card",
        id: card.id,
        title: card.title,
        boardId: card.column.boardId,
        boardTitle: card.column.board.title,
        ...(card.issueKey === null ? {} : { issueKey: card.issueKey }),
      });
    }
    for (const epic of [...keyedEpics, ...titleEpics]) {
      results.set("epic:" + epic.id, {
        kind: "epic",
        id: epic.id,
        title: epic.title,
        boardId: epic.boardId,
        boardTitle: epic.board.title,
        issueNumber: Number(epic.issueNumber),
      });
    }
    const referenceMatches = [...results.values()]
      .sort((a, b) => {
        const exact = (match: WorkspaceReferenceMatch) =>
          match.kind === "card"
            ? match.issueKey === issueKey
            : match.issueNumber === epicNumber;
        return Number(exact(b)) - Number(exact(a));
      })
      .slice(0, WORKSPACE_SEARCH_LIMIT);
    return { ...empty, referenceMatches };
  }

  /**
   * Comment and attachment filename matches across every board the caller is
   * an active member of (TASK-177.13). One bounded request replaces N+1
   * per-board searches from the global palette. Only text absent from the
   * board aggregate is returned; titles, descriptions, labels and checklists
   * are matched locally. A board-scoped PAT sees only its own board.
   *
   * Rows are grouped per card *before* the cap, then the two kinds are merged
   * newest-first. A single chatty card therefore cannot consume the whole
   * budget and hide a file hit elsewhere. `total` keeps the truncated answer
   * honest.
   */
  async searchMatchesAcrossBoards(
    userId: string,
    q: string,
    boardIdScope?: string | null,
  ): Promise<WorkspaceSearchResult> {
    const query = normalizeSearchQuery(q);
    if (query === null) return { matches: [], total: 0, truncated: false };
    const contains = { contains: query, mode: "insensitive" as const };
    const board = workspaceSearchScope(userId, boardIdScope);
    const cardWhere = {
      deletedAt: null,
      column: { board },
    } satisfies Prisma.CardWhereInput;
    const commentWhere = {
      text: contains,
      deletedAt: null,
      card: cardWhere,
    } satisfies Prisma.CommentWhereInput;
    const attachmentWhere = {
      fileName: contains,
      ...CARD_ATTACHMENT_WHERE,
      card: cardWhere,
    } satisfies Prisma.AttachmentWhereInput;

    // TASK-200.9: descriptions and checklist items are no longer part of the
    // list-facing read model, so the palette cannot match them locally any
    // more. The detail lists stay bounded; the two cheap aggregate reads keep
    // `total` honest when more than 200 rows match.
    const issueKeyQuery = query.toUpperCase();
    const epicIssueNumber = parseEpicIssueKey(query);
    const [
      descriptionCards,
      checklistItems,
      descriptionTotal,
      checklistCards,
      issueKeyCards,
      epicKeyMatches,
    ] = await Promise.all([
      this.prisma.card.findMany({
        where: { ...cardWhere, description: contains },
        select: {
          id: true,
          title: true,
          description: true,
          updatedAt: true,
          column: {
            select: {
              boardId: true,
              board: { select: { title: true } },
            },
          },
        },
        orderBy: { updatedAt: "desc" },
        take: WORKSPACE_SEARCH_LIMIT,
      }),
      this.prisma.checklistItem.findMany({
        where: {
          text: contains,
          deletedAt: null,
          checklist: { deletedAt: null, card: cardWhere },
        },
        select: {
          text: true,
          checklist: {
            select: {
              cardId: true,
              card: {
                select: {
                  title: true,
                  updatedAt: true,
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
        orderBy: { checklist: { card: { updatedAt: "desc" } } },
        take: WORKSPACE_SEARCH_LIMIT,
      }),
      this.prisma.card.count({
        where: { ...cardWhere, description: contains },
      }),
      this.prisma.card.findMany({
        where: {
          ...cardWhere,
          checklists: {
            some: {
              deletedAt: null,
              items: { some: { text: contains, deletedAt: null } },
            },
          },
        },
        select: { id: true },
      }),
      // Exact key match on the unique index. Used by the global palette
      // before the card's summary page has been hydrated.
      this.prisma.card.findMany({
        where: { ...cardWhere, issueKey: issueKeyQuery },
        select: {
          id: true,
          title: true,
          issueKey: true,
          archivedAt: true,
          updatedAt: true,
          column: {
            select: {
              id: true,
              title: true,
              boardId: true,
              board: { select: { title: true, archivedAt: true } },
            },
          },
        },
        take: WORKSPACE_SEARCH_LIMIT,
      }),
      epicIssueNumber === undefined
        ? []
        : this.prisma.epic.findMany({
            where: {
              issueNumber: BigInt(epicIssueNumber),
              deletedAt: null,
              board: { ...board, archivedAt: null },
            },
            select: {
              id: true,
              issueNumber: true,
              title: true,
              boardId: true,
              board: { select: { title: true } },
            },
            orderBy: { boardId: "asc" },
            take: WORKSPACE_SEARCH_LIMIT,
          }),
    ]);

    // One row per card+kind before the cap: 200 comments on one card become
    // one comment match, not 200 rows that starve every other card.
    const [commentGroups, attachmentGroups] = await Promise.all([
      this.prisma.comment.groupBy({
        by: ["cardId"],
        where: commentWhere,
        _max: { createdAt: true },
      }),
      this.prisma.attachment.groupBy({
        by: ["cardId"],
        where: attachmentWhere,
        _max: { createdAt: true },
      }),
    ]);
    const total =
      commentGroups.length +
      attachmentGroups.length +
      descriptionTotal +
      checklistCards.length +
      issueKeyCards.length;

    const picks = [
      ...commentGroups.map((group) => ({
        kind: "comment" as const,
        cardId: group.cardId,
        at: group._max.createdAt,
      })),
      ...attachmentGroups.map((group) => ({
        kind: "attachment" as const,
        cardId: group.cardId,
        at: group._max.createdAt,
      })),
    ]
      .filter((pick): pick is typeof pick & { at: Date } => pick.at !== null)
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, WORKSPACE_SEARCH_LIMIT);
    const commentPicks = picks.filter((pick) => pick.kind === "comment");
    const attachmentPicks = picks.filter((pick) => pick.kind === "attachment");

    const [comments, attachments] = await Promise.all([
      commentPicks.length === 0
        ? Promise.resolve([])
        : this.prisma.comment.findMany({
            where: {
              AND: [
                commentWhere,
                {
                  OR: commentPicks.map((pick) => ({
                    cardId: pick.cardId,
                    createdAt: pick.at,
                  })),
                },
              ],
            },
            select: {
              id: true,
              cardId: true,
              text: true,
              createdAt: true,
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
            orderBy: { createdAt: "desc" },
          }),
      attachmentPicks.length === 0
        ? Promise.resolve([])
        : this.prisma.attachment.findMany({
            where: {
              AND: [
                attachmentWhere,
                {
                  OR: attachmentPicks.map((pick) => ({
                    cardId: pick.cardId,
                    createdAt: pick.at,
                  })),
                },
              ],
            },
            select: {
              id: true,
              cardId: true,
              fileName: true,
              createdAt: true,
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
            orderBy: { createdAt: "desc" },
          }),
    ]);

    const rows = [
      ...issueKeyCards.map((card) => ({
        at: card.updatedAt.getTime(),
        boardId: card.column.boardId,
        boardTitle: card.column.board.title,
        cardId: card.id,
        cardTitle: card.title,
        match: {
          matchIn: "issueKey" as const,
          issueKey: card.issueKey!,
          columnId: card.column.id,
          columnTitle: card.column.title,
          cardArchived: card.archivedAt !== null,
          boardArchived: card.column.board.archivedAt !== null,
        },
      })),
      ...descriptionCards.map((card) => ({
        at: card.updatedAt.getTime(),
        boardId: card.column.boardId,
        boardTitle: card.column.board.title,
        cardId: card.id,
        cardTitle: card.title,
        match: {
          matchIn: "description" as const,
          text: searchSnippet(card.description ?? "", query),
        },
      })),
      ...checklistItems.map((item) => ({
        at: item.checklist.card.updatedAt.getTime(),
        boardId: item.checklist.card.column.boardId,
        boardTitle: item.checklist.card.column.board.title,
        cardId: item.checklist.cardId,
        cardTitle: item.checklist.card.title,
        match: {
          matchIn: "checklist" as const,
          text: searchSnippet(item.text, query),
        },
      })),
      ...comments.map((comment) => ({
        at: comment.createdAt.getTime(),
        boardId: comment.card.column.boardId,
        boardTitle: comment.card.column.board.title,
        cardId: comment.cardId,
        cardTitle: comment.card.title,
        match: {
          matchIn: "comment" as const,
          text: searchSnippet(comment.text, query),
          commentId: comment.id,
        },
      })),
      ...attachments.map((attachment) => ({
        at: attachment.createdAt.getTime(),
        boardId: attachment.card.column.boardId,
        boardTitle: attachment.card.column.board.title,
        cardId: attachment.cardId,
        cardTitle: attachment.card.title,
        match: {
          matchIn: "attachment" as const,
          text: searchSnippet(attachment.fileName, query),
          attachmentId: attachment.id,
        },
      })),
    ].sort(
      (a, b) =>
        Number(b.match.matchIn === "issueKey") -
          Number(a.match.matchIn === "issueKey") || b.at - a.at,
    );

    const matches: WorkspaceSearchMatch[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const key = `${row.boardId}:${row.cardId}:${row.match.matchIn}`;
      if (seen.has(key) || matches.length >= WORKSPACE_SEARCH_LIMIT) continue;
      seen.add(key);
      matches.push({
        boardId: row.boardId,
        boardTitle: row.boardTitle,
        cardId: row.cardId,
        cardTitle: row.cardTitle,
        ...row.match,
      });
    }
    return {
      matches,
      ...(epicKeyMatches.length > 0
        ? {
            epicKeyMatches: epicKeyMatches.map((epic) => ({
              id: epic.id,
              issueNumber: Number(epic.issueNumber),
              title: epic.title,
              boardId: epic.boardId,
              boardTitle: epic.board.title,
            })),
          }
        : {}),
      total,
      truncated: total > matches.length,
    };
  }

  /**
   * The aggregate together with the command `seq` it reflects (TASK-30) —
   * the baseline the SSE client resumes from (`?since=`), served as the
   * `X-Board-Seq` header of `GET /boards/:id`.
   *
   * Both reads share one REPEATABLE READ snapshot, so a command committing
   * while the aggregate loads is never half-in half-out: the snapshot's seq
   * either predates the command (it arrives as a delta) or includes it (the
   * aggregate already has it). Under READ COMMITTED the aggregate could be
   * newer than the reported seq and the delta would replay committed
   * commands on top of their own effects.
   */
  async getAggregateWithSeq(
    boardId: string,
    tx?: Prisma.TransactionClient,
    budget?: { maxWaitMs?: number; timeoutMs?: number },
  ): Promise<{ board: BoardAggregate; seq: number; revision: bigint }> {
    const read = async (
      reader: Prisma.TransactionClient,
      snapshot: boolean,
    ) => {
      // TASK-200.10: a revision-keyed hit is valid in this REPEATABLE READ
      // snapshot — the loader confirms the revision from the board row it
      // reads in the same transaction, so it is never newer than the seq.
      // A miss from our own snapshot may warm the cache; a caller-supplied
      // READ COMMITTED transaction must not.
      const loaded = await this.boardAggregates.loadWithRevision(
        reader,
        boardId,
        { snapshot },
      );
      if (!loaded) throw new NotFoundException("Board not found");
      const max = await reader.command.aggregate({
        where: { boardId },
        _max: { seq: true },
      });
      return {
        board: loaded.board,
        seq: max._max.seq === null ? 0 : Number(max._max.seq),
        revision: loaded.revision,
      };
    };
    // A caller supplying a transaction holds the board write lock.
    return tx
      ? read(tx, false)
      : this.prisma.$transaction((reader) => read(reader, true), {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          // TASK-200.6: the HTTP read path passes its budget. Without these,
          // a saturated pool or a slow aggregate surfaced as P2028 → 500
          // internal_error.
          ...(budget?.maxWaitMs !== undefined
            ? { maxWait: budget.maxWaitMs }
            : {}),
          ...(budget?.timeoutMs !== undefined
            ? { timeout: budget.timeoutMs }
            : {}),
        });
  }

  /**
   * Soft-delete a board and cascade the flag to its children (§7.0).
   *
   * Only **live** children are stamped (TASK-156): a checklist the user
   * removed before the board went down must stay deleted for the 30-day
   * window, otherwise an admin restore would resurrect it. Memberships are
   * deliberately kept (they are inert while `Board.deletedAt` is set and are
   * the only record of who may see a restored board); the purge job reclaims
   * them with the rest of the subtree.
   */
  async deleteBoard(
    boardId: string,
    actorId: string,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
    principal?: AuthPrincipal,
    approvalApplied = false,
    requireEmpty = false,
  ): Promise<void> {
    const board = await this.prisma.board.findUnique({
      where: { id: boardId },
      select: {
        title: true,
        members: {
          where: { role: Role.ADMIN, acceptedAt: { not: null } },
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { userId: true },
        },
      },
    });
    if (!board) {
      throw beforeWrite(new NotFoundException("Board not found"));
    }
    const ownerId = board.members[0]?.userId ?? actorId;
    const cascade = await this.boardWrite.run(
      boardId,
      async (tx) => {
        // The first deletion stamp identifies the exact subtree for restore.
        // Rechecking under the board lock also covers simultaneous admin requests.
        const current = await tx.board.findUnique({
          where: { id: boardId },
          select: { deletedAt: true },
        });
        if (!current) throw new NotFoundException("Board not found");
        if (current.deletedAt)
          throw new ConflictException("Board is already deleted");
        const journal = new BoardCascadeJournal(boardId);
        if (
          requireEmpty &&
          (await tx.boardMember.count({
            where: { boardId, acceptedAt: { not: null } },
          })) > 0
        ) {
          throw new ConflictException("Board is no longer empty");
        }
        // Restore uses the board timestamp to identify live links revoked by
        // this cascade. Never reuse a previous manual revocation timestamp.
        const { _max } = await tx.boardShare.aggregate({
          where: { boardId, mode: "live", revokedAt: { not: null } },
          _max: { revokedAt: true },
        });
        const now = new Date(
          Math.max(Date.now(), (_max.revokedAt?.getTime() ?? 0) + 1),
        );

        const cards = await tx.card.findMany({
          where: { column: { boardId }, deletedAt: null },
          select: { id: true },
        });
        const cardIds = cards.map((card) => card.id);
        const checklists =
          cardIds.length === 0
            ? []
            : await tx.checklist.findMany({
                where: { cardId: { in: cardIds }, deletedAt: null },
                select: { id: true },
              });
        const checklistIds = checklists.map((checklist) => checklist.id);

        if (checklistIds.length > 0) {
          journal.record(
            "item",
            await tx.checklistItem.updateManyAndReturn({
              select: { id: true },
              where: { checklistId: { in: checklistIds }, deletedAt: null },
              data: { deletedAt: now },
            }),
          );
          journal.record(
            "checklist",
            await tx.checklist.updateManyAndReturn({
              select: { id: true },
              where: { id: { in: checklistIds } },
              data: { deletedAt: now },
            }),
          );
        }
        // Card links (TASK-46) carry `deletedAt` like every other child and
        // must be flagged with them, or the purge job would leave the rows
        // behind after the board itself is gone.
        journal.record(
          "link",
          await tx.cardLink.updateManyAndReturn({
            select: { id: true },
            where: { boardId, deletedAt: null },
            data: { deletedAt: now },
          }),
        );
        if (cardIds.length > 0) {
          journal.record(
            "card",
            await tx.card.updateManyAndReturn({
              select: { id: true, issueKey: true },
              where: { id: { in: cardIds } },
              data: { deletedAt: now },
            }),
          );
        }
        journal.record(
          "column",
          await tx.column.updateManyAndReturn({
            select: { id: true },
            where: { boardId, deletedAt: null },
            data: { deletedAt: now },
          }),
        );
        journal.record(
          "label",
          await tx.label.updateManyAndReturn({
            select: { id: true },
            where: { boardId, deletedAt: null },
            data: { deletedAt: now },
          }),
        );
        journal.record(
          "epic",
          await tx.epic.updateManyAndReturn({
            select: { id: true, issueNumber: true },
            where: { boardId, deletedAt: null },
            data: { deletedAt: now, version: { increment: 1 } },
          }),
        );
        // A live share of a deleted board is dead by definition — revoke it so
        // the master panel shows an explicit "revoked" instead of a link that
        // silently answers 410. Snapshot shares deliberately survive the board
        // (a frozen copy), so they are left untouched.
        journal.record(
          "share",
          await tx.boardShare.updateManyAndReturn({
            select: { id: true },
            where: { boardId, mode: "live", revokedAt: null },
            data: { revokedAt: now },
          }),
        );
        await tx.board.update({
          where: { id: boardId },
          data: { deletedAt: now },
        });
        // INBOX-11: a board delete is a tombstone for every notification
        // scope, not only mentions. Removing all board-scoped rows and their
        // queued letters here means a later board restore cannot revive them.
        await deleteBoardAttention(tx, boardId);
        // TASK-166: a board delete is account-contour accountability, not a
        // board content event. The row survives the soft-delete + purge.
        await tx.securityAuditLog.create({
          data: {
            userId: ownerId,
            actorId,
            actorType: attribution.actorType,
            apiTokenId: attribution.apiTokenId,
            agentSessionId: attribution.agentSessionId,
            action: "board.deleted",
            targetType: "board",
            targetId: boardId,
            details: { boardTitle: board.title },
          },
        });
        return journal;
      },
      pauseGateFor(principal, attribution.agentSessionId, {
        action: "board.delete",
        approvalApplied,
      }),
    );
    cascade.committed("deleted");
    // TASK-200.5: the board row is now soft-deleted. Open SSE streams keep
    // only a membership snapshot, so clear it on this node and every replica;
    // their next keep-alive sees `board.deletedAt` and closes.
    this.realtime.publishInvalidation({ kind: "board", boardId });
  }

  /**
   * Accepted members of the board (§7.4) — readable by any role, VIEWER
   * included.
   *
   * M15: an expired VIEWER is deliberately kept visible to an ADMIN rather
   * than silently filtered out. The row still exists until the member calls
   * the board (lazy cleanup) or an ADMIN removes it; hiding it left the admin
   * unable to see or revoke a lapsed guest, and the invite path then answered
   * 409 forever.
   *
   * `includeExpired` is opt-in (and the controller restricts it to ADMIN):
   * the default directory stays the *active* roster, because assignee
   * pickers, filters and mention lists must never offer a member the server
   * will refuse to assign.
   */
  async listMembers(
    boardId: string,
    includeExpired = false,
  ): Promise<BoardMemberDto[]> {
    const members = await this.prisma.boardMember.findMany({
      where: {
        boardId,
        ...(includeExpired
          ? { acceptedAt: { not: null } }
          : activeMembershipWhere()),
      },
      include: { user: true },
      orderBy: { createdAt: "asc" },
    });
    for (const member of members)
      noteEntity("member", member.id, "returned", boardId);
    return members.map(toMemberDto);
  }

  /**
   * Pending invitations of a board (ADMIN only): the member list above shows
   * accepted rows, so without this an inviter could neither see nor cancel a
   * wrong address or role until the invitee answered.
   */
  async listPendingInvitations(
    boardId: string,
  ): Promise<BoardPendingInvitationDto[]> {
    const rows = await this.prisma.boardMember.findMany({
      where: {
        boardId,
        acceptedAt: null,
        // A pending row can predate hosted registration or survive a
        // disabled or unverified account. Keep it hidden while ineligible.
        ...(this.registrationFlow === "email-first"
          ? { user: HOSTED_INVITEE }
          : {}),
      },
      include: { user: true },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      displayName: row.user.displayName,
      email: row.user.email,
      role: row.role,
      expiresAt: row.expiresAt?.getTime() ?? null,
      createdAt: row.createdAt.getTime(),
    }));
  }

  /**
   * Invite a user by email (ADMIN only, enforced by the guard).
   *
   * Opt-in since the TASK-35 addendum: the row is created as a **pending
   * invitation** (`acceptedAt: null`) and confers no access — the invitee
   * accepts or declines it from the notifications bell. `expiresAt` is
   * meaningful for VIEWER only — a time-limited read-only guest (§7.0). For
   * ADMIN/MEMBER it is ignored and stored as null. The invite is an
   * `Activity` event (not a reducer command) recording who invited whom.
   *
   * Non-enumerating (review "minor" items): the answer never reveals whether
   * an account exists for the address. An unknown address, a known one and a
   * repeat invite of a still-pending invitee all answer the same `201` with
   * the same masked projection (`userId: ""`, no profile fields) — only an
   * already-*accepted* eligible member is a `409`, and those are on the
   * board's own member list anyway. In hosted registration an ineligible
   * recipient takes the same rollback path as an unknown address. Legacy
   * registration can create a pending row before address confirmation.
   */
  async inviteMember(
    boardId: string,
    actorId: string,
    dto: InviteMemberDto,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
    principal?: AuthPrincipal,
    approvalApplied = false,
  ): Promise<{ response: BoardMemberDto; consumeApproval: boolean }> {
    const email = dto.email.trim().toLowerCase();
    const expiresAt = this.resolveExpiresAt(dto.role, dto.expiresAt, null);
    const masked: BoardMemberDto = {
      userId: "",
      displayName: null,
      email,
      role: dto.role,
      expiresAt: expiresAt?.getTime() ?? null,
      avatarColor: null,
      avatarPath: null,
    };
    // Resolve only the key needed to lock this account. Its address and
    // verification may change while this request waits for the board.
    const recipient = {
      email: { equals: email, mode: "insensitive" },
      ...(this.registrationFlow === "email-first" ? HOSTED_INVITEE : {}),
    } satisfies Prisma.UserWhereInput;
    const target = await this.prisma.user.findFirst({
      where: recipient,
      select: { id: true },
    });

    // The duplicate check lives inside the board lock (TASK-100): two
    // concurrent invites would otherwise both pass the read and one `create`
    // would surface a raw P2002 as a 500. The lock serializes them, and the
    // unique constraint is the final backstop.
    const result = await this.boardWrite
      .run(
        boardId,
        async (tx) => {
          const reserve = async (previous?: { expiresAt: Date | null }) => {
            try {
              await this.policy?.direct(tx, {
                operation: "member.invite",
                actorId,
                apiTokenId: attribution.apiTokenId,
                boardId,
                previousExpiry: previous
                  ? (previous.expiresAt?.getTime() ?? null)
                  : "absent",
                expiresAt: expiresAt?.getTime() ?? null,
              });
            } catch {
              throw new InvitationPolicyFailure();
            }
          };
          const user =
            target &&
            (await tx.user.findFirst({
              where: {
                id: target.id,
                ...recipient,
              },
              select: {
                id: true,
                email: true,
                emailVerifiedAt: true,
                disabledAt: true,
                locale: true,
              },
            }));
          if (!user) {
            await reserve();
            throw new NoInvitationRecipient();
          }
          const canNotify =
            user.emailVerifiedAt !== null && user.disabledAt === null;
          // INBOX-10: every branch that leaves a pending invitation stages
          // the transactional letter in the same transaction. The helper is
          // a no-op for an unknown/unverified/disabled account, so the
          // invite response stays non-enumerating.
          const stage = async (
            invitation: {
              id: string;
              boardId: string;
              userId: string;
              role: Role;
              expiresAt: Date | null;
              board: { title: string };
              invitedBy: { displayName: string | null; email: string } | null;
            },
            membershipChanged: boolean,
          ) => {
            if (!canNotify) return;
            noteMembership(invitation, true);
            const mailId = await stageInvitationMail(tx, {
              invitation,
              boardTitle: invitation.board.title,
              inviter: invitation.invitedBy,
              recipient: user,
            });
            if (mailId === null) return;
            try {
              await this.policy?.direct(tx, {
                operation: "invitation.mail",
                actorId,
                apiTokenId: attribution.apiTokenId,
                boardId,
                membershipChanged,
              });
            } catch {
              throw new InvitationPolicyFailure();
            }
          };
          const existing = await tx.boardMember.findUnique({
            where: { boardId_userId: { boardId, userId: user.id } },
            include: {
              board: { select: { title: true } },
              invitedBy: { select: { displayName: true, email: true } },
            },
          });
          if (existing) {
            if (existing.acceptedAt !== null) {
              // M15: a lapsed VIEWER's accepted row used to answer 409 and
              // block re-invitation until the lazy cleanup happened. Turn it
              // back into a fresh pending invitation instead — acceptance is
              // required again, so no access is silently revived.
              const expired =
                existing.expiresAt !== null &&
                existing.expiresAt.getTime() <= Date.now();
              if (!expired) {
                noteMembership(existing);
                throw new ConflictException("User is already a board member");
              }
              await reserve(existing);
              const revived = await tx.boardMember.update({
                where: { id: existing.id },
                data: {
                  role: dto.role,
                  expiresAt,
                  acceptedAt: null,
                  invitedById: actorId,
                },
                include: {
                  board: { select: { title: true } },
                  invitedBy: { select: { displayName: true, email: true } },
                },
              });
              await tx.activity.create({
                data: {
                  boardId,
                  type: "member_invited",
                  actorId,
                  actorType: attribution.actorType,
                  apiTokenId: attribution.apiTokenId,
                  agentSessionId: attribution.agentSessionId,
                  agentName: attribution.agentName,
                  details: {
                    userId: user.id,
                    email: user.email,
                    role: dto.role,
                    expiresAt: expiresAt ? expiresAt.toISOString() : null,
                  },
                },
              });
              await stage(revived, true);
              return { created: null, canNotify };
            }
            if (existing.acceptedAt === null) {
              // A pending invite must not swallow a material change
              // (TASK-156, item 37): an expired one is invisible in the feed
              // but still blocks a fresh row until the sweep, and a repeat
              // invite with a different role/TTL used to be a silent no-op —
              // the invitee never saw the new role. Revive the row with the
              // new role/TTL/inviter instead. Only a truly identical pending
              // invite stays an idempotent no-op — a 409 here would tell the
              // inviter the account exists.
              const expired =
                existing.expiresAt !== null &&
                existing.expiresAt.getTime() <= Date.now();
              const roleChanged = existing.role !== dto.role;
              const ttlChanged =
                (expiresAt?.getTime() ?? null) !==
                (existing.expiresAt?.getTime() ?? null);
              // A retry with the same past expiry cannot revive the invite.
              if (roleChanged || ttlChanged) {
                await reserve(existing);
                const revived = await tx.boardMember.update({
                  where: { id: existing.id },
                  data: { role: dto.role, expiresAt, invitedById: actorId },
                  include: {
                    board: { select: { title: true } },
                    invitedBy: { select: { displayName: true, email: true } },
                  },
                });
                await stage(revived, true);
              } else if (!expired) {
                // A truly identical repeat is not a new invitation, but it is
                // still a retry: `skipDuplicates` keeps an already-staged (or
                // already-sent) letter from being created twice, and revives
                // the letter if the first invite predated verification.
                await stage(existing, false);
              }
              return { created: null, canNotify };
            }
            throw new ConflictException("User is already a board member");
          }
          await reserve();
          const created = await tx.boardMember.create({
            data: {
              boardId,
              userId: user.id,
              role: dto.role,
              expiresAt,
              acceptedAt: null,
              invitedById: actorId,
            },
            include: {
              board: { select: { title: true } },
              invitedBy: { select: { displayName: true, email: true } },
            },
          });
          await tx.activity.create({
            data: {
              boardId,
              type: "member_invited",
              actorId,
              actorType: attribution.actorType,
              apiTokenId: attribution.apiTokenId,
              agentSessionId: attribution.agentSessionId,
              agentName: attribution.agentName,
              details: {
                userId: user.id,
                email: user.email,
                role: dto.role,
                expiresAt: expiresAt ? expiresAt.toISOString() : null,
              },
            },
          });
          await stage(created, true);
          return { created, canNotify };
        },
        pauseGateFor(principal, attribution.agentSessionId, {
          action: "member.invite",
          approvalApplied,
        }),
        { lockUserIds: target ? [actorId, target.id] : [actorId] },
      )
      .catch((error: unknown) => {
        if (isGuaranteedRollback(error)) {
          if (error instanceof InvitationPolicyFailure)
            return "refused" as const;
          if (error instanceof NoInvitationRecipient) return "unused" as const;
        }
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          const conflict = new ConflictException(
            "User is already a board member",
          );
          throw isGuaranteedRollback(error) ? beforeWrite(conflict) : conflict;
        }
        throw error;
      });
    // A permitted attempt spends its approval even when the reservation
    // rolled back for a missing recipient. Replays must look identical too.
    if (typeof result === "string")
      return { response: masked, consumeApproval: result === "unused" };
    // INBOX-09: only a newly created pending row reaches the invitee's
    // personal stream. A revive/update of an existing pending invite keeps
    // the same feed row and is reconciled by the normal list/poll refresh; a
    // failed or rolled-back transaction never publishes. The address must be
    // verified: an unverified account cannot see the invitation list either.
    const { created, canNotify } = result;
    if (created) noteFacts({ change: "created", phase: "pending" });
    if (created && canNotify) {
      this.realtime.publishUser(created.userId, {
        type: "invitation.created",
        invitation: {
          id: created.id,
          boardId,
          boardTitle: created.board.title,
          role: created.role,
          expiresAt: created.expiresAt?.getTime() ?? null,
          createdAt: created.createdAt.getTime(),
          invitedByName: created.invitedBy?.displayName ?? null,
          invitedByEmail: created.invitedBy?.email ?? null,
        },
      });
    }
    // Wake the durable dispatcher right after the commit so the letter does
    // not wait for the periodic pass. Harmless when no row was staged.
    if (canNotify) void this.delivery.kick();
    return { response: masked, consumeApproval: true };
  }

  /**
   * Change a member's role and/or VIEWER expiry (ADMIN only).
   *
   * The last ADMIN of a board can never be demoted — otherwise nobody could
   * manage the board anymore (§7.4). The change lands in the feed as
   * `member_role_changed` / `member_expiry_changed`; a patch that changes
   * nothing writes no event.
   */
  async updateMember(
    boardId: string,
    actorId: string,
    targetUserId: string,
    dto: UpdateMemberDto,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
    principal?: AuthPrincipal,
    approvalApplied = false,
  ): Promise<BoardMemberDto> {
    const updated = await this.boardWrite.run(
      boardId,
      async (tx) => {
        const member = await tx.boardMember.findUnique({
          where: { boardId_userId: { boardId, userId: targetUserId } },
          include: {
            user: true,
            board: { select: { title: true } },
            invitedBy: { select: { displayName: true, email: true } },
          },
        });
        if (!member) throw new NotFoundException("Board member not found");
        noteMembership(member);
        const role = dto.role ?? member.role;
        const demoting =
          member.acceptedAt !== null &&
          member.role === Role.ADMIN &&
          role !== Role.ADMIN;
        const expiresAt = this.resolveExpiresAt(
          role,
          dto.expiresAt,
          member.expiresAt,
        );
        const roleChanged = role !== member.role;
        const expiryChanged =
          (expiresAt?.getTime() ?? null) !==
          (member.expiresAt?.getTime() ?? null);
        const accepted = member.acceptedAt !== null;
        if (!roleChanged && !expiryChanged) {
          return { row: member, roleChanged, expiryChanged, accepted };
        }
        // Last-ADMIN guard runs inside the board lock (TASK-100): two
        // concurrent demotes would otherwise both pass and leave the board
        // adminless. A pending invitation is not a member yet.
        if (demoting) {
          await this.assertNotLastAdmin(tx, boardId, targetUserId, "demote");
        }
        const row = await tx.boardMember.update({
          where: { id: member.id },
          data: { role, expiresAt },
          include: {
            user: true,
            board: { select: { title: true } },
            invitedBy: { select: { displayName: true, email: true } },
          },
        });
        if (roleChanged) {
          await tx.activity.create({
            data: {
              boardId,
              type: "member_role_changed",
              actorId,
              actorType: attribution.actorType,
              apiTokenId: attribution.apiTokenId,
              agentSessionId: attribution.agentSessionId,
              agentName: attribution.agentName,
              details: {
                userId: member.userId,
                email: member.user.email,
                from: member.role,
                to: role,
              },
            },
          });
        }
        if (expiryChanged) {
          await tx.activity.create({
            data: {
              boardId,
              type: "member_expiry_changed",
              actorId,
              actorType: attribution.actorType,
              apiTokenId: attribution.apiTokenId,
              agentSessionId: attribution.agentSessionId,
              agentName: attribution.agentName,
              details: {
                userId: member.userId,
                email: member.user.email,
                from: member.expiresAt?.toISOString() ?? null,
                to: expiresAt?.toISOString() ?? null,
              },
            },
          });
        }
        // A pending invitation needs fresh copy after a role or expiry change.
        // A refusal rolls back the edit and preserves the preceding letter.
        const mailId = accepted
          ? null
          : await stageInvitationMail(tx, {
              invitation: row,
              boardTitle: row.board.title,
              inviter: row.invitedBy,
              recipient: row.user,
            });
        await this.policy?.direct(tx, {
          operation: "member.update",
          actorId,
          apiTokenId: attribution.apiTokenId,
          boardId,
          membershipId: row.id,
          previousExpiry: member.expiresAt?.getTime() ?? null,
          state: accepted ? "accepted" : "pending",
          invitationStaged: mailId !== null,
        });
        return { row, roleChanged, expiryChanged, accepted };
      },
      pauseGateFor(principal, attribution.agentSessionId, {
        action: "member.update",
        approvalApplied,
      }),
      { lockUserIds: [actorId, targetUserId] },
    );
    // A real role/expiry change rewrites the directory every open member
    // list shows; a no-op PATCH stays silent (mirrors the activity write).
    if ((updated.roleChanged || updated.expiryChanged) && updated.accepted) {
      this.realtime.publish(boardId, {
        type: "membership",
        boardId,
        userId: targetUserId,
        change: "updated",
      });
    }
    // A pending invitation change staged a fresh identity; wake the
    // dispatcher after the commit. Accepted members stage nothing.
    if (!updated.accepted && (updated.roleChanged || updated.expiryChanged)) {
      void this.delivery.kick();
    }
    noteFacts({
      change:
        updated.roleChanged || updated.expiryChanged ? "updated" : "unchanged",
      changedFields: [
        ...(updated.roleChanged ? ["role" as const] : []),
        ...(updated.expiryChanged ? ["expiry" as const] : []),
      ],
    });
    return toMemberDto(updated.row);
  }

  /** Remove a member (ADMIN only); the last ADMIN cannot be removed. */
  async removeMember(
    boardId: string,
    actorId: string,
    targetUserId: string,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
    principal?: AuthPrincipal,
    approvalApplied = false,
  ): Promise<void> {
    // Pending invitations are not members — deleting the row cancels the
    // invitation and never trips the last-ADMIN guard. The guard runs inside
    // the board lock (TASK-100) so a concurrent demote+remove cannot leave
    // the board adminless.
    const member = await this.boardWrite.run(
      boardId,
      async (tx) => {
        const member = await tx.boardMember.findUnique({
          where: { boardId_userId: { boardId, userId: targetUserId } },
          include: { user: true },
        });
        if (!member) throw new NotFoundException("Board member not found");
        noteMembership(member);
        const removingAdmin =
          member.acceptedAt !== null && member.role === Role.ADMIN;
        if (removingAdmin) {
          await this.assertNotLastAdmin(tx, boardId, targetUserId, "remove");
        }
        await tx.boardMember.delete({ where: { id: member.id } });
        // A pending invitation's letter must not outlive the invitation (and
        // must not retain the recipient address until dispatch/retention).
        if (member.acceptedAt === null) {
          await cancelInvitationMail(tx, member.userId, boardId);
        }
        await tx.activity.create({
          data: {
            boardId,
            type: "member_removed",
            actorId,
            actorType: attribution.actorType,
            apiTokenId: attribution.apiTokenId,
            agentSessionId: attribution.agentSessionId,
            agentName: attribution.agentName,
            details: {
              userId: member.userId,
              email: member.user.email,
              role: member.role,
            },
          },
        });
        return member;
      },
      pauseGateFor(principal, attribution.agentSessionId, {
        action: "member.remove",
        approvalApplied,
      }),
    );
    noteFacts({ change: "deleted" });
    // An accepted member has an open SSE stream: tell it the membership is
    // gone so it stops following the board (the endpoint closes that
    // stream), instead of leaving a ghost that only notices on reconnect.
    // Pending invitations never had a stream — deleting the row is enough.
    if (member.acceptedAt !== null) {
      this.realtime.publish(boardId, {
        type: "membership",
        boardId,
        userId: member.userId,
        change: "removed",
      });
    }
  }

  /**
   * Leave a board as the caller (TASK-177.2, G-02). MEMBER and VIEWER may
   * leave freely; an ADMIN may leave only while another accepted ADMIN
   * remains, so a board can never be orphaned. The row is hard-deleted like
   * an admin removal — authored cards/comments and their `actorId` are
   * untouched — and the feed records `member_left` (not `member_removed`,
   * which says someone else did it).
   *
   * Publishing `membership: left` both refreshes open rosters and closes
   * the leaver's own SSE stream (see `events.controller.ts`).
   */
  async leaveBoard(
    boardId: string,
    userId: string,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
  ): Promise<void> {
    const member = await this.boardWrite.run(boardId, async (tx) => {
      // Idempotent self-leave (TASK-177.2 review): the route deliberately has
      // no membership precondition, so a retried DELETE after a lost response
      // finds no row and answers success. A board that does not exist is
      // still a 404; an absent row on a live board means "already left".
      const board = await tx.board.findFirst({
        where: { id: boardId, deletedAt: null },
        select: { id: true },
      });
      if (!board) throw new NotFoundException("Board not found");
      const member = await tx.boardMember.findUnique({
        where: { boardId_userId: { boardId, userId } },
        include: { user: true },
      });
      if (!member || member.acceptedAt === null) {
        return null;
      }
      noteMembership(member);
      if (member.role === Role.ADMIN) {
        await this.assertNotLastAdmin(tx, boardId, userId, "leave");
      }
      await tx.boardMember.delete({ where: { id: member.id } });
      await tx.activity.create({
        data: {
          boardId,
          type: "member_left",
          actorId: userId,
          actorType: attribution.actorType,
          apiTokenId: attribution.apiTokenId,
          agentSessionId: attribution.agentSessionId,
          agentName: attribution.agentName,
          details: {
            userId: member.userId,
            email: member.user.email,
            role: member.role,
          },
        },
      });
      return member;
    });
    if (member === null) return;
    noteFacts({ change: "deleted" });
    // `left` is deliberate: another tab must say "You left the board", not
    // "access revoked", while an admin removal keeps `removed`.
    this.realtime.publish(boardId, {
      type: "membership",
      boardId,
      userId: member.userId,
      change: "left",
    });
  }

  /**
   * Export the board as the shared envelope (the UI file format), readable
   * by every member including VIEWER (§7.4).
   */
  /**
   * Preflight used by both the single-board export and the account bundle:
   * `pg_column_size` catches a grossly oversized board before `getAggregate`
   * allocates it. Epic descriptions can be compressed or stored out of line,
   * so include their full text length. The exact 25 MB check still runs on
   * the serialized string.
   */
  async assertExportFitsPreflight(boardId: string): Promise<void> {
    const [estimate] = await this.prisma.$queryRaw<Array<{ bytes: bigint }>>`
      SELECT (
        COALESCE((SELECT SUM(pg_column_size(c.*))
          FROM "Card" c JOIN "Column" col ON col.id = c."columnId"
          WHERE col."boardId" = ${boardId} AND c."deletedAt" IS NULL), 0)
        + COALESCE((SELECT SUM(pg_column_size(col.*))
          FROM "Column" col
          WHERE col."boardId" = ${boardId} AND col."deletedAt" IS NULL), 0)
        + COALESCE((SELECT SUM(pg_column_size(l.*))
          FROM "Label" l
          WHERE l."boardId" = ${boardId} AND l."deletedAt" IS NULL), 0)
        + COALESCE((SELECT SUM(GREATEST(pg_column_size(e.*), octet_length(e.description)))
          FROM "Epic" e
          WHERE e."boardId" = ${boardId} AND e."deletedAt" IS NULL), 0)
        + COALESCE((SELECT SUM(pg_column_size(cl.*))
          FROM "CardLink" cl
          WHERE cl."boardId" = ${boardId} AND cl."deletedAt" IS NULL), 0)
        + COALESCE((SELECT SUM(pg_column_size(ca.*))
          FROM "CardLabel" ca
          JOIN "Card" c ON c.id = ca."cardId"
          JOIN "Column" col ON col.id = c."columnId"
          WHERE col."boardId" = ${boardId} AND c."deletedAt" IS NULL), 0)
        + COALESCE((SELECT SUM(pg_column_size(ch.*))
          FROM "Checklist" ch
          JOIN "Card" c ON c.id = ch."cardId"
          JOIN "Column" col ON col.id = c."columnId"
          WHERE col."boardId" = ${boardId} AND c."deletedAt" IS NULL
            AND ch."deletedAt" IS NULL), 0)
        + COALESCE((SELECT SUM(pg_column_size(ci.*))
          FROM "ChecklistItem" ci
          JOIN "Checklist" ch ON ch.id = ci."checklistId"
          JOIN "Card" c ON c.id = ch."cardId"
          JOIN "Column" col ON col.id = c."columnId"
          WHERE col."boardId" = ${boardId} AND c."deletedAt" IS NULL
            AND ch."deletedAt" IS NULL AND ci."deletedAt" IS NULL), 0)
      )::bigint AS bytes
    `;
    assertBoardExportSize(Number(estimate?.bytes ?? 0));
  }

  async exportBoardSerialized(boardId: string): Promise<string> {
    await this.assertExportFitsPreflight(boardId);
    // `getAggregate` already carries `agentPolicy` (absent = defaults); it is
    // the only TASK-166 field that belongs in an export. Pause state and
    // policy version are operational and never travel.
    const exportable = { ...(await this.getAggregate(boardId)) };
    // Operational pause state never travels in an export (ADR §6.3).
    delete exportable.agentsPausedAt;
    delete exportable.agentsPausedBy;
    delete exportable.agentsPauseReason;
    const serialized = serializeExport([exportable]);
    // TASK-166.6: the guard runs once, on the exact string the controller
    // streams. No JSON.parse → re-serialize round trip.
    assertBoardExportSize(Buffer.byteLength(serialized, "utf8"));
    return serialized;
  }

  /** `POST /boards/import?dryRun=1`: validate and count, write nothing. */
  async previewImport(
    userId: string,
    body: unknown,
  ): Promise<BoardImportPreviewDto> {
    const boards = this.parseEnvelope(body);
    if (boards.length === 0) {
      throw new BadRequestException("The envelope contains no boards");
    }
    let withinLimit = true;
    try {
      await assertBoardQuota(this.prisma, userId, boards.length);
    } catch (error) {
      if (error instanceof ConflictException) {
        withinLimit = false;
      } else {
        throw error;
      }
    }
    return {
      boards: boards.length,
      cards: boards.reduce(
        (sum, board) => sum + Object.keys(board.cards).length,
        0,
      ),
      columns: boards.reduce((sum, board) => sum + board.columns.length, 0),
      labels: boards.reduce((sum, board) => sum + board.labels.length, 0),
      epics: boards.reduce((sum, board) => sum + (board.epics?.length ?? 0), 0),
      withinLimit,
    };
  }

  /** Import a board envelope, atomically (TASK-149, B16). */
  async importBoards(
    userId: string,
    body: unknown,
    principal?: AuthPrincipal,
  ): Promise<BoardAggregate[]> {
    // The server cap is enforced inside the transaction (below), so this
    // parse only checks structure; `null` disables the local 10-board guard.
    let boards: Board[];
    try {
      boards = this.parseEnvelope(body);
    } catch (error) {
      markGuaranteedRollback(error);
      throw error;
    }
    if (boards.length === 0) {
      throw beforeWrite(
        new BadRequestException("The envelope contains no boards"),
      );
    }
    let createdIds: string[];
    try {
      createdIds = await this.prisma.$transaction(
        async (tx) =>
          rollbackOnThrow(async () => {
            await lockBoardQuota(tx, userId);
            // TASK-200.10: this path accepts the user as a member below;
            // take the user-membership key before the membership insert so
            // token revocation/account erasure cannot miss the board.
            await lockUserMemberships(tx, [userId]);
            await assertAgentTokenCanWriteInTransaction(tx, principal);
            await assertBoardQuota(tx, userId, boards.length);
            const imported = [];
            for (const board of boards) {
              imported.push(await persistBoard(tx, board, userId));
            }
            if (this.policy) {
              await checkNewBoards(
                tx,
                this.policy,
                {
                  ownerId: userId,
                  source: "import",
                  apiTokenId: principal?.apiTokenId ?? null,
                  adminId: null,
                },
                imported,
              );
            }
            return imported.map(({ boardId }) => boardId);
          }),
        { timeout: IMPORT_TIMEOUT_MS, maxWait: 10_000 },
      );
    } catch (error) {
      // A large envelope can outlive the budget; that is a retryable overload,
      // not a 500 (TASK-156).
      if (isTransactionTimeout(error)) {
        // L24: the transaction rolled back; the idempotency key must be
        // released so the caller can retry immediately instead of waiting
        // out the 24 h in-progress TTL.
        const timeout = new ServiceUnavailableException(
          "Import timed out; please retry",
        );
        markGuaranteedRollback(timeout);
        throw timeout;
      }
      // TASK-166.9: the board cap is also a quota attention event.
      await this.attention.notifyLimitExceeded(userId, error, {
        resource: "board",
      });
      throw error;
    }
    return Promise.all(createdIds.map((id) => this.getAggregate(id)));
  }

  /**
   * Import accepts the export envelope either as a parsed object (normal
   * HTTP JSON body) or as a raw JSON string, and reuses the shared
   * `parseExport` (which runs the lenient `normalizeBoards` clamp mode).
   */
  private parseEnvelope(body: unknown): BoardState {
    try {
      // Express has already parsed a normal JSON body; only a raw string
      // (legacy/multipart path) needs JSON.parse. TASK-166.6 removes the old
      // stringify → parse round trip for the common case.
      return typeof body === "string"
        ? parseExport(body, { maxBoards: null })
        : parseExportValue(body, { maxBoards: null });
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : "Invalid export file",
      );
    }
  }

  /**
   * `expiresAt` applies to VIEWER only. For other roles it is dropped;
   * for VIEWER, `undefined` keeps the current value and `null` clears it.
   */
  private resolveExpiresAt(
    role: Role,
    requested: string | null | undefined,
    current: Date | null,
  ): Date | null {
    if (role !== Role.VIEWER) {
      return null;
    }
    if (requested === undefined) {
      return current;
    }
    if (requested === null) {
      return null;
    }
    const parsed = new Date(requested);
    if (Number.isNaN(parsed.getTime())) {
      throw beforeWrite(
        new BadRequestException("expiresAt must be a valid ISO date"),
      );
    }
    return parsed;
  }

  private async assertNotLastAdmin(
    tx: Prisma.TransactionClient,
    boardId: string,
    targetUserId: string,
    action: "demote" | "remove" | "leave",
  ): Promise<void> {
    const otherAdmins = await tx.boardMember.count({
      where: {
        boardId,
        role: Role.ADMIN,
        userId: { not: targetUserId },
        // TASK-177.2 review: an expired row is not a functioning admin —
        // activeMembershipWhere keeps "another admin exists" honest.
        ...activeMembershipWhere(),
      },
    });
    if (otherAdmins === 0) {
      throw new ConflictException({
        message: `Cannot ${action} the last ADMIN of the board`,
        // TASK-177.2: the client maps this to "another admin is required"
        // instead of the generic invite conflict.
        code: "last_admin",
        action,
      });
    }
  }
}

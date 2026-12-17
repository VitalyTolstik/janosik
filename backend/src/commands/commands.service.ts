import { prepareBatch } from "./prepare-batch";
import { CommandPolicy } from "./command-policy";
import { assertReplayIdentity } from "./command-identity";
import { PolicyGate } from "@/common/write-policy";
import {
  beginCommand,
  replayCommand,
  finishCommand,
  noteCommandChecks,
  noteCommandSequence,
  runCommandTransaction,
} from "@/common/journal-commands";
import { rememberRemoval, replayRemovals } from "@/common/journal-replay";
import { currentJournalCapture } from "@/common/request-context";
import { requestKey, persistCommand } from "@/common/journal-history.service";
import {
  commandLinks,
  JournalLinks,
  storedCommandLinks,
} from "@/common/journal-entities";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import type { ApprovalRequest, Board as BoardRow } from "@prisma/client";
import type {
  ActorType,
  Board,
  BoardAction,
  BoardScopedAction,
  CardLink,
  Checklist,
  CommandDeltaEntry,
  CommandResponse,
  ConflictError,
  EntityVersions,
} from "@janosik/shared";
import {
  atWipLimit,
  boardReducer,
  cardOf,
  duplicateChecklistId,
  duplicateChecklistItemId,
  epicOf,
  evaluateCardTransition,
  evaluateTransition,
  hasLinkedPair,
  isCardLinkType,
  LIMITS,
  MAX_COMMAND_BYTES,
  newCardLabelError,
  readBoardWorkflow,
  workflowReferenceError,
  wouldCloseBlocksCycle,
  withEpicIssueNumbers,
} from "@janosik/shared";
import type {
  AgentRunKind,
  ApprovalPlan,
  BoardAggregate,
  BoardRole,
  WorkflowConflictDetails,
  WorkflowDecision,
} from "@janosik/shared";
import { ApprovalsService } from "@/approvals/approvals.service";
import {
  approvalPlanHash,
  classifyPlan,
  planFromPreparedCommands,
  type PlanRequirement,
} from "@/approvals/approval-plan";
import { emptyBoardAggregate, toCard, toEpic } from "@/boards/board-aggregate";
import type { CardWithRelations } from "@/boards/board-aggregate";
import { BoardAggregateLoader } from "@/boards/board-aggregate-loader";
import {
  loadTargetedBoardAggregate,
  targetedCardIds,
  targetedIndexColumnIds,
} from "./targeted-board";
import { PrismaService } from "@/common/prisma/prisma.service";
import { BoardWriteService } from "@/common/board-write.service";
import { markGuaranteedRollback } from "@/common/rollback-certainty";
import { ARCHIVED_BOARD_MESSAGE } from "@/common/archived-board";
import { databaseNow } from "@/common/database-clock";
import { activeMembershipWhere } from "@/common/membership";
import { actorTypeOf, type AuthPrincipal } from "@/auth/auth-principal";
import {
  assertAgentRule,
  classifyCommandAction,
  readBoardAgentPolicy,
} from "@/auth/token-scope";
import { pauseGateFor } from "@/auth/agent-pause";
import {
  type RequestAttribution,
  requestAttribution,
  attributionFields,
  HUMAN_ATTRIBUTION,
} from "@/auth/request-attribution";
import { touchAgentSessionAfterWrite } from "@/agent-sessions/agent-session-context";
import {
  type InternalCommandEvent,
  RealtimeService,
} from "@/realtime/realtime.service";
import { AttentionService } from "@/notifications/attention.service";
import { CatchUpBudget, processCatchUpBudget } from "./catch-up-budget";
import {
  applyCommandWrites,
  collectVersions,
  readLabelAssignments,
} from "./command-writers";
import {
  findMissingRestoreTarget,
  restoreTargetMissing,
} from "./restore-targets";
import {
  type EntityParentageLedger,
  loadCardLinkParentage,
  loadChecklistItemParentage,
  loadChecklistParentage,
  parentageConflict,
} from "./entity-parentage";
import { commandDetails } from "./command-details";
import { commandDetailMap } from "./command-detail-store";
import {
  actionFingerprint,
  actionFingerprintWithoutRestoreAssignee,
  jsonSafe,
  type PreparedCommand,
} from "./command-validation";
import {
  capturePreimage,
  finalizePreimage,
  inverseOf,
  writePreimage,
} from "./run-preimage";
import { referencedEntityIds } from "./referenced-entity-ids";
import type { CreateCommandDto } from "./dto/create-command.dto";

export {
  COMMAND_AT_MAX_SKEW_MS,
  MAX_COMMAND_BYTES_INTERNAL,
  actionFingerprint,
} from "./command-validation";

/** Capture both ends from the reducer state, independent of the wire payload. */
function archiveSnapshot(before: Board, after: Board, action: BoardAction) {
  if (action.type !== "ARCHIVE_CARD" && action.type !== "UNARCHIVE_CARD")
    return;
  const archiving = action.type === "ARCHIVE_CARD";
  const archived = cardOf(archiving ? after : before, action.cardId);
  const activeColumn = (archiving ? before : after).columns.find((c) =>
    c.cardIds.includes(action.cardId),
  );
  if (!archived?.archivedFromColumnId || !activeColumn) return;
  return {
    inverse: action.inverse === true,
    edge: {
      from: archived.archivedFromColumnId,
      to: activeColumn.id,
      archivedAt: archived.archivedAt,
    },
  };
}

/**
 * Only the latest outstanding recovery by this actor is an undo candidate.
 * Cancel exact opposite pairs so a second Ctrl+Z can undo the prior recovery.
 * Never search past a different actor, a recreated card or a missing snapshot.
 */
async function matchesUnarchive(
  tx: Prisma.TransactionClient,
  boardId: string,
  actorId: string,
  cardId: string,
  expected: { from: string; to: string; archivedAt?: number },
): Promise<boolean> {
  const events = await tx.command.findMany({
    where: {
      boardId,
      touches: { has: `card:${cardId}` },
      type: {
        in: [
          "UNARCHIVE_CARD",
          "ARCHIVE_CARD",
          "RESTORE_CARD",
          "RESTORE_COLUMN_CARDS",
          "RESTORE_COLUMN",
          "ADD_CARD",
          "DUPLICATE_CARD",
        ],
      },
    },
    orderBy: { seq: "desc" },
    // The UI stores 50 steps, each of which can have a compensating action.
    take: 101,
    select: { id: true, actorId: true, type: true },
  });
  const snapshots = await commandDetailMap(
    tx,
    boardId,
    events
      .filter((e) => e.type === "UNARCHIVE_CARD" || e.type === "ARCHIVE_CARD")
      .map((e) => e.id),
  );
  const pending: Array<{ type: string; edge: string }> = [];
  for (const event of events) {
    if (
      event.actorId !== actorId ||
      (event.type !== "UNARCHIVE_CARD" && event.type !== "ARCHIVE_CARD")
    )
      return false;
    const data = snapshots.get(event.id);
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const record = data.archive;
    if (
      !record ||
      typeof record !== "object" ||
      Array.isArray(record) ||
      !record.edge
    )
      return false;
    const edge = stableStringify(record.edge);
    const undo = pending.at(-1);
    if (undo && undo.type !== event.type && undo.edge === edge) {
      pending.pop();
    } else if (record.inverse === true) {
      pending.push({ type: event.type, edge });
    } else {
      return (
        !undo &&
        event.type === "UNARCHIVE_CARD" &&
        edge === stableStringify(expected)
      );
    }
  }
  return false;
}

/** The frozen human display detail stored with a command, if present. */
function commandDetail(details: Prisma.JsonValue | null): string | undefined {
  if (typeof details !== "object" || details === null || Array.isArray(details))
    return undefined;
  const detail = (details as { detail?: unknown }).detail;
  return typeof detail === "string" ? detail : undefined;
}

/** Board-local numbers in a stored command result for reconnects. */
function storedEpicIssueNumbers(
  result: Prisma.JsonValue | null,
): Record<string, number> | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return undefined;
  }
  const value = result.epicIssueNumbers;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value).filter(
    (entry): entry is [string, number] =>
      typeof entry[1] === "number" &&
      Number.isSafeInteger(entry[1]) &&
      entry[1] > 0,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** The key map stored in a command's result, validated for replay/deltas. */
function storedIssueKeys(
  result: Prisma.JsonValue | null,
): Record<string, string> | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return undefined;
  }
  const value = (result as { issueKeys?: unknown }).issueKeys;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * TASK-200.11: `CommandKey.id` is the global uniqueness guard. A concurrent
 * request that uses the same client commandId on another board (or the same
 * board through a bypassed pre-check) trips the registry primary key. Postgres
 * reports 23505; Prisma surfaces it as P2002, or P2010 with the SQLSTATE in
 * `meta.code` when a trigger raises it. Both mean the same thing to the client:
 * an id conflict, never a 500.
 */
function isCommandIdConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; meta?: { code?: unknown } };
  return (
    candidate.code === "P2002" ||
    (candidate.code === "P2010" && candidate.meta?.code === "23505")
  );
}

/** Share one pure calculation between previews and transaction steps. */
function reduceCommand(boardId: string, board: Board, action: BoardAction) {
  const [after = board] = boardReducer(
    [board],
    { ...action, boardId } as BoardAction,
    { withActivity: false },
  );
  const changed = stableStringify(board) !== stableStringify(after);
  // Reject duplicate creates before later commands can edit the existing card.
  if (!changed && action.type === "ADD_CARD") {
    throw new BadRequestException(
      newCardLabelError(action.labelIds, board.labels) ?? {
        message: "Card was not created; check the column and card ids",
        field: "action.newCardId",
      },
    );
  }
  return { after, changed };
}

/**
 * Command-log transport (§7.4, TASK-26).
 *
 * The server replays the *same* `boardReducer` the client uses, writes the
 * command row and mirrors the resulting board into the normalized tables
 * through per-action writers (§7.4.1 variant В). `commandId` is the global
 * idempotency key (`CommandKey`), so a retry returns the stored `result`
 * without a second entity or a second `seq`.
 *
 * `SUPPORTED_ACTIONS` is the command surface the reducer and the writers
 * understand: board-scoped columns, cards, labels, checklists (TASK-26/27)
 * plus the board-level `RENAME_BOARD`/`ARCHIVE_BOARD`/`UNARCHIVE_BOARD`
 * commands (TASK-29). Only array-level/aggregate REST operations (board
 * create/import/delete) are rejected here instead of being half-applied.
 *
 * Most commands that reference unknown entities record a reducer no-op.
 * Recovery requires retained rows so it cannot recreate a purged entity.
 */
/**
 * TASK-80: the only actions allowed to skip the collection/WIP guards. They
 * re-add data that already existed (undo of a delete), so refusing them would
 * make undo impossible. The client-supplied `inverse` flag is *not* trusted:
 * any other action — including a forged `inverse: true` on `ADD_CARD` or
 * `SET_CARD_ASSIGN` — is checked exactly like a fresh one.
 */
const RESTORE_ACTIONS = new Set<string>([
  "RESTORE_CARD",
  "RESTORE_COLUMN",
  "RESTORE_COLUMN_CARDS",
  "RESTORE_EPIC",
  "RESTORE_LABEL",
  "RESTORE_CHECKLIST",
  "RESTORE_CHECKLIST_ITEM",
]);

/**
 * Upper bound on a single delta catch-up (TASK-84). The retention sweep keeps
 * the log bounded anyway; this is the belt-and-braces cap so a `?since=0`
 * request can never materialize an unbounded history.
 */
export const COMMAND_DELTA_MAX = 5_000;
/** Sample window for the no-detoast preflight byte estimate. */
export const CATCH_UP_SAMPLE_ROWS = 20;
/** Rows loaded per catch-up page; bounds six concurrent page allocations. */
export const CATCH_UP_PAGE_ROWS = 10;

const DELTA_SELECT = {
  id: true,
  seq: true,
  actorId: true,
  actorType: true,
  apiTokenId: true,
  agentSessionId: true,
  runId: true,
  agentName: true,
  payload: true,
  touches: true,
  result: true,
} as const;
type DeltaRow = Prisma.CommandGetPayload<{ select: typeof DELTA_SELECT }>;

/**
 * One page of the command delta (B-3). `resync` means the gap since the
 * caller's baseline can *not* be replayed faithfully — the delta hit its cap,
 * or the baseline command was trimmed from the log — so the caller must
 * re-read the board snapshot instead of trusting `entries`.
 */
export interface CommandDelta {
  entries: CommandDeltaEntry[];
  resync: boolean;
  /**
   * TASK-200.13: an SSE catch-up transfers its `CatchUpBudget` reservation
   * to the caller. The sequencer calls this after it has emitted/closed the
   * entry array, so the global bytes stay accounted while the objects are
   * still alive. HTTP callers and resync responses have no release.
   */
  release?: () => void;
}

/**
 * TASK-166.7: an explicit run to create for this transport call. The command
 * controller passes it for a PAT batch (`kind: "batch"`) and the run-revert
 * service for an internal audit run (`kind: "revert"`); 166.8 will pass
 * `kind: "plan"` from `POST /plans/apply`. A single destructive PAT command
 * is classified automatically and does not need this.
 */
export interface RunContext {
  kind: AgentRunKind;
  clientRunId?: string;
  planHash?: string;
  revertsRunId?: string;
}

/** One changed assignment after collapsing a batch to its last write per card. */
export interface AppliedCardAssignment {
  cardId: string;
  assigneeId: string | null;
  seq: number;
}

/**
 * TASK-177.20: the assignment fan-out sees only commands this call actually
 * wrote. A replay returns a stored response and contributes no event, and a
 * no-op assignment has no `card:` touch, so neither can notify. Keeping the
 * last change per card also lets a trailing unassign cancel an earlier
 * assignment in the same batch.
 */
export function changedCardAssignments(
  events: ReadonlyArray<
    Pick<InternalCommandEvent, "action" | "touches" | "seq">
  >,
): AppliedCardAssignment[] {
  const latest = new Map<string, AppliedCardAssignment>();
  for (const event of events) {
    const action = event.action;
    if (action.type !== "SET_CARD_ASSIGN") continue;
    if (!event.touches.includes(`card:${action.cardId}`)) continue;
    const assigneeId =
      action.assigneeId === null || action.assigneeId.trim() === ""
        ? null
        : action.assigneeId;
    latest.set(action.cardId, {
      cardId: action.cardId,
      assigneeId,
      seq: event.seq,
    });
  }
  return [...latest.values()];
}

interface BatchWrite {
  responses: CommandResponse[];
  events: InternalCommandEvent[];
  consumedApproval: ApprovalRequest | null;
  runId: string | null;
  createdRun: boolean;
  freshCommandIds: string[];
  finalBoard: BoardAggregate | null;
  finalRevision: bigint | null;
}

/** Result of {@link CommandsService.applyBatch}. */
export interface BatchApplyResult {
  results: CommandResponse[];
  runId: string | null;
  /**
   * True only when this call created the run row. A replay (or an approval
   * replay) returns an existing `runId` with `createdRun: false`, so
   * realtime subscribers are not told about a run they already have.
   */
  createdRun: boolean;
  /**
   * Ids whose rows were written by this call. An id that already existed is
   * an idempotent replay and is absent, which lets internal callers (the
   * master panel) avoid fabricating a second effect such as an audit row.
   */
  freshCommandIds: string[];
}

/** A rollback action that a preview can prove the apply would refuse. */
export interface InversePreconditionFailure {
  touch: string;
  reason:
    | "wip"
    | "assignee_not_member"
    | "not_revertable"
    | "payload_too_large"
    | "epic_conflict"
    | "missing";
  currentVersion: number;
}

/** A lapsed claim is history and grants no active lease. */
function restoredHolder(action: BoardAction, now: Date | null): string | null {
  return action.type === "CLAIM_CARD" &&
    now !== null &&
    action.leaseUntil !== null &&
    action.leaseUntil > now.getTime()
    ? action.claimedBy
    : null;
}

/** Best-effort entity label for a precondition conflict. */
function inverseTouch(action: BoardAction): string {
  const record = action as unknown as Record<string, unknown>;
  const pairs: Array<[string, unknown]> = [
    ["card", record.cardId],
    ["column", record.columnId],
    ["label", record.labelId],
    [
      "epic",
      record.epicId ??
        (action.type === "RESTORE_EPIC" ? action.epic.id : undefined),
    ],
    ["checklist", record.checklistId],
    ["checklistItem", record.itemId],
  ];
  for (const [kind, id] of pairs) {
    if (typeof id === "string" && id !== "") return `${kind}:${id}`;
  }
  return "command:inverse";
}

/** Commands whose plan-limit count depends on the board's current cards. */
const CARD_CREATING_COMMANDS = new Set<string>([
  "ADD_CARD",
  "DUPLICATE_CARD",
  "DUPLICATE_COLUMN",
]);

/**
 * Commands that can change the column/workflow state a later command is
 * classified against. A plan is a sequence: `SET_BOARD_WORKFLOW` can make a
 * column Done and `UNARCHIVE_CARD`/`MOVE_CARD` after it must be judged on the
 * changed workflow, even when the stored board has no done columns yet.
 */
const CLASSIFICATION_STRUCTURE_COMMANDS = new Set<string>([
  "SET_BOARD_WORKFLOW",
  "ADD_COLUMN",
  "DELETE_COLUMN",
  "DUPLICATE_COLUMN",
  "MOVE_COLUMN",
  "ARCHIVE_COLUMN_CARDS",
  "RESTORE_COLUMN",
  "RESTORE_COLUMN_CARDS",
]);

/**
 * Does the plan-limit card count need the current board? `ADD_CARD`/copy
 * commands can collide with existing ids, and a copied column depends on its
 * source cards, so those read the aggregate before the lock. An edit-only
 * plan counts zero creates on any board shape.
 */
function planCreatesCards(plan: ApprovalPlan): boolean {
  return (plan.commands ?? []).some((command) =>
    CARD_CREATING_COMMANDS.has(String(command.action.type)),
  );
}

/**
 * `classifyPlan` only reads the board for done-column transitions, but it
 * replays the whole plan first. A workflow/column command can therefore make
 * a later recovery or move a Done transition even when the *stored* workflow
 * has no done columns. Force the real snapshot for those structure-changing
 * plans; otherwise an edit/claim/delete plan can be classified on the
 * content-free shell. `DUPLICATE_CARD` has no source column in the action, so
 * it stays conservative (TASK-200.4).
 */
function planNeedsClassificationSnapshot(
  plan: ApprovalPlan,
  workflow: unknown,
): boolean {
  const commands = plan.commands ?? [];
  if (commands.length === 0) return false;
  if (
    commands.some((command) =>
      CLASSIFICATION_STRUCTURE_COMMANDS.has(String(command.action.type)),
    )
  ) {
    return true;
  }
  const done = new Set(readBoardWorkflow(workflow)?.doneColumnIds ?? []);
  if (done.size === 0) return false;
  return commands.some((command) => {
    const action = command.action as unknown as BoardAction;
    switch (action.type) {
      case "ADD_CARD":
        return done.has(action.columnId);
      case "MOVE_CARD":
        return done.has(action.toColumnId);
      case "UNARCHIVE_CARD":
        // An omitted target defaults to the first column, which may be Done.
        return true;
      case "DUPLICATE_CARD":
        return true;
      default:
        return false;
    }
  });
}

/** One command plus whether this call wrote it or returned a stored replay. */
export interface CommandApplyResult {
  response: CommandResponse;
  /** `false` when the commandId already existed and the stored result was returned. */
  applied: boolean;
}

/** Options shared by the single-command and batch transports. */
export interface ApplyOptions {
  allowOversize?: boolean;
  actorType?: ActorType;
  actorRole?: Role;
  /** Authenticated master, separate from the user acting on the board. */
  adminId?: string;
  /** TASK-166 attribution; the server fills it from the principal. */
  attribution?: RequestAttribution;
  /** TASK-166 scope/destructive gate; only the REST transport passes it. */
  principal?: AuthPrincipal;
  /** TASK-166.5 `X-Approval-Id` for the exact plan being applied. */
  approvalId?: string;
  /** TASK-166.7 explicit run; omitted lets the service classify the call. */
  run?: RunContext;
  /** TASK-166.7 idempotency key from a single-command body. */
  clientRunId?: string;
  /**
   * TASK-166.8: a plan stores the intent without `action.at`; the apply
   * stamps the server clock like an approved plan does. Set by the plan
   * transport for every caller, not only one carrying an approval.
   */
  allowMissingAt?: boolean;
  /** Apply the board run limits to human plan/apply as well as PAT writes. */
  enforcePlanLimits?: boolean;
  /**
   * TASK-166.7: revalidation hook that runs inside the board transaction,
   * after the advisory lock and before any command is applied. The run-revert
   * path uses it to close the TOCTOU gap between its pre-flight conflict
   * check and the inverse writes.
   */
  guard?: (tx: Prisma.TransactionClient) => Promise<void>;
  /**
   * TASK-176.8: run a fresh-command precondition after the idempotency lookup.
   * An exact replay returns its stored result and never calls this hook, so
   * an admin retry stays idempotent even after the target card changed state.
   */
  beforeApplyFresh?: (tx: Prisma.TransactionClient) => Promise<void>;
  /**
   * TASK-180.2 M13: the internal run-revert path may restore a deleted entity
   * past the *current* WIP/collection limits (it is putting back what the run
   * removed). Never accepted from a request body — the command controller
   * does not populate it; only `RunsService` does.
   */
  exemptRestoreLimits?: boolean;
  /**
   * TASK-180.2 M7: a run revert restores the pre-run claim state. That can be
   * a release (the run acquired the lease) or an acquisition (the run claimed
   * over a lapsed lease and the inverse restores the old holder/lease). The
   * revert is issued by a human ADMIN acting for the run, so the holder check
   * steps aside here. Internal only; external CLAIM_CARD callers stay guarded.
   */
  exemptClaimGuard?: boolean;
  /** TASK-166.7 internal post-apply hook, inside the board transaction. */
  afterRun?: (
    tx: Prisma.TransactionClient,
    runId: string,
    results: CommandResponse[],
  ) => Promise<void>;
  /**
   * TASK-200.7: the caller is a card intent (claim/move/field patch), so the
   * board snapshot may be the targeted one — the shell plus the named card(s)
   * and, for a move, the active card order. Never set this for a normal
   * command whose reducer may read an unrelated card.
   */
  targeted?: boolean;
  /**
   * TASK-200.7: stable hash of the original card intent (not the
   * server-derived action). Stored on the command row so a retry with the same
   * `commandId` can prove it is the same request even when the action carries
   * a fresh lease or recomputed move coordinates.
   */
  intentFingerprint?: string;
  /**
   * TASK-200.7: canonicalize the stored/hashed approval plan (not the action
   * actually applied). Targeted moves replace resolved indexes with a
   * client-intent marker so an unrelated positional change between approval
   * and retry does not change the plan hash.
   */
  planForApproval?: (plan: ApprovalPlan) => ApprovalPlan;
}

@Injectable()
export class CommandsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardWrite: BoardWriteService,
    private readonly realtime: RealtimeService,
    private readonly approvals: ApprovalsService,
    private readonly boardAggregates: BoardAggregateLoader,
    @Optional() private readonly attention?: AttentionService,
    @Optional()
    private readonly catchUpBudget: CatchUpBudget = processCatchUpBudget,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  /**
   * Apply one command idempotently, or return its stored result on replay.
   * A thin wrapper over {@link applyBatch} of one, so the single and the
   * batched transports share one code path (TASK-160).
   */
  async apply(
    boardId: string,
    actorId: string,
    dto: CreateCommandDto,
    options: ApplyOptions = {},
  ): Promise<CommandResponse> {
    const applied = await this.applyDetailed(boardId, actorId, dto, options);
    return applied.response;
  }

  /**
   * Like {@link apply}, but also tells an internal caller whether the row was
   * freshly written or replayed from an earlier request. Deliberately not
   * part of the wire response: it exists for admin-only side effects (the
   * `board.command` audit row) that must not be fabricated on a replay.
   */
  async applyDetailed(
    boardId: string,
    actorId: string,
    dto: CreateCommandDto,
    options: ApplyOptions = {},
  ): Promise<CommandApplyResult> {
    const applied = await this.applyBatch(boardId, actorId, [dto], {
      ...options,
      ...(options.run === undefined && dto.clientRunId !== undefined
        ? { clientRunId: dto.clientRunId }
        : {}),
    });
    return {
      response: applied.results[0]!,
      applied: applied.freshCommandIds.includes(dto.commandId),
    };
  }

  /**
   * TASK-200.7: choose the snapshot width for one command batch. A targeted
   * card intent loads the shell and its card(s); a normal command keeps the
   * full aggregate because its reducer may read an unrelated card.
   */
  private async loadCommandBoard(
    client: Prisma.TransactionClient,
    boardId: string,
    board: BoardRow,
    actions: BoardAction[],
    targeted: boolean,
  ): Promise<BoardAggregate | null> {
    if (!targeted) {
      // TASK-200.10: the revision from the row we already hold validates the
      // process cache. A miss loads from the DB and is never stored here;
      // only the post-commit `remember` fills the cache.
      return this.boardAggregates.load(client, boardId, { board });
    }
    const loaded = await loadTargetedBoardAggregate(client, boardId, {
      board,
      cardIds: targetedCardIds(actions),
      indexColumnIds: targetedIndexColumnIds(actions),
    });
    return loaded?.board ?? null;
  }

  /**
   * TASK-200.10 review: a command's in-memory reducer result is not the same
   * as the row a fresh aggregate read returns. Writers normalize (and in
   * `RESTORE_*` ignore) client-supplied fields such as `activity`, `links`,
   * claim attribution and the denormalized attachment badge; a cached
   * `running` board would therefore leak client-controlled state or carry a
   * stale count. Rebuild every card the batch touched from the database with
   * the same mapping as a full load (`toCard` + label/checklist/link rows),
   * replace it in the aggregate, and drop cards that no longer exist.
   *
   * Two queries per batch (cards with relations + their outgoing links), not
   * per card; untouched cards keep the snapshot they were loaded from.
   */
  private async rebuildTouchedCards(
    tx: Prisma.TransactionClient,
    boardId: string,
    board: BoardAggregate,
    cardIds: ReadonlySet<string>,
  ): Promise<void> {
    if (cardIds.size === 0) return;
    const ids = [...cardIds];
    const [rows, links] = await Promise.all([
      tx.card.findMany({
        where: {
          id: { in: ids },
          deletedAt: null,
          column: { boardId },
        },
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
      tx.cardLink.findMany({
        where: { boardId, fromCardId: { in: ids }, deletedAt: null },
        orderBy: [{ position: "asc" }, { id: "asc" }],
      }),
    ]);

    // Same filter and grouping as `loadBoardAggregateWithRevision`.
    const linksBySource = new Map<string, CardLink[]>();
    for (const link of links) {
      if (!isCardLinkType(link.type)) continue;
      const list = linksBySource.get(link.fromCardId) ?? [];
      list.push({
        id: link.id,
        type: link.type,
        targetCardId: link.toCardId,
      });
      linksBySource.set(link.fromCardId, list);
    }
    const boardLabelIds = new Set(board.labels.map((label) => label.id));
    for (const row of rows) {
      board.cards[row.id] = toCard(
        row as CardWithRelations,
        boardLabelIds,
        linksBySource.get(row.id),
      );
    }

    const found = new Set(rows.map((row) => row.id));
    for (const cardId of ids) {
      if (found.has(cardId)) continue;
      delete board.cards[cardId];
      for (const column of board.columns) {
        const index = column.cardIds.indexOf(cardId);
        if (index !== -1) column.cardIds.splice(index, 1);
      }
    }
  }

  /**
   * TASK-200.10 review: a `RESTORE_COLUMN`/`RESTORE_COLUMN_CARDS` payload can
   * list ghost or archived ids in `column.cardIds`; the reducer installs them,
   * while a fresh load derives the column from live, non-archived cards. For
   * every touched column, replace `cardIds` with the persisted rows in
   * `position` order, then sanitize all columns against the rebuilt card map.
   */
  private async rebuildTouchedColumns(
    tx: Prisma.TransactionClient,
    boardId: string,
    board: BoardAggregate,
    columnIds: ReadonlySet<string>,
  ): Promise<void> {
    if (columnIds.size > 0) {
      const rows = await tx.card.findMany({
        where: {
          columnId: { in: [...columnIds] },
          deletedAt: null,
          archivedAt: null,
          column: { boardId },
        },
        select: { id: true, columnId: true },
        orderBy: { position: "asc" },
      });
      const byColumn = new Map<string, string[]>();
      for (const row of rows) {
        const list = byColumn.get(row.columnId) ?? [];
        list.push(row.id);
        byColumn.set(row.columnId, list);
      }
      for (const column of board.columns) {
        if (!columnIds.has(column.id)) continue;
        column.cardIds = byColumn.get(column.id) ?? [];
      }
    }
    // The reducer can also retain a client-supplied id in an untouched
    // column; a fresh load never does. Drop anything absent from `cards` or
    // already archived.
    for (const column of board.columns) {
      column.cardIds = column.cardIds.filter((id) => {
        const card = board.cards[id];
        return card !== undefined && card.archivedAt === undefined;
      });
    }
  }

  /**
   * Apply several commands to one board in a single transaction (TASK-160):
   * one board lock, one aggregate load, one set of pre-checks for the whole
   * batch. Commands are applied in order against a running in-memory
   * aggregate, each still writing its own `Command` row — so `seq`,
   * `commandId` idempotency, attribution, undo and the SSE feed are
   * unchanged. All-or-nothing: any command's failure rolls the batch back.
   *
   * `ifMatch`/`ifMatchVersions` are checked at each command's own point in
   * the batch — a client that batches a create with its fields pins the board
   * version on the *first* command only (the later ones see the earlier
   * command's `seq`).
   */
  async applyBatch(
    boardId: string,
    actorId: string,
    dtos: CreateCommandDto[],
    options: ApplyOptions = {},
  ): Promise<BatchApplyResult> {
    const batch = await this.writeBatch(boardId, actorId, dtos, options);
    await batch.publish();
    return batch.result;
  }

  /** Only for a board inserted by this transaction. The creator checks
   * agent access before policy evaluation and publishes after commit. */
  async writeInitialBatch(
    tx: Prisma.TransactionClient,
    boardId: string,
    ownerId: string,
    dtos: CreateCommandDto[],
    principal?: AuthPrincipal,
    adminId?: string,
  ): Promise<() => Promise<void>> {
    const attribution = requestAttribution(principal);
    const batch = await this.writeBatch(
      boardId,
      ownerId,
      dtos,
      {
        actorType: actorTypeOf(principal),
        actorRole: Role.ADMIN,
        adminId,
        attribution,
        principal,
        ...(principal?.via === "pat"
          ? { run: { kind: "batch" as const } }
          : {}),
      },
      tx,
    );
    return batch.publish;
  }

  private async writeBatch(
    boardId: string,
    actorId: string,
    dtos: CreateCommandDto[],
    options: ApplyOptions,
    creation?: Prisma.TransactionClient,
  ) {
    const reader = creation ?? this.prisma;
    // TASK-157: who issued the commands — a person or an agent (a PAT). The
    // transport resolves it from the request principal; internal callers
    // (admin restores, the demo seeder) default to "human".
    const actorType: ActorType = options.actorType ?? "human";
    // TASK-166: token/session/run attribution. A request can never carry
    // these fields itself — they are resolved from the auth principal.
    const attribution = options.attribution ?? HUMAN_ATTRIBUTION;
    // The caller's board role drives workflow transitions. A normal command
    // passes the membership role resolved by `MembershipGuard`; internal
    // callers (the master panel, demo seeding) act as an ADMIN.
    const actorRole: Role = options.actorRole ?? Role.ADMIN;
    const prepared = prepareBatch(boardId, actorId, dtos, options);

    // TASK-166.5: classify the whole plan before the board lock. If policy
    // requires approval and the caller sent no `X-Approval-Id`, create the
    // exact request and refuse; the transaction below is then never started,
    // so there is no partial apply. A granted approval is re-checked inside
    // the transaction, where it is consumed atomically with the commands.
    const approvalId =
      options.principal?.via === "pat" ? options.approvalId : undefined;
    const plan = planFromPreparedCommands(boardId, prepared);
    // TASK-200.7: the approval is about the client intent, not the source/
    // destination indexes the server resolved for this attempt.
    const approvalPlan = options.planForApproval?.(plan) ?? plan;
    let requirement: PlanRequirement | null = null;
    let existingCommands: number | undefined;
    if (options.principal?.via === "pat") {
      try {
        // TASK-200.4: one row read serves policy, workflow and (when needed)
        // the aggregate loader. The full snapshot is loaded only if the
        // classification touches a done column or the limit count creates
        // cards; an ordinary field edit/claim needs neither.
        const boardRow = await reader.board.findFirst({
          where: { id: boardId, deletedAt: null },
        });
        if (boardRow === null) throw new NotFoundException("Board not found");
        const policy = readBoardAgentPolicy(boardRow.agentPolicy);
        // Resolve commandIds before the snapshot: an exact replay must not
        // pay for a board load or re-check run limits.
        const existing = await reader.command.findMany({
          where: {
            id: { in: prepared.map((entry) => entry.dto.commandId) },
            boardId,
          },
          select: { id: true },
        });
        existingCommands = existing.length;
        const hasFresh = existingCommands !== prepared.length;
        // TASK-200.4: card-creating plans always need the real board here,
        // even when every command replays: the approval seam counts
        // `maxCardsPerRun` against it, and a replay after the cards were
        // soft-deleted must still see the creates. Plain edit/claim/delete
        // replays stay snapshot-free.
        const snapshotNeeded =
          planNeedsClassificationSnapshot(plan, boardRow.workflow) ||
          planCreatesCards(plan);
        // TASK-200.7: a card intent never needs every card. The shell,
        // columns, workflow and its one card are enough for classification —
        // even a move into a done column, where the source card is part of
        // the decision.
        const aggregate = snapshotNeeded
          ? await this.loadCommandBoard(
              reader,
              boardId,
              boardRow,
              prepared.map((entry) => entry.action),
              options.targeted === true,
            )
          : null;
        if (snapshotNeeded && aggregate === null) {
          throw new NotFoundException("Board not found");
        }
        // The shell is only used when classification and the approval seam
        // have both been proven not to read board contents: no done target,
        // no structure change, no card creates.
        const classificationBoard = aggregate ?? emptyBoardAggregate(boardId);
        requirement = classifyPlan(
          plan,
          classificationBoard,
          policy,
          options.principal.tokenIdentity?.trustedCi === true,
        );
        // Enforce the run limits even when an approval is supplied: an approval
        // authorizes the action, not an oversized plan.
        if (creation && requirement.requiresApproval) {
          // An approval cannot reference a board that has not committed.
          throw new ForbiddenException(
            "The board template requires prior approval",
          );
        }
        if (creation && hasFresh) {
          this.approvals.assertPlanLimits(plan, policy, classificationBoard);
        } else if (hasFresh) {
          await this.approvals.assertPlanLimitsForUser(
            plan,
            policy,
            actorId,
            boardId,
            classificationBoard,
          );
        }
        if (approvalId === undefined) {
          await this.approvals.ensureCommandApproval({
            boardId,
            userId: actorId,
            role: actorRole,
            principal: options.principal,
            agentSessionId: attribution.agentSessionId,
            plan: approvalPlan,
            requirement,
            policy,
            prepared,
            // Avoid a second aggregate load on the approval seam: the plan
            // limits above already used this snapshot (or the content-free
            // shell when it creates no cards). TASK-200.4.
            board: classificationBoard,
          });
        }
      } catch (error) {
        markGuaranteedRollback(error);
        throw error;
      }
    }

    // TASK-166.7 (D16): a run is created for a PAT batch, a single destructive
    // PAT command, a plan/apply seam, and the internal human run-revert. An
    // ordinary non-destructive PAT command and every browser command stay
    // outside the run log and keep the existing undo path.
    const requestedRun =
      options.run !== undefined ||
      (options.principal?.via === "pat" &&
        (prepared.length > 1 ||
          requirement?.kind === "destructive" ||
          // An approved plan is always auditable by a run (ADR §10.4), even
          // when it is a single `done`/`custom` command.
          (approvalId !== undefined && requirement !== null)));
    const runKind: AgentRunKind =
      options.run?.kind ?? (prepared.length > 1 ? "batch" : "single");
    const clientRunId = options.run?.clientRunId ?? options.clientRunId ?? null;
    const approvalRequest =
      approvalId !== undefined && requirement !== null
        ? {
            boardId,
            approvalId,
            plan: approvalPlan,
            planHash: approvalPlanHash(approvalPlan),
            requirement,
            principal: options.principal,
            agentSessionId: attribution.agentSessionId,
          }
        : null;
    // Human plans do not produce AgentRun rows. PAT batches may produce
    // one without being a plan. Classify the server entry point instead.
    const executionKind =
      runKind === "revert"
        ? "revert"
        : options.enforcePlanLimits || runKind === "plan"
          ? "plan"
          : null;
    const gate = this.policy;
    // Keep likely replays, pending approvals and known run conflicts in the
    // ordinary board queue. These reads cannot authorize or reject a write.
    const mayExecute = async () => {
      const existing =
        existingCommands ??
        (await this.prisma.command.count({
          where: {
            boardId,
            id: { in: prepared.map((entry) => entry.dto.commandId) },
          },
        }));
      if (existing === prepared.length || (requestedRun && existing > 0))
        return false;
      if (
        requestedRun &&
        clientRunId !== null &&
        (await this.prisma.agentRun.findUnique({
          where: { boardId_clientRunId: { boardId, clientRunId } },
          select: { id: true },
        }))
      )
        return false;
      return (
        !approvalRequest || this.approvals.readyForExecution(approvalRequest)
      );
    };
    // Only the callback survives a retry. Each new transaction acquires its own permit.
    const admitExecution =
      gate && executionKind && !creation && (await mayExecute())
        ? (tx: Prisma.TransactionClient) =>
            gate.admitExecution(tx, {
              actorId,
              boardId,
              kind: executionKind,
            })
        : undefined;

    // Account deletion takes membership locks before the board lock. Only
    // server-built inverses may nominate an owner other than the caller.
    const lockUserIds: string[] = [];
    if (options.exemptClaimGuard) {
      for (const { action } of prepared) {
        if (action.type === "CLAIM_CARD" && action.claimedBy !== null)
          lockUserIds.push(action.claimedBy);
      }
    }
    const transact = (
      write: (tx: Prisma.TransactionClient) => Promise<BatchWrite>,
    ) =>
      creation
        ? write(creation)
        : runCommandTransaction(
            this.boardWrite,
            boardId,
            write,
            pauseGateFor(options.principal, attribution.agentSessionId),
            gate || lockUserIds.length > 0
              ? {
                  lockUserId: gate ? actorId : undefined,
                  lockUserIds,
                  admitExecution,
                }
              : undefined,
          );
    const applied = await transact(
      async (tx: Prisma.TransactionClient): Promise<BatchWrite> => {
        // The board write lock (BoardWriteService) already serializes every
        // command on this board — the `ifMatch` checks below see each
        // committed predecessor. We only need the board to exist; the full
        // row doubles as the aggregate's board read below (TASK-200.4).
        const board = await tx.board.findFirst({
          where: { id: boardId, deletedAt: null },
        });
        if (!board) {
          throw new NotFoundException("Board not found");
        }
        // TASK-166.7: the revert guard re-reads the conflict state now that
        // the board lock is held, before any inverse command can be written.
        if (options.guard !== undefined) {
          await options.guard(tx);
        }

        let approval: ApprovalRequest | null = null;
        let approvalReplay = false;
        if (approvalRequest) {
          const authorized = await this.approvals.authorizeCommandApply(
            tx,
            approvalRequest,
          );
          approval = authorized.row;
          approvalReplay = authorized.replay;
        }

        // Resolve every `commandId` up front: a retried batch returns the
        // stored results without re-applying (idempotency), and only the
        // *fresh* commands need their ids checked against the entity tables.
        const existingRows = await tx.command.findMany({
          where: { id: { in: prepared.map((entry) => entry.dto.commandId) } },
          select: {
            seq: true,
            id: true,
            boardId: true,
            actorId: true,
            actorType: true,
            apiTokenId: true,
            payload: true,
            touches: true,
            result: true,
            runId: true,
          },
        });
        const existingById = new Map(existingRows.map((row) => [row.id, row]));
        for (const entry of prepared) {
          const existing = existingById.get(entry.dto.commandId);
          if (!existing) continue;
          assertReplayIdentity(existing, {
            boardId,
            actorId,
            actorType,
            apiTokenId: attribution.apiTokenId,
          });
          // A reused key with a different body is a client bug (or a key
          // collision), not a retry: answering with the first command's
          // result would tell the caller its *new* action was applied.
          if (
            !(await this.fingerprintsMatch(
              tx,
              boardId,
              existing.payload,
              entry,
            ))
          ) {
            throw new ConflictException({
              message: "commandId already used with a different payload",
              field: "commandId",
              code: "idempotency_conflict",
            });
          }
        }

        const fresh = prepared.filter(
          (entry) => !existingById.has(entry.dto.commandId),
        );
        // Replay-safe precondition: only a command that will actually write
        // gets checked against the current entity state (TASK-176.8). An
        // exact retry returns `existingById` above and skips this hook.
        if (fresh.length > 0 && options.beforeApplyFresh !== undefined) {
          await options.beforeApplyFresh(tx);
        }
        // TASK-200.4: one aggregate load inside the transaction. It serves
        // both the run-limit check and the running state every fresh command
        // is applied to; an all-replay request loads nothing.
        let running: BoardAggregate | null = null;
        if (fresh.length > 0) {
          const aggregate = await this.loadCommandBoard(
            tx,
            boardId,
            board,
            fresh.map((entry) => entry.action),
            options.targeted === true,
          );
          if (aggregate === null) {
            throw new NotFoundException("Board not found");
          }
          running = aggregate;
          if (options.principal?.via === "pat" || options.enforcePlanLimits) {
            this.approvals.assertPlanLimits(
              plan,
              readBoardAgentPolicy(board.agentPolicy),
              aggregate,
            );
          }
        }
        let applyAttribution = attribution;
        let runId: string | null = null;
        let createdRun = false;

        if (fresh.length === 0) {
          // Every command is a stored replay. Return their original run when
          // the set is unambiguous; a clientRunId pins the expected run.
          const runIds = new Set(
            existingRows
              .map((row) => row.runId)
              .filter((id): id is string => id !== null),
          );
          if (runIds.size > 1) {
            throw new ConflictException({
              message: "Commands in this replay belong to different runs",
              code: "run_conflict",
            });
          }
          runId = [...runIds][0] ?? null;
          if (clientRunId !== null) {
            const existingRun = await tx.agentRun.findUnique({
              where: {
                boardId_clientRunId: { boardId, clientRunId },
              },
            });
            if (
              existingRun === null ||
              existingRun.id !== runId ||
              existingRun.agentSessionId !== attribution.agentSessionId ||
              !(await this.runMatchesCommands(tx, existingRun.id, prepared))
            ) {
              throw new ConflictException({
                message: "clientRunId does not match the stored command run",
                code: "run_conflict",
                clientRunId,
              });
            }
            runId = existingRun.id;
          } else if (runId !== null) {
            // A request that replays only *part* of a run must not get the run
            // id back as if the whole run had been applied.
            if (!(await this.runMatchesCommands(tx, runId, prepared))) {
              runId = null;
            }
          }
        } else if (requestedRun) {
          // A run is all-or-nothing: commands already applied by another run
          // cannot be folded into a new one (ADR §11.2).
          if (existingRows.length > 0) {
            throw new ConflictException({
              message:
                "This batch mixes stored commands with a new run; repeat the original request",
              code: "run_conflict",
            });
          }
          if (clientRunId !== null) {
            const existingRun = await tx.agentRun.findUnique({
              where: { boardId_clientRunId: { boardId, clientRunId } },
            });
            if (existingRun !== null) {
              throw new ConflictException({
                message: "clientRunId already used for another plan",
                code: "run_conflict",
                clientRunId,
              });
            }
          }
        }
        if (gate && fresh.length > 0 && !creation) {
          // The preliminary replay or approval hint changed while waiting.
          // Never execute fresh work without this transaction's own permit.
          if (executionKind && !admitExecution) {
            throw new ConflictException({
              code: "execution_changed",
              message: "Execution eligibility changed. Retry this request.",
              retryable: true,
            });
          }
          await gate.admitBatch(tx, {
            actorId,
            actorType,
            boardId,
            submittedCommands: prepared.length,
          });
        }
        if (fresh.length > 0 && requestedRun) {
          const run = await tx.agentRun.create({
            data: {
              boardId,
              apiTokenId: options.principal?.apiTokenId ?? null,
              agentSessionId: attribution.agentSessionId,
              actorId,
              kind: runKind,
              clientRunId,
              planHash:
                options.run?.planHash ??
                (approval !== null ? approvalPlanHash(approvalPlan) : null),
              approvalId: approval !== null ? approval.id : null,
              commandCount: prepared.length,
              revertsRunId: options.run?.revertsRunId ?? null,
            },
          });
          runId = run.id;
          createdRun = true;
          // Every command of the run carries the id, so the feed and the run
          // detail agree without a second lookup.
          applyAttribution = { ...attribution, runId };
          if (attribution.agentSessionId !== null) {
            await tx.agentSession.updateMany({
              where: { id: attribution.agentSessionId, boardId },
              data: { currentRunId: run.id },
            });
          }
        } else if (
          fresh.length > 0 &&
          approvalReplay &&
          approval?.runId !== undefined
        ) {
          runId = approval.runId;
        }

        // Entity ids are global primary keys while commands are board-scoped:
        // an id that already lives on another board would be silently
        // rewritten by the upserts below (TASK-30.2). One check covers the
        // whole batch — an id created by an earlier command is still free
        // here and passes; replays are skipped (their stored result must stay
        // reproducible).
        const referenced = new Set<string>();
        for (const entry of prepared) {
          if (existingById.has(entry.dto.commandId)) continue;
          for (const id of referencedEntityIds(entry.action)) {
            referenced.add(id);
          }
        }
        await this.assertIdsBelongToBoard(tx, boardId, [...referenced]);

        const responses: CommandResponse[] = [];
        const events: InternalCommandEvent[] = [];
        const touchedCards = new Set<string>();
        const touchedColumns = new Set<string>();
        const historyKey = requestKey();
        const original = running;
        const capture = currentJournalCapture();
        const historyLinks = new JournalLinks();
        const removed = historyKey
          ? await replayRemovals(tx, boardId, existingRows)
          : undefined;
        const commandPolicy =
          this.policy && fresh.length > 0
            ? await CommandPolicy.start(
                tx,
                this.policy,
                {
                  boardId,
                  actorId,
                  actorType,
                  actorRole,
                  adminId: options.adminId ?? null,
                  initialBatch: creation !== undefined,
                  submittedCommands: prepared.length,
                  executionKind,
                  apiTokenId: attribution.apiTokenId,
                  agentSessionId: attribution.agentSessionId,
                },
                fresh,
              )
            : null;
        let changed = false;
        for (const entry of prepared) {
          const existing = existingById.get(entry.dto.commandId);
          if (existing) {
            replayCommand(entry.action.type, existing.id);
            if (historyKey) {
              const replay = new JournalLinks();
              storedCommandLinks(
                replay,
                boardId,
                existing,
                removed?.get(existing.id),
              );
              // A later rejection can roll back fresh writes, never an
              // earlier command already confirmed by its stored result.
              for (const [key, ref] of replay.refs) {
                historyLinks.refs.set(key, ref);
                capture?.entities.set(key, ref);
              }
            }
            // A replay of an existing `commandId` publishes nothing — that
            // `seq` already went out on the stream.
            responses.push({
              ...(existing.result as unknown as CommandResponse),
              ...(existing.runId !== null ? { runId: existing.runId } : {}),
            });
            continue;
          }
          const step = beginCommand(
            original,
            entry.action,
            entry.dto.commandId,
            entry.dto.ifMatchVersions,
            running,
            entry.dto.ifMatch,
          );
          if (running === null) {
            throw new NotFoundException("Board not found");
          }
          // H2: parentage is positional, not batch-wide. An earlier command
          // may create the checklist/item a later duplicate derives ids from,
          // or create a victim row at the id a later command names. Check
          // against `running` at this command's own position.
          await this.assertEntityParentage(tx, [entry], running);
          // TASK-166: check the preset and destructive gate at the point the
          // command would run. `running` already includes earlier commands of
          // this batch, so a create + move is judged on the moved card. Any
          // refusal throws inside the board transaction and rolls the whole
          // batch back — there is no partial apply.
          assertAgentRule(
            options.principal,
            board.agentPolicy,
            classifyCommandAction(entry.action, running),
            { approvalApplied: approval !== null },
          );
          // TASK-166.7: capture the exact before-state and the compensating
          // action at the only moment both are known. Only commands that
          // belong to a run carry a pre-image.
          const seed =
            runId === null
              ? null
              : await capturePreimage(tx, {
                  before: running,
                  action: entry.action,
                });
          const inverse =
            runId === null ? null : inverseOf(running, entry.action);
          const outcome = await this.applyPrepared(tx, {
            commandPolicy,
            boardId,
            actorId,
            actorType,
            actorRole,
            attribution: applyAttribution,
            entry,
            board: running,
            exemptRestoreLimits: options.exemptRestoreLimits === true,
            exemptClaimGuard: options.exemptClaimGuard === true,
            trustedRevert:
              options.run?.kind === "revert" && options.guard !== undefined,
            ...(options.intentFingerprint !== undefined
              ? { intentFingerprint: options.intentFingerprint }
              : {}),
          });
          if (runId !== null && seed !== null) {
            const preimage = await finalizePreimage(tx, {
              seed,
              touches: outcome.touches,
              inverse,
            });
            await writePreimage(tx, {
              commandId: entry.dto.commandId,
              boardId,
              runId,
              data: preimage,
              createdAt: outcome.createdAt,
            });
          }
          if (historyKey) {
            commandLinks(
              historyLinks,
              running,
              outcome.board,
              outcome.touches,
              entry.action,
              entry.dto.commandId,
              outcome.response.runId,
            );
            finishCommand(
              step,
              entry.action,
              running,
              outcome.board,
              outcome.touches,
              outcome.response.versions,
            );
            rememberRemoval(
              step,
              entry.action,
              running,
              outcome.touches,
              outcome.response.seq,
            );
            changed ||= outcome.touches.length > 0;
          }
          responses.push(outcome.response);
          running = outcome.board;
          for (const touched of outcome.touches) {
            if (touched.startsWith("card:")) {
              touchedCards.add(touched.slice("card:".length));
            } else if (touched.startsWith("column:")) {
              touchedColumns.add(touched.slice("column:".length));
            }
          }
          // Collected here, published by the caller only after the commit: a
          // subscriber must never replay a command the database could still
          // roll back. `touches` rides along (TASK-30.1) — it is what the
          // command actually wrote, so subscribers mark their undo history
          // foreign without diffing the whole board. `prevSeq` is the board's
          // seq right before this command (B-4), an internal stream hint.
          events.push({
            type: "command",
            seq: outcome.response.seq,
            action: outcome.effective,
            actorId,
            actorType,
            commandId: entry.dto.commandId,
            touches: outcome.touches,
            ...(outcome.response.issueKeys !== undefined
              ? { issueKeys: outcome.response.issueKeys }
              : {}),
            ...(outcome.response.epicIssueNumbers !== undefined
              ? { epicIssueNumbers: outcome.response.epicIssueNumbers }
              : {}),
            prevSeq: outcome.prevSeq,
            ...attributionFields(applyAttribution),
          });
        }

        await commandPolicy?.check(tx, fresh.length);
        if (historyKey) {
          await persistCommand(
            tx,
            historyKey,
            historyLinks,
            boardId,
            changed ? "changed" : fresh.length === 0 ? "replayed" : "accepted",
          );
        }
        if (runId !== null && fresh.length > 0) {
          const seqs = responses.map((response) => response.seq);
          await tx.agentRun.update({
            where: { id: runId },
            data: {
              firstSeq: BigInt(Math.min(...seqs)),
              lastSeq: BigInt(Math.max(...seqs)),
            },
          });
          if (options.afterRun !== undefined) {
            await options.afterRun(tx, runId, responses);
          }
        }
        // TASK-200.10: the revision this transaction committed, read in the
        // same snapshot as the writes. The caller stores `running` under it
        // only after `BoardWriteService.run` resolves; nothing here may leak
        // an uncommitted snapshot into the cache.
        let finalBoard: BoardAggregate | null = null;
        let finalRevision: bigint | null = null;
        if (
          running !== null &&
          this.boardAggregates.enabled &&
          // A targeted snapshot (TASK-200.7) holds only the shell and the
          // named card(s); caching it under the board revision would serve a
          // partial board to the next full read.
          options.targeted !== true
        ) {
          // Reducer state + fully normalized touched cards = the fresh-read
          // shape; the rebuild also drops client-only `activity`/`links`.
          await this.rebuildTouchedCards(tx, boardId, running, touchedCards);
          await this.rebuildTouchedColumns(
            tx,
            boardId,
            running,
            touchedColumns,
          );
          const finalRow = await tx.board.findUnique({
            where: { id: boardId },
            select: { aggregateRevision: true },
          });
          if (finalRow !== null) {
            finalBoard = running;
            finalRevision = finalRow.aggregateRevision;
          }
        }
        if (approval !== null && !approvalReplay && runId !== null) {
          const consumed = await this.approvals.consumeCommandApproval(
            tx,
            approval,
            runId,
            actorId,
            options.principal,
          );
          return {
            responses,
            events,
            consumedApproval: consumed,
            runId,
            createdRun,
            freshCommandIds: fresh.map((entry) => entry.dto.commandId),
            finalBoard,
            finalRevision,
          };
        }
        return {
          responses,
          events,
          consumedApproval: null,
          runId,
          createdRun,
          freshCommandIds: fresh.map((entry) => entry.dto.commandId),
          finalBoard,
          finalRevision,
        };
      },
    );

    return {
      result: {
        results: applied.responses,
        runId: applied.runId,
        createdRun: applied.createdRun,
        freshCommandIds: applied.freshCommandIds,
      },
      publish: () =>
        this.publishBatch(boardId, actorId, attribution, runKind, applied),
    };
  }

  private async publishBatch(
    boardId: string,
    actorId: string,
    attribution: RequestAttribution,
    runKind: AgentRunKind,
    applied: BatchWrite,
  ): Promise<void> {
    // TASK-200.10: the transaction committed, so the final in-memory
    // aggregate is now the truth at `finalRevision`. Publish nothing before
    // this point: a failed batch throws above and never reaches the store.
    if (applied.finalBoard !== null && applied.finalRevision !== null) {
      this.boardAggregates.remember(
        boardId,
        applied.finalRevision,
        applied.finalBoard,
      );
    }

    if (applied.consumedApproval !== null) {
      await this.approvals.publishState(applied.consumedApproval);
    }
    // Publish after the batch committed, in order. A failed batch throws
    // before this, so nothing half-applied is ever announced.
    for (const event of applied.events) {
      this.realtime.publish(boardId, event);
      if (
        event.action.type === "UPDATE_CARD" &&
        event.action.description !== undefined
      ) {
        this.realtime.publish(boardId, {
          type: "activity",
          id: event.commandId ?? String(event.seq),
          boardId,
          actorId,
          at: Date.now(),
          kind: "attachment_updated",
        });
      }
    }
    // L38: announce a freshly created run on the board stream. Admin/internal
    // commands never create a run, and a replay returns an existing id, so
    // neither can fabricate a `run.created` frame. A revert run is announced
    // by `run.reverted` after the original is marked, not here — otherwise an
    // open list refreshes twice for one rollback. This is board-scoped on
    // purpose; routing a run to every open `/agents` overview is TASK-180.6.
    if (applied.createdRun && applied.runId !== null && runKind !== "revert") {
      this.realtime.publish(boardId, {
        type: "run",
        op: "created",
        runId: applied.runId,
        at: Date.now(),
      });
    }
    // A successful PAT write refreshes the session heartbeat at most once a
    // minute (ADR §6.5), but only after the transaction committed.
    await touchAgentSessionAfterWrite(
      this.prisma,
      this.realtime,
      attribution.agentSessionId,
      this.policy,
    );
    // TASK-177.20: notifications run after the board transaction committed
    // and only for commands this call wrote. Replays and no-ops contribute no
    // event/touch, so neither can resurrect a row or send a letter.
    const assignments = changedCardAssignments(applied.events);
    if (assignments.length > 0) {
      await this.attention?.notifyCardsAssigned({
        boardId,
        actorId,
        assignments,
      });
    }
  }

  /**
   * M22: run the apply-time preconditions a rollback would face, without
   * writing. A revert preview that says `canRevert: true` must not then fail
   * on a WIP limit, a removed assignee or an oversized inverse payload. The
   * actions are replayed through the reducer in apply order so a run whose
   * inverses free space for one another is not refused prematurely.
   *
   * This inspects the server-built inverses only; it does not add any new
   * trust in a client-supplied `inverse` flag (TASK-180.2).
   */
  async inspectInversePreconditions(
    boardId: string,
    actions: readonly BoardAction[],
    client: Prisma.TransactionClient | PrismaService = this.prisma,
    options: { exemptRestoreLimits?: boolean } = {},
  ): Promise<InversePreconditionFailure[]> {
    let board = await this.boardAggregates.load(client, boardId);
    if (board === null) return [];
    const currentVersion = await this.latestSeq(boardId, client);
    const failures: InversePreconditionFailure[] = [];
    // Both preview and locked revalidation check current write access.
    // Card.claimedBy carries an id, not a foreign key to a live account.
    const now = actions.some(
      (action) => action.type === "CLAIM_CARD" && action.claimedBy !== null,
    )
      ? await databaseNow(client)
      : null;
    const holders = actions
      .map((action) => restoredHolder(action, now))
      .filter((holder) => holder !== null);
    const eligible = new Set<string>();
    if (now !== null && holders.length > 0) {
      const members = await client.boardMember.findMany({
        where: {
          boardId,
          userId: { in: holders },
          role: { in: [Role.ADMIN, Role.MEMBER] },
          user: { disabledAt: null },
          ...activeMembershipWhere(now),
        },
        select: { userId: true },
      });
      for (const member of members) eligible.add(member.userId);
    }
    for (const action of actions) {
      const holder = restoredHolder(action, now);
      if (holder !== null && !eligible.has(holder)) {
        failures.push({
          touch: inverseTouch(action),
          reason: "not_revertable",
          currentVersion,
        });
        continue;
      }
      const missing = await findMissingRestoreTarget(client, boardId, action);
      if (missing !== undefined) {
        failures.push({
          touch: `${missing.kind}:${missing.id}`,
          reason: "missing",
          currentVersion: 0,
        });
        continue;
      }
      if (
        Buffer.byteLength(JSON.stringify(action), "utf8") > MAX_COMMAND_BYTES
      ) {
        failures.push({
          touch: inverseTouch(action),
          reason: "payload_too_large",
          currentVersion,
        });
        continue;
      }
      try {
        this.assertNoWipConflict(
          board,
          action,
          currentVersion,
          options.exemptRestoreLimits === true,
        );
      } catch (error) {
        if (error instanceof ConflictException) {
          const response = error.getResponse();
          if (
            typeof response === "object" &&
            response !== null &&
            (response as { conflict?: unknown }).conflict === "wip"
          ) {
            failures.push({
              touch: inverseTouch(action),
              reason: "wip",
              currentVersion,
            });
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      if (action.type === "SET_CARD_ASSIGN" && action.assigneeId !== null) {
        const member = await client.boardMember.findFirst({
          where: {
            boardId,
            userId: action.assigneeId,
            ...activeMembershipWhere(),
          },
          select: { id: true },
        });
        if (member === null) {
          failures.push({
            touch: `card:${action.cardId}`,
            reason: "assignee_not_member",
            currentVersion,
          });
        }
      }
      try {
        await this.assertEpicReferences(client, board, action);
      } catch (error) {
        if (!(
          error instanceof BadRequestException ||
          error instanceof ConflictException
        ))
          throw error;
        failures.push({
          touch: inverseTouch(action),
          reason: "epic_conflict",
          currentVersion,
        });
      }
      const next = boardReducer(
        [board],
        Object.assign({}, action, { boardId }) as BoardAction,
        { withActivity: false },
      );
      board = next[0] ?? board;
    }
    return failures;
  }

  /**
   * TASK-166.8 dry-run guard: run every database-backed precondition a live
   * command would face, without writing anything. The plan transport calls it
   * while replaying the reducer in memory; it throws the same exceptions the
   * apply transaction would, so the preview can report them as conflicts.
   * `versionOffset` accounts for the commands earlier in the plan: applying
   * the plan writes one `Command` row per member, so the board `seq` at
   * command `i` is `current + i`.
   *
   * A preview is advisory: entity versions are read from the committed state,
   * so a plan that pins a version and then edits the same entity within the
   * plan can look stricter than the real apply. The apply transaction remains
   * the authority.
   */
  async assertWouldApply(params: {
    boardId: string;
    actorId: string;
    actorRole: Role;
    attribution: RequestAttribution;
    entry: PreparedCommand;
    board: Board;
    versionOffset?: number;
    hasPlannedRow?: Parameters<typeof findMissingRestoreTarget>[3];
  }): Promise<void> {
    const { boardId, entry, board, attribution } = params;
    this.assertBoardWritable(board, entry.action.type);
    const db = this.prisma as unknown as Prisma.TransactionClient;
    const missing = await findMissingRestoreTarget(
      db,
      boardId,
      entry.action,
      params.hasPlannedRow,
    );
    if (missing !== undefined) throw restoreTargetMissing(missing.kind);
    await this.assertAssigneeIsBoardMember(db, boardId, entry.action);
    await this.assertEpicReferences(db, board, entry.action);
    await this.assertClaimIsFree(
      db,
      boardId,
      entry.action,
      attribution,
      params.actorId,
      params.actorRole,
    );
    await this.assertBoardManagement(
      db,
      boardId,
      params.actorId,
      entry.action.type,
    );
    const currentVersion =
      (await this.currentSeq(db, boardId)) + (params.versionOffset ?? 0);
    await this.assertVersionPreconditions(
      db,
      boardId,
      entry.dto.ifMatchVersions,
      currentVersion,
    );
    if (
      entry.dto.ifMatch !== undefined &&
      entry.dto.ifMatch !== currentVersion
    ) {
      throw new ConflictException({
        conflict: "version",
        currentVersion,
      } satisfies ConflictError);
    }
    await this.assertWorkflowTransition(
      db,
      boardId,
      board,
      entry.action,
      params.actorRole,
      currentVersion,
      params.actorId,
    );
    this.assertWorkflowReferences(board, entry.action);
    this.assertNoWipConflict(board, entry.action, currentVersion);
    reduceCommand(boardId, board, entry.action);
  }

  /**
   * TASK-166.8: one ownership check for every id a plan references. The live
   * transport performs it once per batch inside the transaction; the preview
   * runs the same check so a plan that would rewrite another board's row is
   * reported as a conflict instead of being discovered on apply.
   */
  async assertPlanIds(
    boardId: string,
    prepared: PreparedCommand[],
    board?: Board,
    ledger?: EntityParentageLedger,
  ): Promise<void> {
    const ids = new Set<string>();
    for (const entry of prepared) {
      for (const id of referencedEntityIds(entry.action)) ids.add(id);
    }
    const client = this.prisma as unknown as Prisma.TransactionClient;
    await this.assertIdsBelongToBoard(client, boardId, [...ids]);
    // H2 preview parity: a plan that re-parents a same-board checklist/item
    // must be refused in the preview, not only inside the apply transaction.
    const current =
      board ?? (await this.boardAggregates.load(this.prisma, boardId));
    if (current !== null) {
      await this.assertEntityParentage(client, prepared, current, ledger);
    }
  }

  /**
   * Does `runId` contain exactly the commands of this request (each command
   * id present once, no extra rows)? Used to prove a `clientRunId` replay.
   */
  private async runMatchesCommands(
    tx: Prisma.TransactionClient,
    runId: string,
    prepared: PreparedCommand[],
  ): Promise<boolean> {
    const rows = await tx.command.findMany({
      where: { runId },
      select: { id: true },
    });
    if (rows.length !== prepared.length) return false;
    const stored = new Set(rows.map((row) => row.id));
    return prepared.every((entry) => stored.has(entry.dto.commandId));
  }

  /**
   * Apply one already-prepared command inside the board-write transaction
   * (TASK-160). `board` is the running aggregate — the loaded board plus the
   * effect of every earlier command in the batch; the returned `board` is the
   * state the next command in the batch sees.
   */
  private async applyPrepared(
    tx: Prisma.TransactionClient,
    params: {
      commandPolicy: CommandPolicy | null;
      boardId: string;
      actorId: string;
      actorType: ActorType;
      actorRole: Role;
      attribution: RequestAttribution;
      entry: PreparedCommand;
      board: Board;
      exemptRestoreLimits?: boolean;
      exemptClaimGuard?: boolean;
      trustedRevert?: boolean;
      /** TASK-200.7 stable intent hash stored beside the display details. */
      intentFingerprint?: string;
    },
  ): Promise<{
    response: CommandResponse;
    touches: string[];
    prevSeq: number;
    effective: BoardAction;
    board: Board;
    createdAt: Date;
  }> {
    const {
      boardId,
      actorId,
      actorType,
      actorRole,
      attribution,
      entry,
      board,
    } = params;
    const { dto, action } = entry;

    this.assertBoardWritable(board, action.type);

    const missing = await findMissingRestoreTarget(tx, boardId, action);
    if (missing !== undefined) throw restoreTargetMissing(missing.kind);
    await this.assertAssigneeIsBoardMember(tx, boardId, action);
    await this.assertEpicReferences(tx, board, action);
    await this.assertClaimIsFree(
      tx,
      boardId,
      action,
      attribution,
      actorId,
      actorRole,
      params.exemptClaimGuard === true,
    );

    await this.assertBoardManagement(tx, boardId, actorId, action.type);

    const currentVersion = await this.currentSeq(tx, boardId);
    await this.assertVersionPreconditions(
      tx,
      boardId,
      dto.ifMatchVersions,
      currentVersion,
      action,
    );
    noteCommandSequence(dto.ifMatch, currentVersion);
    if (dto.ifMatch !== undefined && dto.ifMatch !== currentVersion) {
      throw new ConflictException({
        conflict: "version",
        currentVersion,
      } satisfies ConflictError);
    }
    // Workflow first: a forbidden transition must report its own reason, not
    // hide behind a WIP refusal in the same destination. Recovery commands
    // (unarchive / restore) change a card's column too, so they run the same
    // role and condition checks against the column the card came from.
    await this.assertWorkflowTransition(
      tx,
      boardId,
      board,
      action,
      actorRole,
      currentVersion,
      actorId,
      params.trustedRevert,
    );
    this.assertWorkflowReferences(board, action);
    this.assertNoWipConflict(
      board,
      action,
      currentVersion,
      params.exemptRestoreLimits === true,
    );

    const at = (action as BoardScopedAction).at;
    // Even a fully hydrated inverse can predate someone else's last edit.
    // Restore the retained row under the board lock. Keep the submitted
    // payload unchanged for idempotency, including summary-only clients.
    let effective = action;
    if (action.type === "RESTORE_EPIC") {
      const retained = await tx.epic.findFirst({
        where: { id: action.epic.id, boardId, deletedAt: { not: null } },
      });
      if (retained) effective = { ...action, epic: toEpic(retained) };
    }
    const { after, changed } = reduceCommand(boardId, board, effective);
    // Freeze the display diff while both aggregates are in hand (TASK-37)
    // — the history feed reads it back; the payload stays a pure action.
    const details = changed ? commandDetails(effective, board, after) : null;
    // TASK-200.7 stores the targeted-intent fingerprint in the display
    // snapshot; TASK-200.11 keeps that snapshot in the partitioned side table
    // and shares one clock with the command partition key.
    const archive = changed ? archiveSnapshot(board, after, action) : undefined;
    const storedDetails =
      details !== null ||
      params.intentFingerprint !== undefined ||
      archive !== undefined
        ? {
            ...(details ?? {}),
            ...(archive ? { archive } : {}),
            ...(params.intentFingerprint !== undefined
              ? { intentFingerprint: params.intentFingerprint }
              : {}),
          }
        : null;
    const createdAt = new Date();

    const created = await tx.command
      .create({
        data: {
          id: dto.commandId,
          boardId,
          actorId,
          actorType,
          apiTokenId: attribution.apiTokenId,
          agentSessionId: attribution.agentSessionId,
          runId: attribution.runId,
          agentName: attribution.agentName,
          type: action.type,
          payload: jsonSafe(action),
          result: {},
          touches: [],
          createdAt,
        },
      })
      .catch((error: unknown) => {
        if (isCommandIdConflict(error)) {
          throw new ConflictException({
            message: "commandId already used on another board",
            field: "commandId",
            code: "id_conflict",
            conflict: "id",
          });
        }
        throw error;
      });
    if (storedDetails !== null) {
      await tx.commandDetail.create({
        data: {
          commandId: created.id,
          boardId,
          createdAt,
          data: jsonSafe(storedDetails) as Prisma.InputJsonValue,
        },
      });
    }
    const seq = Number(created.seq);

    // TASK-200.9: snapshot the label's assignments inside this transaction
    // and before the writer removes them. The board advisory lock is already
    // held, so a concurrent SET_CARD_LABEL either happened before this read
    // or waits for the commit; the response's inverse can restore exactly
    // the rows this delete removed.
    const labelPreimage =
      changed && action.type === "DELETE_LABEL"
        ? {
            labelAssignments: await readLabelAssignments(
              tx,
              boardId,
              action.labelId,
            ),
          }
        : null;

    let touches: string[] = [];
    const issuedCardKeys: Record<string, string> = {};
    const issuedEpicNumbers: Record<string, number> = Object.create(null);
    if (changed) {
      touches = await applyCommandWrites(tx, {
        boardId,
        action,
        before: board,
        after,
        at,
        actorId,
        apiTokenId: attribution.apiTokenId,
        agentSessionId: attribution.agentSessionId,
        issuedCardKeys,
        issuedEpicNumbers,
      });
    }
    await params.commandPolicy?.record(
      tx,
      entry,
      { changed, before: board, after },
      params.intentFingerprint,
    );
    const versions = changed ? await collectVersions(tx, boardId, touches) : {};
    let persisted = after;
    for (const [id, issueKey] of Object.entries(issuedCardKeys)) {
      const card = cardOf(persisted, id);
      if (card === undefined || card.issueKey === issueKey) continue;
      if (persisted === after)
        persisted = { ...after, cards: { ...after.cards } };
      persisted.cards[id] = { ...card, issueKey };
    }
    const response: CommandResponse = {
      seq,
      versions,
      ...(Object.keys(issuedCardKeys).length > 0
        ? { issueKeys: issuedCardKeys }
        : {}),
      ...(Object.keys(issuedEpicNumbers).length > 0
        ? { epicIssueNumbers: issuedEpicNumbers }
        : {}),
      ...(attribution.runId !== null ? { runId: attribution.runId } : {}),
      ...(labelPreimage !== null ? { preimage: labelPreimage } : {}),
    };

    const updated = await tx.command.updateMany({
      where: { id: created.id, createdAt },
      data: {
        payload: jsonSafe(action),
        result: jsonSafe(response),
        touches,
      },
    });
    if (updated.count !== 1) {
      throw new Error("Command row disappeared during apply");
    }
    const nextBoard = withEpicIssueNumbers(persisted, issuedEpicNumbers);
    return {
      response,
      touches,
      prevSeq: currentVersion,
      effective,
      board: nextBoard,
      createdAt,
    };
  }

  /**
   * Commands with `seq > since`, oldest first — the SSE delta catch-up.
   *
   * Capped (TASK-84): a `since=0` catch-up must never pull a board's whole
   * history into memory / a single SSE frame. Combined with the `Command`
   * retention sweep the window is bounded; a client whose baseline is older
   * than what remains re-reads the board envelope anyway (its seq drives the
   * next connection).
   */
  async listSince(
    boardId: string,
    since: number,
  ): Promise<CommandDeltaEntry[]> {
    return (await this.deltaSince(boardId, since)).entries;
  }

  /**
   * The delta plus whether it is complete (B-3). `seq` is global, so a gap
   * in the numbers is normal and proves nothing; what *does* prove a lost
   * gap is:
   * - the page hit `COMMAND_DELTA_MAX` (more commands remain), or
   * - the caller's baseline `since` (always a seq of this board's own log —
   *   it comes from `X-Board-Seq`, a command response or a stream frame) is
   *   no longer in the log: the retention sweep trimmed it, and possibly
   *   commands after it.
   * Either way `resync: true` — the caller must re-read the board snapshot.
   *
   * TASK-200.13: an SSE catch-up also passes `maxBytes` (the same hard guard
   * as the subscriber queue). A delta over that budget is unrepresentable
   * for this stream — replaying it would drop the connection and make the
   * client retry the same oversized page — so it becomes `resync` instead.
   */
  async deltaSince(
    boardId: string,
    since: number,
    max: number = COMMAND_DELTA_MAX,
    filters: {
      runId?: string;
      apiTokenId?: string;
      agentSessionId?: string;
    } = {},
    client: Prisma.TransactionClient = this.prisma,
    maxBytes: number = Number.POSITIVE_INFINITY,
  ): Promise<CommandDelta> {
    if (since > 0) {
      const baseline = await client.command.findFirst({
        where: { boardId, seq: BigInt(since) },
        select: { seq: true },
      });
      if (baseline === null) {
        return { entries: [], resync: true };
      }
    }
    const where: Prisma.CommandWhereInput = {
      boardId,
      ...(since > 0 ? { seq: { gt: BigInt(since) } } : {}),
      ...(filters.runId !== undefined ? { runId: filters.runId } : {}),
      ...(filters.apiTokenId !== undefined
        ? { apiTokenId: filters.apiTokenId }
        : {}),
      ...(filters.agentSessionId !== undefined
        ? { agentSessionId: filters.agentSessionId }
        : {}),
    };

    if (!Number.isFinite(maxBytes)) {
      const rows = await client.command.findMany({
        where,
        orderBy: { seq: "asc" },
        // One extra row tells "exactly max" apart from "more than max".
        take: max + 1,
        select: DELTA_SELECT,
      });
      const truncated = rows.length > max;
      const page = truncated ? rows.slice(0, max) : rows;
      const details = await commandDetailMap(
        client,
        boardId,
        page.map((row) => row.id),
      );
      return {
        entries: page.map((row) =>
          this.deltaEntry(
            boardId,
            row,
            commandDetail(details.get(row.id) ?? null),
          ),
        ),
        resync: truncated,
      };
    }

    const releaseAttempt = this.catchUpBudget.tryBegin();
    if (releaseAttempt === null) return { entries: [], resync: true };
    let releaseBytes: (() => void) | null = null;
    let handedOff = false;
    const extraReleases: Array<() => void> = [];
    try {
      // Cheap preflight: no row/JSON materialisation in Node. `payload` and
      // `details` are detoasted only inside PostgreSQL for this aggregate.
      const conditions: Prisma.Sql[] = [Prisma.sql`"boardId" = ${boardId}`];
      if (since > 0) conditions.push(Prisma.sql`"seq" > ${BigInt(since)}`);
      if (filters.runId !== undefined) {
        conditions.push(Prisma.sql`"runId" = ${filters.runId}`);
      }
      if (filters.apiTokenId !== undefined) {
        conditions.push(Prisma.sql`"apiTokenId" = ${filters.apiTokenId}`);
      }
      if (filters.agentSessionId !== undefined) {
        conditions.push(
          Prisma.sql`"agentSessionId" = ${filters.agentSessionId}`,
        );
      }
      const whereSql = Prisma.join(conditions, " AND ");
      // Count only a bounded window. `since=0` on a large board must not scan
      // the full history just to discover it is too large to replay.
      const [countRow] = await client.$queryRaw<Array<{ count: bigint }>>(
        Prisma.sql`SELECT COUNT(*)::bigint AS "count" FROM (
          SELECT 1 FROM "Command" WHERE ${whereSql} LIMIT ${max + 1}
        ) AS "bounded"`,
      );
      const count = countRow?.count ?? 0n;
      if (count > BigInt(max)) return { entries: [], resync: true };
      const countNumber = Number(count);
      // Logical bytes, not compressed `pg_column_size`: repeated 64 KiB text
      // must not look tiny. Detoasting is bounded to the sample window only,
      // and a 1.25 variance factor covers later rows that are larger. The
      // display detail lives in `CommandDetail` (TASK-200.11); the correlated
      // subquery reads at most one row so a moved/duplicated id cannot inflate
      // the sample.
      const [sample] = await client.$queryRaw<
        Array<{ sampled: bigint; bytes: bigint }>
      >(
        Prisma.sql`SELECT COUNT(*)::bigint AS "sampled",
            COALESCE(SUM(
              octet_length("payload"::text) +
              COALESCE(octet_length("detail"::text), 0) +
              COALESCE(octet_length(array_to_string("touches", ',')), 0)
            ), 0)::bigint AS "bytes"
          FROM (
            SELECT c."payload", c."touches",
              (
                SELECT d."data" FROM "CommandDetail" d
                WHERE d."commandId" = c."id"
                  AND d."createdAt" = c."createdAt"
                LIMIT 1
              ) AS "detail"
            FROM "Command" c WHERE ${whereSql}
            ORDER BY c."seq" ASC LIMIT ${CATCH_UP_SAMPLE_ROWS}
          ) AS "sample"`,
      );
      const sampled = Number(sample?.sampled ?? 0n);
      const sampleBytes = Number(sample?.bytes ?? 0n);
      const estimatedBytes =
        (sampled > 0
          ? Math.ceil((sampleBytes / sampled) * countNumber * 1.25)
          : 0) +
        countNumber * 256;
      if (estimatedBytes > maxBytes) return { entries: [], resync: true };
      releaseBytes = this.catchUpBudget.tryReserve(estimatedBytes);
      if (releaseBytes === null) return { entries: [], resync: true };
      let reservedBytes = estimatedBytes;

      // Fetch in small pages: never hold more than one page of row objects
      // while replaying, and abort to resync if the actual JSON exceeds the
      // reservation or the local byte guard.
      const entries: CommandDeltaEntry[] = [];
      let usedBytes = 0;
      let fetched = 0;
      let lastSeq = since;
      while (fetched < countNumber) {
        const take = Math.min(CATCH_UP_PAGE_ROWS, countNumber - fetched);
        const rows = await client.command.findMany({
          where: { ...where, seq: { gt: BigInt(lastSeq) } },
          orderBy: { seq: "asc" },
          take,
          select: DELTA_SELECT,
        });
        // The log changed under the estimate (e.g. retention ran): losing a
        // row silently is worse than a resync.
        if (rows.length === 0) return { entries: [], resync: true };
        const details = await commandDetailMap(
          client,
          boardId,
          rows.map((row) => row.id),
        );
        for (const row of rows) {
          const entry = this.deltaEntry(
            boardId,
            row,
            commandDetail(details.get(row.id) ?? null),
          );
          usedBytes += Buffer.byteLength(JSON.stringify(entry), "utf8") + 64;
          if (usedBytes > maxBytes) return { entries: [], resync: true };
          if (usedBytes > reservedBytes) {
            // The SQL estimate was low for this entry. Grow the process-wide
            // reservation before keeping the bytes; otherwise another
            // catch-up could already be using that headroom.
            const releaseExtra = this.catchUpBudget.tryReserve(
              usedBytes - reservedBytes,
            );
            if (releaseExtra === null) {
              return { entries: [], resync: true };
            }
            extraReleases.push(releaseExtra);
            reservedBytes = usedBytes;
          }
          entries.push(entry);
          lastSeq = Number(row.seq);
        }
        fetched += rows.length;
      }
      handedOff = true;
      return {
        entries,
        resync: false,
        release: () => {
          for (const release of extraReleases) release();
          releaseBytes?.();
          releaseAttempt();
        },
      };
    } finally {
      if (!handedOff) {
        for (const release of extraReleases) release();
        releaseBytes?.();
        releaseAttempt();
      }
    }
  }

  private deltaEntry(
    boardId: string,
    row: DeltaRow,
    detail: string | undefined,
  ): CommandDeltaEntry {
    const issueKeys = storedIssueKeys(row.result);
    const epicIssueNumbers = storedEpicIssueNumbers(row.result);
    return {
      seq: Number(row.seq),
      // Rows written before ingress stamping may lack `boardId`; replay them
      // scoped to the queried board so the UI's realtime bridge keeps them.
      action: {
        ...(row.payload as Record<string, unknown>),
        boardId,
      } as BoardAction,
      actorId: row.actorId,
      actorType: row.actorType as ActorType,
      commandId: row.id,
      touches: row.touches,
      ...(issueKeys !== undefined ? { issueKeys } : {}),
      ...(epicIssueNumbers !== undefined ? { epicIssueNumbers } : {}),
      ...(detail === undefined ? {} : { detail }),
      ...attributionFields({
        apiTokenId: row.apiTokenId,
        agentSessionId: row.agentSessionId,
        runId: row.runId,
        agentName: row.agentName,
      }),
    };
  }

  /** Highest committed `seq` of the board (0 without commands). */
  async latestSeq(
    boardId: string,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<number> {
    const aggregate = await client.command.aggregate({
      where: { boardId },
      _max: { seq: true },
    });
    return aggregate._max.seq === null ? 0 : Number(aggregate._max.seq);
  }

  /** Highest committed `seq` for the board, or 0 when it has no commands. */
  private async currentSeq(
    tx: Prisma.TransactionClient,
    boardId: string,
  ): Promise<number> {
    const aggregate = await tx.command.aggregate({
      where: { boardId },
      _max: { seq: true },
    });
    return aggregate._max.seq === null ? 0 : Number(aggregate._max.seq);
  }

  /**
   * Every client-supplied entity id must either be free or belong to this
   * board (TASK-30.2). The writers upsert by global id, so a colliding id
   * from another board would rewrite that board's row — rename a foreign
   * column, steal a card into this board's column, re-parent a checklist.
   * Soft-deleted rows keep their board and pass (that is exactly the redo
   * path); ids that exist nowhere are creates and pass too.
   */
  private async assertIdsBelongToBoard(
    tx: Prisma.TransactionClient,
    boardId: string,
    ids: string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    const foreignFilter = { id: { in: ids }, boardId: { not: boardId } };
    const cardFilter = {
      id: { in: ids },
      column: { boardId: { not: boardId } },
    };

    const offenders = [
      {
        table: "column",
        row: await tx.column.findFirst({
          where: foreignFilter,
          select: { id: true },
        }),
      },
      {
        table: "card",
        row: await tx.card.findFirst({
          where: cardFilter,
          select: { id: true },
        }),
      },
      {
        table: "label",
        row: await tx.label.findFirst({
          where: foreignFilter,
          select: { id: true },
        }),
      },
      {
        table: "checklist",
        row: await tx.checklist.findFirst({
          where: {
            id: { in: ids },
            card: { column: { boardId: { not: boardId } } },
          },
          select: { id: true },
        }),
      },
      {
        table: "checklistItem",
        row: await tx.checklistItem.findFirst({
          where: {
            id: { in: ids },
            checklist: { card: { column: { boardId: { not: boardId } } } },
          },
          select: { id: true },
        }),
      },
      {
        table: "cardLink",
        row: await tx.cardLink.findFirst({
          where: foreignFilter,
          select: { id: true },
        }),
      },
      {
        table: "activity",
        row: await tx.activity.findFirst({
          where: foreignFilter,
          select: { id: true },
        }),
      },
    ];
    const offender = offenders.find((entry) => entry.row !== null);
    if (offender?.row) {
      // TASK-112: answer with the `ConflictError` shape the client knows
      // (`conflict` + `currentVersion`), while keeping the `field`/`message`
      // envelope the command endpoint uses for its other 4xx bodies.
      throw new ConflictException({
        conflict: "id",
        currentVersion: await this.currentSeq(tx, boardId),
        message: `Entity id already used on another board: ${offender.table}:${offender.row.id}`,
        field: "action",
      } satisfies ConflictError & { message: string; field: string });
    }
  }

  /**
   * L18: `RESTORE_CARD` may strip an assignee who is no longer a member
   * before the payload is stored. Compare the exact request first; only when
   * the incoming assignee is genuinely non-member may the comparison ignore
   * that field. A different *valid* assignee stays a payload conflict.
   */
  private async fingerprintsMatch(
    tx: Prisma.TransactionClient,
    boardId: string,
    storedPayload: unknown,
    entry: PreparedCommand,
  ): Promise<boolean> {
    if (actionFingerprint(storedPayload, boardId) === entry.fingerprint) {
      return true;
    }
    if (entry.action.type !== "RESTORE_CARD") return false;
    // The fallback exists only when the *stored* action was actually stripped.
    // An original payload that still carries an assignee is never compared
    // with the assignee removed, so a changed (including non-member) assignee
    // is not silently accepted as a replay.
    const stored = storedPayload as { card?: unknown } | null;
    const storedCard =
      typeof stored?.card === "object" &&
      stored.card !== null &&
      !Array.isArray(stored.card)
        ? (stored.card as Record<string, unknown>)
        : undefined;
    if (storedCard === undefined || Object.hasOwn(storedCard, "assigneeId")) {
      return false;
    }
    const assigneeId = entry.action.card.assigneeId;
    if (assigneeId === undefined) return false;
    const member = await tx.boardMember.findFirst({
      where: {
        boardId,
        userId: assigneeId,
        ...activeMembershipWhere(),
      },
      select: { id: true },
    });
    if (member !== null) return false;
    return (
      actionFingerprintWithoutRestoreAssignee(storedPayload, boardId) ===
      actionFingerprintWithoutRestoreAssignee(entry.action, boardId)
    );
  }

  /**
   * H2: every client-named checklist/item/link id must keep its stored
   * parent. `assertIdsBelongToBoard` rejects foreign boards; this checks the
   * same-board half: an id owned by another card/checklist would be
   * re-parented by the upsert writers.
   *
   * Soft-deleted rows are deliberately allowed through *under the same
   * parent*: undoing a delete re-sends the original id and the writer must
   * revive that row. Under a different parent even a soft-deleted row is a
   * theft attempt and is refused. Replays never reach here.
   */
  private async assertEntityParentage(
    tx: Prisma.TransactionClient,
    entries: PreparedCommand[],
    board: Board,
    ledger?: EntityParentageLedger,
  ): Promise<void> {
    const checklistOwner = new Map<string, { cardId: string; field: string }>();
    const itemOwner = new Map<string, { checklistId: string; field: string }>();
    const linkOwner = new Map<string, { fromCardId: string; field: string }>();

    // The committed DB is not the whole story in a plan preview: earlier
    // commands exist only in `running`. Build the simulated owner maps as well
    // so preview matches apply for entities the plan creates itself.
    const simulatedChecklistOwner = new Map<string, string>();
    const simulatedItemOwner = new Map<string, string>();
    const simulatedLinkOwner = new Map<string, string>();
    for (const card of Object.values(board.cards)) {
      for (const checklist of card.checklists ?? []) {
        simulatedChecklistOwner.set(checklist.id, card.id);
        for (const item of checklist.items) {
          simulatedItemOwner.set(item.id, checklist.id);
        }
      }
      for (const link of card.links ?? []) {
        simulatedLinkOwner.set(link.id, card.id);
      }
    }

    const expectChecklist = (
      id: string,
      cardId: string,
      field: string,
    ): void => {
      const previous = ledger?.checklists.get(id);
      if (previous !== undefined && previous !== cardId) {
        parentageConflict(
          field,
          `Checklist id ${id} is already used by another card`,
        );
      }
      const simulated = simulatedChecklistOwner.get(id);
      if (simulated !== undefined && simulated !== cardId) {
        parentageConflict(
          field,
          `Checklist id ${id} is already used by another card`,
        );
      }
      const known = checklistOwner.get(id);
      if (known !== undefined && known.cardId !== cardId) {
        parentageConflict(
          field,
          `Checklist id ${id} is already used by another card`,
        );
      }
      if (known === undefined) checklistOwner.set(id, { cardId, field });
    };
    const expectItem = (
      id: string,
      checklistId: string,
      field: string,
    ): void => {
      const previous = ledger?.items.get(id);
      if (previous !== undefined && previous !== checklistId) {
        parentageConflict(
          field,
          `Checklist item id ${id} is already used by another checklist`,
        );
      }
      const simulated = simulatedItemOwner.get(id);
      if (simulated !== undefined && simulated !== checklistId) {
        parentageConflict(
          field,
          `Checklist item id ${id} is already used by another checklist`,
        );
      }
      const known = itemOwner.get(id);
      if (known !== undefined && known.checklistId !== checklistId) {
        parentageConflict(
          field,
          `Checklist item id ${id} is already used by another checklist`,
        );
      }
      if (known === undefined) itemOwner.set(id, { checklistId, field });
    };
    const expectLink = (
      id: string,
      fromCardId: string,
      field: string,
    ): void => {
      const previous = ledger?.links.get(id);
      if (previous !== undefined && previous !== fromCardId) {
        parentageConflict(
          field,
          `Link id ${id} is already used by another card`,
        );
      }
      const simulated = simulatedLinkOwner.get(id);
      if (simulated !== undefined && simulated !== fromCardId) {
        parentageConflict(
          field,
          `Link id ${id} is already used by another card`,
        );
      }
      const known = linkOwner.get(id);
      if (known !== undefined && known.fromCardId !== fromCardId) {
        parentageConflict(
          field,
          `Link id ${id} is already used by another card`,
        );
      }
      if (known === undefined) linkOwner.set(id, { fromCardId, field });
    };
    const expectCardSnapshot = (
      card: { id: string; checklists?: Checklist[] },
      field: string,
    ): void => {
      for (const checklist of card.checklists ?? []) {
        expectChecklist(checklist.id, card.id, field);
        for (const item of checklist.items) {
          expectItem(item.id, checklist.id, field);
        }
      }
    };
    /** Derived ids a DUPLICATE_CARD/COLUMN will create for one copy. */
    const expectDuplicateCard = (
      source: { id: string; checklists?: Checklist[] } | undefined,
      newCardId: string,
      field: string,
    ): void => {
      if (source === undefined) return;
      for (const [checklistIndex, checklist] of (
        source.checklists ?? []
      ).entries()) {
        const checklistId = duplicateChecklistId(newCardId, checklistIndex);
        expectChecklist(checklistId, newCardId, field);
        for (
          let itemIndex = 0;
          itemIndex < checklist.items.length;
          itemIndex += 1
        ) {
          expectItem(
            duplicateChecklistItemId(newCardId, checklistIndex, itemIndex),
            checklistId,
            field,
          );
        }
      }
    };

    for (const { action } of entries) {
      switch (action.type) {
        case "ADD_CHECKLIST":
          expectChecklist(
            action.newChecklistId,
            action.cardId,
            "action.newChecklistId",
          );
          break;
        case "RESTORE_CHECKLIST":
          expectChecklist(
            action.checklist.id,
            action.cardId,
            "action.checklist.id",
          );
          // Nested items are upserted by global id too: a snapshot must not
          // move another checklist's item into this one, even if the
          // checklist id itself is owned correctly.
          for (const item of action.checklist.items) {
            expectItem(item.id, action.checklist.id, "action.checklist.items");
          }
          break;
        case "ADD_CHECKLIST_ITEM":
          expectItem(action.newItemId, action.checklistId, "action.newItemId");
          break;
        case "RESTORE_CHECKLIST_ITEM":
          expectItem(action.item.id, action.checklistId, "action.item.id");
          break;
        case "ADD_CARD_LINK":
          expectLink(action.linkId, action.cardId, "action.linkId");
          break;
        case "DUPLICATE_CARD":
          expectDuplicateCard(
            cardOf(board, action.cardId),
            action.newCardId,
            "action.newCardId",
          );
          break;
        case "DUPLICATE_COLUMN": {
          const source = board.columns.find(
            (column) => column.id === action.columnId,
          );
          source?.cardIds.forEach((sourceCardId, index) => {
            const newCardId = action.newCardIds[index];
            if (newCardId === undefined) return;
            expectDuplicateCard(
              cardOf(board, sourceCardId),
              newCardId,
              "action.newCardIds",
            );
          });
          break;
        }
        case "RESTORE_CARD":
          expectCardSnapshot(action.card, "action.card.checklists");
          break;
        case "RESTORE_COLUMN":
          for (const card of action.cards) {
            expectCardSnapshot(card, "action.cards.checklists");
          }
          break;
        case "RESTORE_COLUMN_CARDS":
          for (const card of action.cards) {
            expectCardSnapshot(card, "action.cards.checklists");
          }
          break;
        default:
          break;
      }
    }

    const [checklists, items, links] = await Promise.all([
      loadChecklistParentage(tx, [...checklistOwner.keys()]),
      loadChecklistItemParentage(tx, [...itemOwner.keys()]),
      loadCardLinkParentage(tx, [...linkOwner.keys()]),
    ]);
    for (const row of checklists) {
      const expected = checklistOwner.get(row.id);
      if (expected !== undefined && row.cardId !== expected.cardId) {
        parentageConflict(
          expected.field,
          `Checklist id ${row.id} is already used by another card`,
        );
      }
    }
    for (const row of items) {
      const expected = itemOwner.get(row.id);
      if (expected !== undefined && row.checklistId !== expected.checklistId) {
        parentageConflict(
          expected.field,
          `Checklist item id ${row.id} is already used by another checklist`,
        );
      }
    }
    for (const row of links) {
      const expected = linkOwner.get(row.id);
      if (expected !== undefined && row.fromCardId !== expected.fromCardId) {
        parentageConflict(
          expected.field,
          `Link id ${row.id} is already used by another card`,
        );
      }
    }
  }

  /** Resolve membership against the running aggregate, including prior plan commands. */
  private async assertEpicReferences(
    tx: Prisma.TransactionClient,
    board: Board,
    action: BoardAction,
  ): Promise<void> {
    const boardId = board.id;
    let restoresPreviousOwner = false;
    if (action.type === "ADD_EPIC" || action.type === "RESTORE_EPIC") {
      const id = action.epic.id;
      const row = await tx.epic.findUnique({
        where: { id },
        select: { boardId: true, ownerId: true },
      });
      if (epicOf(board, id) || (row && row.boardId !== boardId)) {
        parentageConflict("action.epic.id", "Epic id is already in use");
      }
      if (action.type === "RESTORE_EPIC") {
        if (!row) {
          parentageConflict("action.epic.id", "Epic is no longer restorable");
        }
        restoresPreviousOwner = row.ownerId === (action.epic.ownerId ?? null);
      }
    }

    const ownerId =
      action.type === "ADD_EPIC" || action.type === "RESTORE_EPIC"
        ? action.epic.ownerId
        : action.type === "UPDATE_EPIC"
          ? action.ownerId
          : undefined;
    if (ownerId != null && !restoresPreviousOwner) {
      const member = await tx.boardMember.findFirst({
        where: { boardId, userId: ownerId, ...activeMembershipWhere() },
        select: { id: true },
      });
      if (!member) {
        throw new BadRequestException({
          message: "Epic owner must be an active board member",
          field:
            action.type === "UPDATE_EPIC"
              ? "action.ownerId"
              : "action.epic.ownerId",
        });
      }
    }

    if (
      action.type === "ADD_CARD" ||
      action.type === "MOVE_CARD" ||
      action.type === "SET_CARD_EPIC"
    ) {
      if (action.epicId == null) return;
      if (
        "cardId" in action &&
        cardOf(board, action.cardId)?.epicId === action.epicId
      )
        return;
      const epic = epicOf(board, action.epicId);
      if (epic?.status === "active") return;
      // Undo can recover a previous same-board membership even when the
      // epic has since completed or been soft-deleted.
      if (action.type !== "ADD_CARD" && action.inverse === true) {
        if (
          epic ||
          (await tx.epic.findFirst({
            where: { id: action.epicId, boardId },
            select: { id: true },
          }))
        )
          return;
      }
      throw new BadRequestException({
        message: "Card membership requires an active epic on this board",
        field: "action.epicId",
      });
    }

    const restored =
      action.type === "RESTORE_CARD"
        ? [action.card]
        : action.type === "RESTORE_COLUMN" ||
            action.type === "RESTORE_COLUMN_CARDS"
          ? action.cards
          : [];
    const epicIds = [
      ...new Set(
        restored.flatMap(({ epicId }) =>
          epicId !== undefined && !epicOf(board, epicId) ? [epicId] : [],
        ),
      ),
    ];
    if (epicIds.length === 0) return;
    const rows = await tx.epic.findMany({
      where: { id: { in: epicIds } },
      select: { id: true, boardId: true },
    });
    if (
      rows.length !== epicIds.length ||
      rows.some((row) => row.boardId !== boardId)
    ) {
      throw new BadRequestException({
        message:
          "Restored card membership refers to an unavailable epic on this board",
        field:
          action.type === "RESTORE_CARD"
            ? "action.card.epicId"
            : "action.cards",
      });
    }
  }

  /**
   * Jira-style assignee (TASK-49): the assignee must be an active board
   * member — a row that has accepted its invitation (TASK-35 addendum)
   * and is not an expired VIEWER. TASK-80: the check is unconditional — a
   * forged `inverse: true` must not let a client assign a non-member.
   *
   * TASK-147 (B5): a restored card carries its old snapshot, assignee
   * included, so `RESTORE_CARD` gets the same rule — a member who was removed
   * or whose VIEWER budget lapsed while the card was deleted is dropped
   * instead of silently re-attached.
   */
  private async assertAssigneeIsBoardMember(
    tx: Prisma.TransactionClient,
    boardId: string,
    action: BoardAction,
  ): Promise<void> {
    if (action.type === "RESTORE_CARD") {
      const assigneeId = action.card.assigneeId ?? null;
      if (assigneeId !== null) {
        const member = await tx.boardMember.findFirst({
          where: {
            boardId,
            userId: assigneeId,
            ...activeMembershipWhere(),
          },
          select: { id: true },
        });
        if (!member) {
          const withoutAssignee = { ...action.card };
          delete withoutAssignee.assigneeId;
          action.card = withoutAssignee;
        }
      }
      return;
    }
    if (action.type !== "SET_CARD_ASSIGN") return;
    if (action.assigneeId === null) return;
    const member = await tx.boardMember.findFirst({
      where: {
        boardId,
        userId: action.assigneeId,
        ...activeMembershipWhere(),
      },
      select: { id: true },
    });
    if (!member) {
      throw new BadRequestException({
        message: "Assignee must be an active board member",
        field: "action.assigneeId",
      });
    }
  }

  /**
   * Atomic claim guard (TASK-157): a `CLAIM_CARD` may not take or clear a
   * lease that another live holder still owns. A lapsed lease (`leaseUntil`
   * in the past) is free — that self-healing is the point of a lease. The read
   * and the reject run inside the same board-write transaction, so two agents
   * racing for one card cannot both win; the loser gets a `400` naming the
   * current holder.
   *
   * TASK-180.2 M7: a release (`claimedBy: null`) used to short-circuit before
   * reading the row, so any board member could clear a colleague's live claim.
   * A release is now holder-only, compared by the same identity that claimed:
   * agent session, then API token, then the legacy user id. Two PATs of one
   * account are distinct holders, and a browser session cannot clear another
   * holder's lease.
   *
   * TASK-177.4 (decision 1) adds the two sanctioned overrides: a board ADMIN
   * may release any live claim, and the human owner of the account may release
   * a claim held by that account's own PAT or agent session. Releasing only
   * clears the card claim — it never ends the agent session.
   */
  private async assertClaimIsFree(
    tx: Prisma.TransactionClient,
    boardId: string,
    action: BoardAction,
    attribution: RequestAttribution,
    actorId: string,
    actorRole: Role,
    allowAnyClaimChange = false,
  ): Promise<void> {
    if (action.type !== "CLAIM_CARD") return;
    const card = await tx.card.findFirst({
      where: { id: action.cardId, column: { boardId } },
      select: {
        claimedBy: true,
        claimedByTokenId: true,
        claimedBySessionId: true,
        leaseUntil: true,
      },
    });
    if (
      !card ||
      card.claimedBy === null ||
      card.leaseUntil === null ||
      card.leaseUntil.getTime() <= Date.now()
    ) {
      return;
    }
    // Internal run revert restores whatever claim state the run changed:
    // release after an acquire, or the previous holder/lease after a claim
    // over a lapsed lease. Non-wire; only `RunsService` sets it.
    if (allowAnyClaimChange) return;
    const releasing = action.claimedBy === null || action.leaseUntil === null;
    const refuse = (): never => {
      throw new BadRequestException({
        message: `Card is claimed by another member until ${card.leaseUntil!.toISOString()}`,
        field: "action.claimedBy",
      });
    };
    if (releasing) {
      // TASK-177.4 decision 1: an ADMIN may release any live claim, and the
      // human owner may release a claim held by their own agent identity.
      if (actorRole === Role.ADMIN) return;
      const humanOwner =
        attribution.agentSessionId === null &&
        attribution.apiTokenId === null &&
        card.claimedBy === actorId;
      if (humanOwner) return;
      // The stored holder and the authenticated caller must be the same
      // *kind* of identity: a second PAT of the owner is not the holder, and
      // neither is the owner's browser session when a PAT holds the lease.
      const holder =
        card.claimedBySessionId !== null
          ? { kind: "session", id: card.claimedBySessionId }
          : card.claimedByTokenId !== null
            ? { kind: "token", id: card.claimedByTokenId }
            : { kind: "user", id: card.claimedBy };
      const caller =
        attribution.agentSessionId !== null
          ? { kind: "session", id: attribution.agentSessionId }
          : attribution.apiTokenId !== null
            ? { kind: "token", id: attribution.apiTokenId }
            : { kind: "user", id: actorId };
      if (holder.kind !== caller.kind || holder.id !== caller.id) refuse();
      return;
    }
    // TASK-166 (D23): compare the session first, then the token, then the
    // legacy user id. Two PATs of one owner are different claim holders.
    const sameHolder =
      card.claimedBySessionId !== null
        ? card.claimedBySessionId === attribution.agentSessionId
        : card.claimedByTokenId !== null
          ? card.claimedByTokenId === attribution.apiTokenId
          : card.claimedBy === action.claimedBy;
    if (!sameHolder) refuse();
  }

  /**
   * Archived-board write guard. A restore is the only command allowed while
   * the board is archived; it is how the switcher brings the board back.
   */
  private assertBoardWritable(board: Board, actionType: string): void {
    if (board.archivedAt === undefined || actionType === "UNARCHIVE_BOARD") {
      return;
    }
    throw new ConflictException(ARCHIVED_BOARD_MESSAGE);
  }

  /**
   * Board management is ADMIN-only in the service, not in the route guard:
   * the command endpoint allows ADMIN/MEMBER for every action (§7.0), while
   * `@BoardRoles` metadata cannot vary by action type. Renaming stays
   * collaborative; archiving/unarchiving is board administration (TASK-29).
   */
  private async assertBoardManagement(
    tx: Prisma.TransactionClient,
    boardId: string,
    actorId: string,
    actionType: string,
  ): Promise<void> {
    if (
      actionType !== "ARCHIVE_BOARD" &&
      actionType !== "UNARCHIVE_BOARD" &&
      actionType !== "SET_BOARD_WORKFLOW"
    ) {
      return;
    }
    const membership = await tx.boardMember.findUnique({
      where: { boardId_userId: { boardId, userId: actorId } },
      select: { role: true },
    });
    if (membership?.role !== Role.ADMIN) {
      throw new ForbiddenException(
        actionType === "SET_BOARD_WORKFLOW"
          ? "Only an ADMIN can change the board workflow"
          : "Only an ADMIN can archive or unarchive the board",
      );
    }
  }

  /**
   * Enforce the board's workflow for every command that changes a card's
   * column (TASK-165 review). Runs inside the board-write transaction, after
   * the board lock, so the config, the card's actual column, the caller's
   * role and WIP all describe the same instant.
   *
   * `MOVE_CARD` uses the aggregate as the source and does not trust
   * `action.fromColumnId`; on a workflow board a stale source is a version
   * conflict (legacy boards keep the reducer's historical no-op).
   * `UNARCHIVE_CARD` and `RESTORE_CARD` recover a card whose DB row still
   * points at its original column, so they are checked from that column —
   * a MEMBER cannot use recovery to skip a missing edge, a role rule or a
   * card-field condition. The recovery target check requires a saved row.
   */
  private async assertWorkflowTransition(
    tx: Prisma.TransactionClient,
    boardId: string,
    board: Board,
    action: BoardAction,
    actorRole: Role,
    currentVersion: number,
    actorId: string,
    trustedRevert = false,
  ): Promise<void> {
    let fromColumnId: string | undefined;
    let toColumnId: string | undefined;
    let card = "cardId" in action ? cardOf(board, action.cardId) : undefined;

    if (
      action.type === "ARCHIVE_CARD" &&
      action.archivedFromColumnId !== undefined
    ) {
      if (!card || card.archivedAt !== undefined) return;
      const current = board.columns.find((column) =>
        column.cardIds.includes(action.cardId),
      );
      if (current?.id === action.archivedFromColumnId) return;
      // RunsService builds the inverse from its own preimage and revalidates
      // under the board lock. An ordinary client has to prove the origin.
      if (trustedRevert) return;
      if (
        !current ||
        !(await matchesUnarchive(tx, boardId, actorId, action.cardId, {
          from: action.archivedFromColumnId,
          to: current.id,
          archivedAt: action.archivedAt,
        }))
      ) {
        throw new ConflictException({
          conflict: "version",
          currentVersion,
        } satisfies ConflictError);
      }
      return;
    }
    if (action.type === "MOVE_CARD") {
      if (!card || card.archivedAt !== undefined) return;
      const from = board.columns.find((column) =>
        column.cardIds.includes(action.cardId),
      );
      if (!from) return;
      if (from.id !== action.fromColumnId) {
        // A workflow move built on a stale source would otherwise be a 200
        // no-op while the client keeps its optimistic position. Refuse it as
        // a version conflict so the client rolls back and re-reads; legacy
        // boards keep the reducer's historical no-op.
        if (board.workflow?.enabled) {
          throw new ConflictException({
            conflict: "version",
            currentVersion,
          } satisfies ConflictError);
        }
        return;
      }
      fromColumnId = from.id;
      toColumnId = action.toColumnId;
    } else if (action.type === "UNARCHIVE_CARD") {
      if (!card || card.archivedAt === undefined) return;
      // Only an omitted destination means "first column". A stale picker
      // must refresh before attempting a transition into a different status.
      if (
        action.columnId !== undefined &&
        !board.columns.some((c) => c.id === action.columnId)
      ) {
        throw new ConflictException({
          conflict: "version",
          currentVersion,
        } satisfies ConflictError);
      }
      fromColumnId = await this.recoverySourceColumn(
        tx,
        boardId,
        action.cardId,
      );
      toColumnId = action.columnId ?? board.columns[0]?.id;
    } else if (action.type === "RESTORE_CARD") {
      // A column-less restore recreates the archived state, and restoring an
      // archived snapshot into a column is a reducer no-op.
      if (action.columnId === undefined) return;
      if (action.card.archivedAt !== undefined) return;
      card = action.card;
      fromColumnId = await this.recoverySourceColumn(
        tx,
        boardId,
        action.card.id,
      );
      toColumnId = action.columnId;
    } else {
      return;
    }

    if (fromColumnId === undefined || toColumnId === undefined) return;
    // The original column was deleted: there is no status to enforce, so a
    // recovery into a live column is allowed (deleting a column is ADMIN-only).
    if (!board.columns.some((column) => column.id === fromColumnId)) return;
    const to = board.columns.find((column) => column.id === toColumnId);
    if (!to || fromColumnId === to.id) return;
    if (!card) return;

    let decision: WorkflowDecision;
    let allowedToColumnIds: string[];
    if (action.type === "MOVE_CARD") {
      const move = evaluateTransition(
        board,
        action.cardId,
        action.toColumnId,
        actorRole as BoardRole,
      );
      decision = move;
      allowedToColumnIds = move.allowedToColumnIds;
    } else {
      decision = evaluateCardTransition(
        board.workflow,
        card,
        fromColumnId,
        to.id,
        actorRole as BoardRole,
      );
      allowedToColumnIds = board.columns
        .filter((column) => column.id !== fromColumnId)
        .filter(
          (column) =>
            evaluateCardTransition(
              board.workflow,
              card,
              fromColumnId,
              column.id,
              actorRole as BoardRole,
            ).allowed,
        )
        .map((column) => column.id);
    }
    if (decision.allowed) return;
    if (decision.code === "card_not_found") return;
    const workflow: WorkflowConflictDetails = {
      code: decision.code,
      fromColumnId: decision.fromColumnId,
      toColumnId: decision.toColumnId,
      allowedToColumnIds,
      ...(decision.code === "role_not_allowed" && decision.requiredRoles
        ? { requiredRoles: decision.requiredRoles }
        : {}),
      ...(decision.code === "condition_failed"
        ? { failedConditions: decision.failedConditions }
        : {}),
    };
    throw new ConflictException({
      conflict: "workflow",
      currentVersion,
      workflow,
    } satisfies ConflictError);
  }

  /** The column a soft-deleted or archived card came from, if still known. */
  private async recoverySourceColumn(
    tx: Prisma.TransactionClient,
    boardId: string,
    cardId: string,
  ): Promise<string | undefined> {
    const row = await tx.card.findFirst({
      where: { id: cardId, column: { boardId } },
      select: { columnId: true, archivedFromColumnId: true },
    });
    // A deleted source column leaves the internal orphan in `columnId`; the
    // persisted archive source stays valid (and is absent from the board, so
    // the caller treats it as a deleted-column recovery).
    return row?.archivedFromColumnId ?? row?.columnId;
  }

  /**
   * A workflow command may only name columns the board actually has. Shape is
   * validated on the wire; this is the reference check that needs the board,
   * so it runs under the lock. An enabled workflow also needs two columns —
   * there is nothing to restrict on a one-column board.
   */
  private assertWorkflowReferences(board: Board, action: BoardAction): void {
    if (action.type !== "SET_BOARD_WORKFLOW" || action.workflow === undefined) {
      return;
    }
    const problem = workflowReferenceError(action.workflow, board.columns);
    if (problem) {
      throw new BadRequestException({
        message: `Invalid workflow (${problem.field}): ${problem.message}`,
        field: `action.${problem.field}`,
      });
    }
  }

  /**
   * Enforce the per-entity preconditions from `CommandRequest.ifMatchVersions`
   * (TASK-29 §7.0): undo of a text edit must not clobber a foreign edit, so
   * every `touch` key the client sends must still hold the version it last
   * saw. Positional changes stay last-write-wins and simply omit the map.
   * A stale or missing entity is `409 { conflict: "version" }` carrying the
   * board's `currentVersion`; an unknown key or a non-integer value is a
   * client bug answered with `400 { field: "ifMatchVersions" }`.
   */
  private async assertVersionPreconditions(
    tx: Prisma.TransactionClient,
    boardId: string,
    preconditions: Record<string, number> | undefined,
    currentVersion: number,
    action?: BoardAction,
  ): Promise<void> {
    if (!preconditions) return;
    const entries = Object.entries(preconditions);
    // Validate every key and value before touching the database, then read
    // the versions in one batch per entity type instead of per key.
    const wanted = new Map<string, Map<string, number>>();
    for (const [key, expected] of entries) {
      if (!Number.isInteger(expected) || expected < 0) {
        throw new BadRequestException({
          message: `Invalid ifMatchVersions value for ${key}: must be an integer >= 0`,
          field: "ifMatchVersions",
        });
      }
      const match =
        /^(board|column|card|label|epic|checklist|checklistItem):(.+)$/.exec(
          key,
        );
      // A `board:` key is only meaningful for the board the command targets;
      // any other board id is a client bug, not a precondition to check.
      if (!match || (match[1] === "board" && match[2] !== boardId)) {
        throw new BadRequestException({
          message: `Unknown ifMatchVersions key: ${key}`,
          field: "ifMatchVersions",
        });
      }
      let ids = wanted.get(match[1]);
      if (ids === undefined) {
        ids = new Map();
        wanted.set(match[1], ids);
      }
      ids.set(match[2], expected);
    }
    const versions = await entityVersions(tx, boardId, wanted);
    if (action) noteCommandChecks(action, wanted, versions);
    // TASK-200.7: answer with the versions this command pinned (and the board
    // seq above), so a client can retry only the entity it touched instead of
    // re-reading the whole board. A missing entity is left out: there is no
    // version to retry with, and the normal reducer/no-change path explains
    // the stale id.
    const actualVersions: EntityVersions = {};
    for (const [entity, expectations] of wanted) {
      const actual = versions.get(entity);
      for (const id of expectations.keys()) {
        const value = actual?.get(id);
        if (value !== undefined) actualVersions[`${entity}:${id}`] = value;
      }
    }
    for (const [entity, expectations] of wanted) {
      const actual = versions.get(entity);
      for (const [id, expected] of expectations) {
        const value = actual?.get(id) ?? null;
        if (value === null || value !== expected) {
          throw new ConflictException({
            conflict: "version",
            currentVersion,
            ...(Object.keys(actualVersions).length > 0
              ? { versions: actualVersions }
              : {}),
          } satisfies ConflictError);
        }
      }
    }
  }

  /**
   * Mirror the reducer's collection guards. A command that would grow a
   * collection past a `LIMITS` bound or a column past its WIP limit is
   * refused with `409 { conflict: "wip" }` — the same `atWipLimit` predicate
   * the client uses.
   *
   * TASK-80 used to exempt the whole `RESTORE_*` family because it is the
   * shape of an undo. TASK-180.2 M13: the flag/type comes from the client,
   * so a forged restore could add a 51st label, a 21st checklist, a 101st
   * item or a card into a full column. Run revert can bypass the applicable
   * limits through the internal `exemptRestoreLimits` option. Epic restores
   * can exceed the create limit because they require a same-board tombstone.
   */
  private assertNoWipConflict(
    board: Board,
    action: BoardAction,
    currentVersion: number,
    exemptRestoreLimits = false,
  ): void {
    const reject = (columnId?: string): never => {
      throw new ConflictException({
        conflict: "wip",
        currentVersion,
        ...(columnId !== undefined ? { columnId } : {}),
      } satisfies ConflictError);
    };
    const columnBlocked = (column: Board["columns"][number] | undefined) =>
      column !== undefined &&
      (column.cardIds.length >= LIMITS.cardsPerColumn ||
        atWipLimit(column, true));
    const restoreExempt =
      exemptRestoreLimits && RESTORE_ACTIONS.has(action.type);
    const checkRestoredCard = (card: {
      labelIds: string[];
      checklists?: Board["cards"][string]["checklists"];
    }): void => {
      if (card.labelIds.length > LIMITS.labelsPerCard) reject();
      if ((card.checklists ?? []).length > LIMITS.checklistsPerCard) reject();
      for (const checklist of card.checklists ?? []) {
        if (checklist.items.length > LIMITS.itemsPerChecklist) reject();
      }
    };

    switch (action.type) {
      case "ADD_CARD": {
        if (
          columnBlocked(board.columns.find((c) => c.id === action.columnId))
        ) {
          reject(action.columnId);
        }
        return;
      }
      case "DUPLICATE_CARD": {
        const source = cardOf(board, action.cardId);
        if (!source) return;
        const column = board.columns.find((c) => c.cardIds.includes(source.id));
        if (columnBlocked(column)) reject(column?.id);
        return;
      }
      case "MOVE_CARD": {
        if (action.fromColumnId === action.toColumnId) return;
        if (
          columnBlocked(board.columns.find((c) => c.id === action.toColumnId))
        ) {
          reject(action.toColumnId);
        }
        return;
      }
      case "UNARCHIVE_CARD": {
        const column =
          action.columnId === undefined
            ? board.columns[0]
            : board.columns.find((c) => c.id === action.columnId);
        if (columnBlocked(column)) reject(column?.id);
        return;
      }
      case "ADD_COLUMN":
      case "DUPLICATE_COLUMN": {
        if (board.columns.length >= LIMITS.columnsPerBoard) reject();
        return;
      }
      case "ADD_EPIC":
        if ((board.epics?.length ?? 0) >= LIMITS.epicsPerBoard) reject();
        return;
      case "ADD_LABEL": {
        // A duplicate id is a reducer no-op, not a limit violation.
        if (board.labels.some((label) => label.id === action.label.id)) return;
        if (board.labels.length >= LIMITS.labelsPerBoard) reject();
        return;
      }
      case "SET_CARD_LABEL": {
        if (!action.on) return;
        const card = cardOf(board, action.cardId);
        if (!card || card.labelIds.includes(action.labelId)) return;
        // An unknown label never attaches (the reducer ignores it).
        if (!board.labels.some((label) => label.id === action.labelId)) return;
        if (card.labelIds.length >= LIMITS.labelsPerCard) reject();
        return;
      }
      case "ADD_CARD_LINK": {
        // Only the row cap is refused here. A self-link, an already-linked
        // pair and a `blocks` cycle are guards the *reducer* applies, and
        // the client runs the same reducer before sending — so both sides
        // no-op identically and the states stay equal. Answering 409 for
        // them would turn a harmless race into an error toast; the cap is
        // different, because the user must learn why the link never appeared.
        const card = cardOf(board, action.cardId);
        const target = cardOf(board, action.targetCardId);
        if (!card || !target || card.id === target.id) return;
        if (card.links?.some((link) => link.id === action.linkId)) return;
        if (hasLinkedPair(board.cards, card.id, target.id)) return;
        if (
          wouldCloseBlocksCycle(
            board.cards,
            card.id,
            target.id,
            action.linkType,
          )
        ) {
          return;
        }
        if ((card.links?.length ?? 0) >= LIMITS.linksPerCard) reject();
        return;
      }
      case "ADD_CHECKLIST": {
        const card = cardOf(board, action.cardId);
        if (!card) return;
        const checklists = card.checklists ?? [];
        if (checklists.some((c) => c.id === action.newChecklistId)) return;
        if (checklists.length >= LIMITS.checklistsPerCard) reject();
        return;
      }
      case "ADD_CHECKLIST_ITEM": {
        const card = cardOf(board, action.cardId);
        if (!card) return;
        const items =
          card.checklists?.find((c) => c.id === action.checklistId)?.items ??
          [];
        if (items.some((item) => item.id === action.newItemId)) return;
        if (items.length >= LIMITS.itemsPerChecklist) reject();
        return;
      }
      case "RESTORE_CARD": {
        if (restoreExempt) return;
        // A live id is a reducer no-op; a column-less restore lands nowhere.
        if (Object.hasOwn(board.cards, action.card.id)) return;
        if (action.columnId === undefined) return;
        const column = board.columns.find((c) => c.id === action.columnId);
        if (!column) return;
        if (columnBlocked(column)) reject(column.id);
        checkRestoredCard(action.card);
        return;
      }
      case "RESTORE_COLUMN": {
        if (restoreExempt) return;
        if (board.columns.some((c) => c.id === action.column.id)) return;
        if (board.columns.length >= LIMITS.columnsPerBoard) reject();
        if (action.column.cardIds.length > LIMITS.cardsPerColumn) reject();
        if (
          action.column.wipLimit !== undefined &&
          action.column.cardIds.length > action.column.wipLimit
        ) {
          reject(action.column.id);
        }
        for (const card of action.cards) checkRestoredCard(card);
        return;
      }
      case "RESTORE_COLUMN_CARDS": {
        if (restoreExempt) return;
        const column = board.columns.find((c) => c.id === action.columnId);
        if (!column) return;
        // Count the *resulting* column, not just "one more card fits": a
        // batch restore can add several rows at once. This mirrors
        // `restoreColumnCards` exactly (written cards that are not archived,
        // plus cards the column already had), so omitted action.cards do not
        // inflate the WIP check.
        const own = new Set(column.cardIds);
        const byId = new Map(action.cards.map((card) => [card.id, card]));
        const written = new Set(byId.keys());
        const restored = [
          ...new Set(
            action.cardIds.filter((id) => {
              const card = byId.get(id);
              return card !== undefined
                ? card.archivedAt === undefined
                : own.has(id);
            }),
          ),
        ];
        const kept = new Set(restored);
        const extras = column.cardIds.filter(
          (id) => !kept.has(id) && !written.has(id),
        );
        const nextCount = restored.length + extras.length;
        if (
          nextCount > LIMITS.cardsPerColumn ||
          (column.wipLimit !== undefined && nextCount > column.wipLimit)
        ) {
          reject(column.id);
        }
        for (const card of action.cards) checkRestoredCard(card);
        return;
      }
      case "RESTORE_LABEL": {
        if (restoreExempt) return;
        if (board.labels.some((label) => label.id === action.label.id)) return;
        if (board.labels.length >= LIMITS.labelsPerBoard) reject();
        for (const { cardId } of action.assignments ?? []) {
          const card = cardOf(board, cardId);
          if (
            card &&
            !card.labelIds.includes(action.label.id) &&
            card.labelIds.length >= LIMITS.labelsPerCard
          ) {
            reject();
          }
        }
        return;
      }
      case "RESTORE_CHECKLIST": {
        if (restoreExempt) return;
        const card = cardOf(board, action.cardId);
        if (!card) return;
        const checklists = card.checklists ?? [];
        if (checklists.some((c) => c.id === action.checklist.id)) return;
        if (checklists.length >= LIMITS.checklistsPerCard) reject();
        if (action.checklist.items.length > LIMITS.itemsPerChecklist) reject();
        return;
      }
      case "RESTORE_CHECKLIST_ITEM": {
        if (restoreExempt) return;
        const card = cardOf(board, action.cardId);
        if (!card) return;
        const items =
          card.checklists?.find((c) => c.id === action.checklistId)?.items ??
          [];
        if (items.some((item) => item.id === action.item.id)) return;
        if (items.length >= LIMITS.itemsPerChecklist) reject();
        return;
      }
      default:
        return;
    }
  }
}

/** Deterministic serialization for the before/after "did it change?" check. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(entry).sort()) {
        sorted[key] = (entry as Record<string, unknown>)[key];
      }
      return sorted;
    }
    return entry;
  });
}

/**
 * Current `version` of every `touch` target the command pins, grouped by
 * entity type and fetched in at most one query per type (B1). Scoped to the
 * board so `ifMatchVersions` cannot be used as a version oracle for entities
 * on boards the caller is not a member of — a foreign id reads as absent.
 */
async function entityVersions(
  tx: Prisma.TransactionClient,
  boardId: string,
  wanted: Map<string, Map<string, number>>,
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  const select = { id: true, version: true } as const;
  const put = (
    entity: string,
    rows: Array<{ id: string; version: number }>,
  ): void => {
    const map = new Map<string, number>();
    for (const row of rows) map.set(row.id, row.version);
    out.set(entity, map);
  };
  const idsOf = (entity: string): string[] => [
    ...(wanted.get(entity)?.keys() ?? []),
  ];

  if (wanted.has("board")) {
    const row = await tx.board.findFirst({ where: { id: boardId }, select });
    put("board", row ? [row] : []);
  }
  if (wanted.has("column")) {
    put(
      "column",
      await tx.column.findMany({
        where: { boardId, id: { in: idsOf("column") } },
        select,
      }),
    );
  }
  if (wanted.has("card")) {
    put(
      "card",
      await tx.card.findMany({
        where: { column: { boardId }, id: { in: idsOf("card") } },
        select,
      }),
    );
  }
  if (wanted.has("epic")) {
    put(
      "epic",
      await tx.epic.findMany({
        where: { boardId, id: { in: idsOf("epic") } },
        select,
      }),
    );
  }
  if (wanted.has("label")) {
    put(
      "label",
      await tx.label.findMany({
        where: { boardId, id: { in: idsOf("label") } },
        select,
      }),
    );
  }
  if (wanted.has("checklist")) {
    put(
      "checklist",
      await tx.checklist.findMany({
        where: {
          card: { column: { boardId } },
          id: { in: idsOf("checklist") },
        },
        select,
      }),
    );
  }
  if (wanted.has("checklistItem")) {
    put(
      "checklistItem",
      await tx.checklistItem.findMany({
        where: {
          checklist: { card: { column: { boardId } } },
          id: { in: idsOf("checklistItem") },
        },
        select,
      }),
    );
  }
  return out;
}

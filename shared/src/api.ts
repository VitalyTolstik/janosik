/**
 * API contract shared by the UI and the future NestJS backend (§7.4).
 *
 * Mutations travel as a single command-log transport: the client posts a
 * `CommandRequest` and the server replays the very same `BoardAction`
 * through `boardReducer` from this package. This module is intentionally
 * minimal — only the wire shapes the two sides must agree on.
 */

import type { BoardAction, LabelAssignment } from "./store/board-reducer";
import type { QuotaDetailsV1 } from "./quota";
import type {
  Board,
  BoardAgentPolicy,
  Card,
  CardCover,
  CardPriority,
  CommentKind,
  Epic,
  EpicProgress,
  EpicSummary,
  IncomingCardLink,
  Label,
} from "./types/kanban";
import type {
  BoardWorkflow,
  WorkflowCondition,
  WorkflowRole,
} from "./workflow";
import type { UserAvatarColor } from "./types/account";
import type { BoardExportFile } from "./utils/board-serialization";
import type { AnnouncementLocale } from "./announcements";

/** Body of `POST /boards/:id/commands` (§7.0). */
export interface CommandRequest {
  /** Client-generated idempotency key: a retry with the same id returns the stored result. */
  commandId: string;
  /** The reducer action to apply — the same shape the client already dispatches. */
  action: BoardAction;
  /** Expected board version; a mismatch is answered with `ConflictError`. */
  ifMatch?: number;
  /**
   * TASK-166.7: optional idempotency key for the `AgentRun` created for a
   * single destructive PAT command. Ignored for non-destructive commands and
   * browser sessions (D16).
   */
  clientRunId?: string;
  /**
   * Per-entity optimistic-concurrency preconditions (TASK-29), keyed by the
   * touch key (`card:<id>`, `column:<id>`, …) with the entity `version` the
   * client last saw. Used for undo of text edits: if another writer has
   * changed the entity since, the server refuses with `409 {conflict:
   * "version"}` and the client refuses the undo instead of clobbering the
   * foreign text (§7.0). Omitted keys are not checked (positional changes
   * stay last-write-wins).
   */
  ifMatchVersions?: Record<string, number>;
}

/** Per-entity versions returned so the client can reconcile its optimistic state. */
export type EntityVersions = Record<string, number>;

/** `200` body of `POST /boards/:id/commands`. */
export interface CommandResponse {
  /** Monotonic board sequence number — the ordering and board version (§7.0). */
  seq: number;
  /** Version counters of the entities the command touched. */
  versions: EntityVersions;
  /**
   * Server-assigned issue keys for cards this command created or restored
   * (`{ [cardId]: "JC-001" }`). The optimistic client already applied the
   * action without a key; this map fills it into the local card until the next
   * read. A replay carries its stored map.
   */
  issueKeys?: Record<string, string>;
  /** Server-assigned board-local epic numbers, indexed by epic id. */
  epicIssueNumbers?: Record<string, number>;
  /** TASK-166.7: the agent run this command belongs to, when one was created. */
  runId?: string | null;
  /**
   * TASK-200.9: deletion snapshots captured in the same transaction as the
   * command. A `DELETE_LABEL` response carries every assignment the delete
   * removed, so the client inverse restores exactly that snapshot rather
   * than racing a separate preimage read.
   */
  preimage?: { labelAssignments: LabelAssignment[] };
}

/**
 * Upper bound on the commands in one batch (TASK-160). A batch shares one
 * board lock, one aggregate load and one transaction, so the ceiling keeps a
 * single write bounded; a caller that needs more sends several batches.
 */
export const COMMAND_BATCH_MAX = 100;

/**
 * Body of `POST /boards/:id/commands/batch` (TASK-160). The server applies
 * every command in order, in one transaction under the board's single write
 * lock, so an agent's "create a card and set its fields" step costs one
 * round-trip and one lock instead of one per command. All-or-nothing: a
 * failure on any command rolls the whole batch back.
 */
export interface CommandBatchRequest {
  commands: CommandRequest[];
  /**
   * TASK-166.7: idempotency key for the `AgentRun` created for a PAT batch.
   * A repeat with the same key and the same `commandId` set returns the
   * existing run; another plan on the same key is `409 run_conflict`.
   */
  clientRunId?: string;
}

/**
 * `200` body of `POST /boards/:id/commands/batch` — one `CommandResponse`
 * per request command, in the same order. A command that was already applied
 * (a retried `commandId`) returns its stored result. `runId` is the PAT run
 * created for this batch, or `null` for a human batch / an ordinary replay.
 */
export interface CommandBatchResponse {
  runId?: string | null;
  results: CommandResponse[];
}

/* ------------------------------------------------------------------ *
 * TASK-200.7 — targeted card intents
 * ------------------------------------------------------------------ */

/**
 * Common body of a card intent. A targeted intent carries only the entity
 * versions the caller actually saw; omitting them lets the server pin the
 * card version it reads (so a concurrent move/update of the same card is a
 * `409`, while edits to other cards never conflict). `ifMatch` stays for an
 * explicit "I read the whole board" caller.
 */
export interface CardIntentRequest {
  /** Idempotency key. Omitted = the server mints one. */
  commandId?: string;
  ifMatch?: number;
  ifMatchVersions?: Record<string, number>;
}

/** Body of `POST /boards/:id/cards/:cardId/claim`. */
export interface ClaimCardIntentRequest extends CardIntentRequest {
  /** Lease length in ms; clamped to [1 min, 24 h]. */
  leaseMs?: number;
  /** Release the caller's lease instead of acquiring one. */
  release?: boolean;
}

/** Body of `POST /boards/:id/cards/:cardId/move`. */
export interface MoveCardIntentRequest extends CardIntentRequest {
  /** Destination column; omit to reorder inside the current column. */
  toColumnId?: string;
  /** Zero-based destination slot; omit to append. */
  position?: number;
}

/**
 * Body of `PATCH /boards/:id/cards/:cardId`. Only the text fields owned by
 * `UPDATE_CARD`; the server resolves the card and applies one command.
 */
export interface PatchCardIntentRequest extends CardIntentRequest {
  title?: string;
  description?: string;
  /** Compare-and-set: refuse if the stored description differs. */
  expectedDescription?: string;
}

/**
 * TASK-200.7 capability header on the card-context route. Successful responses
 * and the route's own missing-card `404` carry it. A guard-level `404` (for
 * example an unknown board) may not, so a header-less `404` can mean either an
 * older server or a board-level refusal; callers using it as a capability
 * probe must tolerate the fallback's own error.
 */
export const CARD_INTENT_API_HEADER = "X-Janosik-Intent-API";

/** A card's small agent-facing context (TASK-200.7), no full board read. */
export interface CardContextDto {
  boardId: string;
  card: Card;
  /** The column that currently holds the card, or null when archived. */
  columnId: string | null;
  /** Zero-based position in that column, or null when archived. */
  cardIndex: number | null;
  /** Columns with id/title only; enough to name and validate a destination. */
  columns: Array<{ id: string; title: string }>;
  /** Configured done columns, with the last-column fallback applied. */
  doneColumnIds: string[];
  /** The board workflow, when configured. */
  workflow?: BoardWorkflow;
  /** Current board command sequence (same value as `X-Board-Seq`). */
  seq: number;
  /** Actual `board:`/`card:`/`column:` versions right now. */
  versions: EntityVersions;
}

/** `200` body of a single targeted card intent. */
export interface CardIntentResponse extends CommandResponse {
  /**
   * The card after the command, in the aggregate shape. Omitted on an
   * idempotent replay whose card/board was deleted since the write.
   */
  card?: Card;
  columnId: string | null;
  /** Every command result; currently always one for these intents. */
  results: CommandResponse[];
}

/** `200` body of a claim/release intent. */
export interface CardClaimIntentResponse extends CardIntentResponse {
  claimedBy: string | null;
  leaseUntil: number | null;
}

/** `200` body of a move intent. */
export interface CardMoveIntentResponse extends CardIntentResponse {
  fromColumnId: string;
  toColumnId: string;
  toIndex: number;
  columnTitle: string;
}

/**
 * Conflict categories a command can be refused with (§7.4):
 * - `version` — a precondition (`ifMatch`/`ifMatchVersions`) is stale;
 * - `wip` — the command would break a collection/WIP limit;
 * - `id` — the command names an entity id that already belongs to another
 *   board (the writers upsert by global id, so applying it would rewrite
 *   that board's row);
 * - `workflow` — the move is forbidden by the board's configured workflow.
 */
export type CommandConflict = "version" | "wip" | "id" | "workflow";

/** Machine-readable details of a `409 { conflict: "workflow" }` refusal. */
export interface WorkflowConflictDetails {
  code: "transition_not_allowed" | "role_not_allowed" | "condition_failed";
  fromColumnId: string | null;
  toColumnId: string;
  /** Other columns the card may move to for this role and card state. */
  allowedToColumnIds: string[];
  /** Roles that would have allowed the edge (`role_not_allowed` only). */
  requiredRoles?: WorkflowRole[];
  /** Conditions that failed (`condition_failed` only). */
  failedConditions?: WorkflowCondition[];
}

/** `409` body of `POST /boards/:id/commands`. */
export interface ConflictError {
  conflict: CommandConflict;
  currentVersion: number;
  /**
   * TASK-200.7: actual versions of the entities the command pinned with
   * `ifMatchVersions`. A targeted client merges them into the next attempt and
   * retries only that entity instead of re-reading the board. Present only for
   * a stale precondition, and only for pinned entities that still exist.
   */
  versions?: EntityVersions;
  /** Only for `conflict: "wip"`: the column whose limit was reached. */
  columnId?: string;
  /** Only for `conflict: "workflow"`. */
  workflow?: WorkflowConflictDetails;
}

/**
 * Machine-readable error codes the server emits today (TASK-166.4, ADR §8.2).
 * This is a published catalog, not a closed union: clients must still tolerate
 * an unknown code from a newer server and fall back to the HTTP status.
 */
export const API_ERROR_CODES = [
  "unsupported_filter",
  "scope_denied",
  "destructive_denied",
  "agent_paused",
  "agent_session_closed",
  "agent_session_invalid",
  "agent_session_required",
  "agent_session_stale",
  "pat_required",
  "pat_forbidden",
  "pat_read_only",
  "token_revoked",
  "token_active",
  "impersonation_read_only",
  "approval_required",
  "approval_expired",
  "approval_mismatch",
  "approval_target_mismatch",
  "approval_owner_mismatch",
  "approval_not_pending",
  "approval_rejected",
  "approval_cancelled",
  "approval_consumed",
  "version_conflict",
  "id_conflict",
  "workflow_conflict",
  "run_conflict",
  "run_expired",
  "restore_target_missing",
  "limit_exceeded",
  "idempotency_conflict",
  "idempotency_in_progress",
  "payload_too_large",
  "rate_limited",
  "ready_poll_capacity",
  "request_timeout",
  "login_backoff",
  "current_password_invalid",
  "oauth_proof_required",
  "oauth_proof_invalid",
  "export_in_progress",
  "announcement_email_active_noop",
  "announcement_locale_unsupported",
  "announcement_source_locale_required",
  "announcement_translation_incomplete",
  "announcement_translation_too_long",
  "announcement_translations_incomplete",
  "announcement_translations_required",
  "announcement_source_translation_required",
  "announcement_window_invalid",
  "ip_not_allowed",
  "totp_required",
  "totp_proof_required",
  "setup_stale",
  "public_shares_disabled",
  "move_stale",
  "link_self",
  "link_pair_exists",
  "link_cycle",
  "link_cap",
  "link_mismatch",
  "board_write_timeout",
  "starter_cleanup_failed",
  "starter_read_failed",
  "board_read_failed",
  "board_read_busy",
  "board_read_timeout",
  "invalid_cursor",
  "invalid_filter",
  "invalid_range",
  "attachment_limit",
  "client_id_taken",
  "not_found",
  "validation_failed",
  "unauthorized",
  "forbidden",
  "conflict",
  "method_not_allowed",
  "gone",
  "unsupported_media_type",
  "range_not_satisfiable",
  "service_unavailable",
  "internal_error",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number] | (string & {});

/**
 * The one error body every REST route returns (TASK-166.4, ADR §8.1).
 *
 * `code` and `retryable` are the parts an agent branches on; `message` is an
 * English fallback, localizable by `code`. `requestId` is the same value as
 * the `X-Request-Id` response header. `currentVersion` is always present as a
 * number or `null` — for a command conflict it is `max(Command.seq)`, not
 * `Board.version`.
 *
 * The legacy top-level `field`, `conflict`, `workflow` and `retryAfter`
 * fields remain for existing clients; `statusCode` is kept as a compatibility
 * mirror of the HTTP status. Unknown extra keys must be ignored.
 */
export interface ApiErrorEnvelope {
  code: ApiErrorCode;
  message: string;
  retryable: boolean;
  requestId: string;
  currentVersion: number | null;
  statusCode?: number;
  /** HTTP error description supplied for unsupported filters. */
  error?: string;
  /** Offending query key for `unsupported_filter`. */
  filter?: string;
  /** The request field a validation or idempotency error points at. */
  field?: string;
  /** Optional machine-readable context (`messages`, `versionOf`, …). */
  details?: Record<string, unknown> & { quota?: QuotaDetailsV1 };
  /** Legacy conflict category — same value as the matching `*_conflict` code. */
  conflict?: CommandConflict;
  /** TASK-200.7: actual entity versions behind a conflict. */
  versions?: EntityVersions;
  /** Column whose WIP/absolute cap refused a `conflict: "wip"`. */
  columnId?: string;
  /** Only for a workflow conflict; unchanged from `ConflictError`. */
  workflow?: WorkflowConflictDetails;
  /** Destinations the card may move to on a workflow conflict. */
  allowedToColumnIds?: string[];
  /** Announcement locales that still need a translation (admin error). */
  missingLocales?: string[];
  /** Semantic limit (WIP/collection/board/run) and the observed count. */
  limit?: number;
  current?: number;
  /** Idempotency key that caused `idempotency_conflict`/`_in_progress`. */
  key?: string;
  /** Seconds to wait before retrying a retryable error. */
  retryAfter?: number;
  /** Resource name for `not_found` (`board`, `card`, `share`, …). */
  resource?: string;
  /** Required and actual preset for a scope denial. */
  requiredScope?: ScopePreset;
  effectiveTokenScope?: ScopePreset;
  requiredRoles?: string[];
  /** Approval seam: filled in by 166.5 when an approval exists. */
  approvalId?: string;
  planHash?: string;
  expiresAt?: number;
  /** Prefixes of the expected/actual hash when a plan did not match. */
  expectedPlanHash?: string;
  actualPlanHash?: string;
  /** Stored plan returned on an authorized approval hash mismatch. */
  plan?: ApprovalPlan;
  /** Action name for scope/policy/approval errors (`DELETE_CARD`, …). */
  action?: string;
  /** `board_policy`, `board_scope`, … */
  reason?: string;
  /** Pause scope for `agent_paused` (`session`, `board`, `token`). */
  pauseScope?: string;
  /** Mirror of `pauseScope` used by the agent-pause contract. */
  scope?: string;
  /** When the pause/approval state was set (Unix ms). */
  pausedAt?: number;
  /** Approval state for `approval_not_pending`/`approval_consumed`. */
  status?: string;
  /** Run that consumed an approval. */
  runId?: string | null;
  /** Retention window (days) behind a `run_expired` refusal. */
  retentionDays?: number;
}

/** Header carrying a REST idempotency key (ADR §6.12). */
export const IDEMPOTENCY_HEADER = "Idempotency-Key";

/** Idempotency record lifetime in hours (ADR §6.11). */
export const IDEMPOTENCY_TTL_HOURS = 24;

/**
 * REST write operations that honour `Idempotency-Key` (ADR §6.11/§7.2).
 * Command writes are idempotent through `CommandRequest.commandId` instead.
 */
export type IdempotencyScope =
  | "start_agent_session"
  | "create_board"
  | "import_boards"
  | "duplicate_card"
  | "add_comment"
  | "create_share"
  | "upload_attachment";

/**
 * Who performed a command (TASK-157): a person at a browser session
 * (`"human"`) or an agent/integration authenticating with a personal API
 * token (`"agent"`), or a platform administrator (`"admin"`). Administrative
 * commands retain a board user as the storage actor; the administrative
 * audit identifies the actual administrator.
 */
export type ActorType = "human" | "agent" | "admin";

/**
 * One entry of `GET /boards/:id/commands?since=<seq>` — the delta catch-up
 * after an SSE gap. Carries the committed action so a client replays it
 * through `boardReducer`.
 */
export interface CommandDeltaEntry {
  /** Monotonic board sequence of the command. */
  seq: number;
  /** The committed action, exactly as it was applied. */
  action: BoardAction;
  /** Who issued the command. */
  actorId: string;
  /**
   * Whether a person or an agent issued the command (TASK-157). Omitted on
   * frames written before the field existed — treat as `"human"`.
   */
  actorType?: ActorType;
  /**
   * The issuing client's idempotency key. Lets a client recognise its own
   * echo by key rather than by `actorId` — one account may run several
   * writers at once (tabs, MCP agents on the same personal key).
   */
  commandId?: string;
  /**
   * Entities the command actually wrote, as `Command.touches` labels
   * (`card:<id>`, `column:<id>`, `label:<id>`, `checklist:<id>`,
   * `checklistItem:<id>`, `board:<id>`; TASK-30.1). Empty for a command
   * that changed nothing — the server computes it from its own writes, so
   * a client can mark its undo history foreign without diffing the board.
   */
  touches: string[];
  /** Keys assigned by this command (replayed from the stored result). */
  issueKeys?: Record<string, string>;
  /** Server-assigned board-local epic numbers, indexed by epic id. */
  epicIssueNumbers?: Record<string, number>;
  /**
   * TASK-166 attribution: the PAT and agent session that issued the command.
   * Omitted for browser sessions and rows written before the fields existed.
   */
  apiTokenId?: string;
  agentSessionId?: string;
  runId?: string | null;
  /** Token-name snapshot at write time (`ApiToken.name`). */
  agentName?: string;
  /**
   * Human display detail frozen at apply time (for example the deleted card
   * title). Safe for every board reader; pre-images remain ADMIN-only.
   */
  detail?: string;
}

/** Server-sent event describing a committed command (TASK-30). */
export interface CommandSseEvent {
  type: "command";
  seq: number;
  action: BoardAction;
  actorId: string;
  /** Whether a person or an agent issued the command (TASK-157). */
  actorType?: ActorType;
  /** The issuing client's idempotency key (see `CommandDeltaEntry.commandId`). */
  commandId?: string;
  /** Touched entity labels — same contract as `CommandDeltaEntry.touches`. */
  touches: string[];
  /** Keys assigned by this command — same contract as `CommandResponse`. */
  issueKeys?: Record<string, string>;
  /** Server-assigned board-local epic numbers, indexed by epic id. */
  epicIssueNumbers?: Record<string, number>;
  /** TASK-166 attribution — same contract as `CommandDeltaEntry`. */
  apiTokenId?: string;
  agentSessionId?: string;
  runId?: string | null;
  agentName?: string;
}

/** A user currently connected to the board (`presence`, TASK-36). */
export interface PresenceUser {
  id: string;
  displayName: string;
  /** Chosen avatar color (TASK-36.1); `null` → the id-hash default. */
  avatarColor: UserAvatarColor | null;
  /** Stored avatar image name (TASK-47); `null` → render the initials. */
  avatarPath: string | null;
}

/**
 * Presence is a delta stream (TASK-36), not a repeated full roster:
 * - `sync`  — the complete roster, sent once when a stream connects;
 * - `join`  — a user's first live session on the board appeared;
 * - `leave` — their last live session went away;
 * - `update`— their public identity changed.
 * K clients joining is O(K) small frames, not O(K²) roster copies.
 */
export type PresenceSseEvent =
  | { type: "presence"; op: "sync"; users: PresenceUser[]; epoch?: number }
  | { type: "presence"; op: "join"; user: PresenceUser; epoch?: number }
  | { type: "presence"; op: "leave"; userId: string; epoch?: number }
  | { type: "presence"; op: "update"; user: PresenceUser; epoch?: number };

/**
 * Periodic stream keep-alive (TASK-145). Carries the board's current
 * presence `epoch` (when presence is enabled): a client whose last applied
 * presence epoch does not match has missed a delta — it reconnects to get a
 * fresh `sync` instead of trusting a silently incomplete roster.
 */
export interface KeepAliveSseEvent {
  type: "keepalive";
  presenceEpoch?: number;
}

/** What happened to a user's membership of a board (TASK-36). */
export type MembershipChange = "accepted" | "updated" | "removed" | "left";

/**
 * Server-sent event: a board's member directory changed (TASK-36). Open
 * member lists re-read the directory; `left` (voluntary) and `removed`
 * (admin action) close that user's stream and drop the board.
 */
export interface MembershipSseEvent {
  type: "membership";
  boardId: string;
  userId: string;
  change: MembershipChange;
}

/** Server-sent event for non-reducer activity, e.g. a new comment (TASK-37). */
export interface ActivitySseEvent {
  type: "activity";
  id: string;
  boardId: string;
  cardId?: string;
  /**
   * Who caused the event. Optional since TASK-185.2: a master-admin comment
   * deletion deliberately omits the master id (it lives only in the admin
   * audit); clients fall back to a nameless localized sentence.
   */
  actorId?: string;
  /** TASK-166: keep `actorType` on activity frames too. */
  actorType?: ActorType;
  at: number;
  kind: string;
  /**
   * TASK-185.2: the comment this frame is about. New clients read
   * `commentId ?? detail`; `detail` stays for one release of compatibility.
   */
  commentId?: string;
  /**
   * TASK-185.2: the text revision a `comment_updated` frame refers to.
   * Frames never carry text, snapshots, diffs or raw `details`.
   */
  revisionId?: string;
  /** Transitional alias of `commentId` (TASK-37 contract). */
  detail?: string;
  /** TASK-166 attribution — same contract as `CommandDeltaEntry`. */
  apiTokenId?: string;
  agentSessionId?: string;
  runId?: string | null;
  agentName?: string;
}

/** TASK-166: an agent-session control-plane transition. */
export interface AgentSseEvent {
  type: "agent";
  /**
   * `heartbeat` is a throttled liveness refresh, not a lifecycle transition:
   * it carries both `sessionId` and `scope: "session"` so a board-level
   * watcher only refetches the session rows it renders.
   */
  op: "started" | "paused" | "resumed" | "heartbeat" | "ended";
  sessionId?: string;
  scope?: "board" | "token" | "session";
  at: number;
}

/** TASK-166: an approval changed state (TASK-166.5). */
export interface ApprovalSseEvent {
  type: "approval";
  approvalId: string;
  status: ApprovalStatus;
  cardId?: string;
  at: number;
}

/**
 * Board-scoped run lifecycle (TASK-166.15, L38).
 *
 * `created` announces a freshly committed non-revert run so an open board
 * runs list can refresh without a reload. `reverted` preserves the original
 * rollback frame (the original run is `runId`, the new audit run is
 * `revertRunId`); a revert run is announced only by that frame. Both are
 * emitted on the active board's stream only; fanning every run into the
 * global `/agents` overview is TASK-180.6.
 */
export type RunSseEvent =
  | {
      type: "run";
      op: "created";
      runId: string;
      at: number;
    }
  | {
      type: "run";
      op: "reverted";
      runId: string;
      revertRunId: string;
      at: number;
    };

/**
 * The server could not replay the full gap since `?since=` (the delta hit
 * its cap, or the requested seq is older than the retained log): the client
 * must refetch the board snapshot instead of trusting the stream to catch up.
 */
export interface ResyncSseEvent {
  type: "resync";
}

/** Discriminated union of every `GET /boards/:id/events` event (§7.4). */
export type BoardSseEvent =
  | CommandSseEvent
  | PresenceSseEvent
  | ActivitySseEvent
  | MembershipSseEvent
  | KeepAliveSseEvent
  | ResyncSseEvent
  | AgentSseEvent
  | ApprovalSseEvent
  | RunSseEvent;

/**
 * Board membership roles (§7.0) — mirrors the backend Prisma `Role` enum.
 * ADMIN manages the board and members; MEMBER edits content; VIEWER reads.
 */
export type BoardRole = "ADMIN" | "MEMBER" | "VIEWER";

/** A row of `GET /boards/:id/members` (avatars/member modal, TASK-35). */
export interface BoardMemberDto {
  userId: string;
  displayName: string | null;
  email: string;
  role: BoardRole;
  /** Unix ms expiry of a time-limited VIEWER; `null` when unbounded. */
  expiresAt: number | null;
  /** Chosen avatar color (TASK-36.1); `null` → the id-hash default. */
  avatarColor: UserAvatarColor | null;
  /** Stored avatar image name (TASK-47); `null` → render the initials. */
  avatarPath: string | null;
}

/**
 * A pending invitation on `GET /boards/:id/invitations` (ADMIN only): the
 * inviter can see and cancel a row the invitee has not answered yet.
 */
export interface BoardPendingInvitationDto {
  id: string;
  userId: string;
  displayName: string | null;
  email: string;
  role: BoardRole;
  /** Unix ms expiry of a time-limited VIEWER; `null` when unbounded. */
  expiresAt: number | null;
  /** Unix ms the invitation was created. */
  createdAt: number;
}

/** Body of `POST /boards/:id/members` — ADMIN-only invite (TASK-35). */
export interface InviteMemberRequest {
  email: string;
  role: BoardRole;
  /**
   * ISO-8601 expiry; only meaningful for `VIEWER` (other roles store
   * `null`). Omitted = unbounded.
   */
  expiresAt?: string | null;
}

/** Body of `PATCH /boards/:id/members/:userId` — ADMIN-only update. */
export interface UpdateMemberRequest {
  role?: BoardRole;
  /** `null` clears the VIEWER expiry; omitted keeps the current value. */
  expiresAt?: string | null;
}

/**
 * A pending invitation of `GET /invitations` (TASK-35 addendum): the row
 * exists but grants no access until the invitee accepts it. Invitees accept
 * or decline from the notifications bell; admins can cancel by removing the
 * member row.
 */
export interface BoardInvitationDto {
  /** `BoardMember.id` — the invitation is the pending membership row. */
  id: string;
  boardId: string;
  boardTitle: string;
  role: BoardRole;
  /** Unix ms expiry proposed for a VIEWER, or `null`. */
  expiresAt: number | null;
  /** Unix ms when the invitation was created. */
  createdAt: number;
  invitedByName: string | null;
  invitedByEmail: string | null;
}

/** Board counters shown in the switcher (`GET /boards`). */
export interface BoardCounters {
  cards: number;
  columns: number;
}

/** A `GET /boards` entry — boards the caller is a member of. */
export interface BoardSummary {
  id: string;
  title: string;
  /** Unix ms when the board is archived; omitted while active. */
  archivedAt?: number;
  counters: BoardCounters;
  /** The caller's role on this board — drives the ADMIN-only UI (TASK-29). */
  role: BoardRole;
}

/** Aggregate of `GET /boards/:id` — exactly the frontend `Board` model. */
export type BoardAggregate = Board;

/**
 * TASK-200.9 read model v1.
 *
 * `GET /boards/:id/summary` + `GET /boards/:id/cards` + `GET
 * /boards/:id/cards/:cardId` replace the full aggregate for the normal board
 * view. The legacy `GET /boards/:id` stays available for old clients,
 * admin/export and internal callers; a client that declares
 * `X-Janosik-Read-Model: v1` must ask for it explicitly with
 * `?projection=full`.
 */
export const BOARD_READ_MODEL_VERSION = "v1";

/** Request/response header carrying the read-model capability. */
export const BOARD_READ_MODEL_HEADER = "X-Janosik-Read-Model";

/** Default per-column first page / cursor page size. */
export const BOARD_CARD_PAGE_LIMIT_DEFAULT = 50;

/** Hard upper bound for one summary/page response (`limit`). */
export const BOARD_CARD_PAGE_LIMIT_MAX = 100;

/** Hard upper bound on ids in one batch-detail request. */
export const BOARD_CARD_DETAIL_BATCH_MAX = 50;

/**
 * One list-facing card: everything the board/table/calendar faces need, but
 * no description body, checklists or link rows. Counts stand in for the
 * detail-only content. `archived` cards use the same shape.
 */
export interface BoardCardSummaryDto {
  epicId?: string;
  id: string;
  /** Short human key (`JC-001`); absent until the backfill has run. */
  issueKey?: string;
  title: string;
  columnId: string;
  /** Stored ordering key within the column. */
  position: number;
  /** Card optimistic-concurrency version. */
  version: number;
  /** Stored description length; the text itself is never returned. */
  descriptionChars: number;
  checklistItemCount: number;
  checklistDoneCount: number;
  /** Live relations in both directions (the card-front link badge). */
  linkCount: number;
  /** A live, non-archived incoming `blocks` relation. */
  blocked: boolean;
  labelIds: string[];
  dueDate?: number;
  priority?: CardPriority;
  assigneeId?: string;
  claimedBy?: string;
  claimedByTokenId?: string;
  claimedBySessionId?: string;
  leaseUntil?: number;
  cover?: CardCover;
  createdAt: number;
  updatedAt: number;
  lastActorId?: string;
  attachmentCount?: number;
  archivedAt?: number;
  archivedFromColumnId?: string;
}

/** One column in the summary, including its complete ordered id list. */
export interface BoardReadColumnDto {
  id: string;
  title: string;
  /** Active (non-archived) cards in the column. */
  count: number;
  /** Archived cards whose stored column is this one. */
  archivedCount: number;
  wipLimit: number | null;
  accent?: CardCover;
  createdAt: number;
  /**
   * Every active card id in column order. The ids are cheap; the card
   * summaries themselves arrive as pages. This is what keeps DnD absolute
   * (a drop at the bottom of a 1 000-card column is not page-local) before
   * every summary is loaded.
   */
  cardIds: string[];
  /** First page of this column's cards. */
  cards: BoardCardSummaryDto[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Board metadata carried by the summary (everything except content). */
export interface BoardReadMetaDto {
  id: string;
  title: string;
  /** Reserved key prefix (`JC`); absent for a board without a registry. */
  cardKeyPrefix?: string;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  columnStyle?: Board["columnStyle"];
  workflow?: BoardWorkflow;
  workflowInvalid?: true;
  agentPolicy?: BoardAgentPolicy;
  agentsPausedAt?: number;
  agentsPausedBy?: string;
  agentsPauseReason?: string;
  /** The caller's role, so a summary read is self-sufficient. */
  role: BoardRole;
}

/**
 * `GET /boards/:id/summary?limit=` — the initial board view. It carries
 * columns with complete id order and counts, labels, archived ids and the
 * first page per column; never descriptions, checklists or links.
 */
export interface BoardReadSummaryDto {
  epics: EpicSummary[];
  board: BoardReadMetaDto;
  columns: BoardReadColumnDto[];
  labels: Label[];
  limits: { cardsPerColumn: number; columns: number };
  /** Complete ordered archived card ids. */
  archivedCardIds: string[];
  /** First page of archived cards, newest archived first. */
  archivedCards: BoardCardSummaryDto[];
  archivedNextCursor: string | null;
  firstPageLimit: number;
  /** Command sequence this snapshot reflects (`atSeq` is the same value). */
  seq: number;
  atSeq: number;
  /** Content revision (TASK-200.6); pages merge by seq + revision. */
  aggregateRevision: number;
  readModel: typeof BOARD_READ_MODEL_VERSION;
}

/**
 * `GET /boards/:id/cards?columnId=&cursor=&limit=` or
 * `?archived=1&cursor=&limit=` — one clipboard-sized page. The opaque cursor
 * is bound to the board + column/archived scope.
 */
export interface BoardCardPageDto {
  boardId: string;
  columnId: string | null;
  archived: boolean;
  cards: BoardCardSummaryDto[];
  nextCursor: string | null;
  hasMore: boolean;
  /** Total cards in this scope (active in column, or all archived). */
  total: number;
  seq: number;
  atSeq: number;
  aggregateRevision: number;
}

/**
 * `GET /boards/:id/cards/:cardId` — the only full-detail card read. `card`
 * is the frontend `Card` model, including description, checklists and links.
 */
export interface BoardCardDetailDto {
  boardId: string;
  columnId: string;
  card: Card;
  version: number;
  linkCount: number;
  blocked: boolean;
  /**
   * Incoming relation rows for this card. A summary-only board has no rows
   * for the source cards, so the detail read carries its own reverse side.
   */
  incomingLinks: IncomingCardLink[];
  seq: number;
  atSeq: number;
  aggregateRevision: number;
}

/**
 * `GET /boards/:id/epics/:epicId` — one epic with its description and live
 * progress. The summary deliberately omits epic descriptions (they are a
 * bounded read of their own); the detail modal loads this lazily.
 */
export interface BoardEpicDetailDto {
  boardId: string;
  epic: Epic;
  progress: EpicProgress;
  seq: number;
  atSeq: number;
  aggregateRevision: number;
}

/** `GET /boards/:id/cards?ids=…&detail=full` — bounded preimage batch. */
export interface BoardCardDetailsDto {
  boardId: string;
  cards: BoardCardDetailDto[];
  seq: number;
  atSeq: number;
  aggregateRevision: number;
}

/** Default number of ready cards returned by the ready/work endpoints. */
export const READY_WORK_LIMIT_DEFAULT = 30;

/** Hard upper bound on `limit` for the ready/work endpoints. */
export const READY_WORK_LIMIT_MAX = 100;

/**
 * Longest server-side hold of `GET /boards/:id/ready?wait=`, in ms. It bounds
 * one request, not a caller's whole wait: a client issues another request
 * until its own deadline passes (TASK-200.2).
 */
export const READY_WORK_WAIT_MAX_MS = 60_000;

/** Shortest single-board long-poll an MCP client asks the server to hold. */
export const READY_WORK_HOLD_MIN_MS = 25_000;

/** Longest single-board long-poll an MCP client asks the server to hold. */
export const READY_WORK_HOLD_MAX_MS = READY_WORK_WAIT_MAX_MS;

/** Shortest gap between cross-board ready snapshots in MCP. */
export const READY_WORK_CROSS_BOARD_MIN_MS = 15_000;

/** Longest gap between cross-board ready snapshots in MCP. */
export const READY_WORK_CROSS_BOARD_MAX_MS = 60_000;

/**
 * One card that is ready to pick up, as returned by
 * `GET /boards/:id/ready` and `GET /boards/ready` (TASK-200.2).
 *
 * This is a *summary*, not a board read: it carries no description body,
 * checklists, links, labels or comments. `descriptionChars` is the stored
 * description length (`Card.descriptionLength`), so the text itself is never
 * detoasted or returned. The stored length counts Unicode code points
 * (PostgreSQL `char_length`), one per emoji; the legacy full-board fallback
 * may report JavaScript UTF-16 length instead. `claimedBy` can be non-null
 * only when the lease has lapsed — a live claim is not ready.
 */
export interface ReadyCardDto {
  id: string;
  title: string;
  boardId: string;
  boardTitle: string;
  columnId: string;
  /** The board's first/work column title (MCP's former `column` field). */
  columnTitle: string;
  priority: CardPriority;
  claimedBy: string | null;
  leaseUntil: number | null;
  /** The card's optimistic-concurrency version. */
  version: number;
  /** Stored description length, 0 when unset; the text is never selected. */
  descriptionChars: number;
}

/**
 * `GET /boards/:id/ready?limit=&wait=&since=` — a bounded ready-work summary
 * for one board. `seq` is the board's command sequence at the moment of the
 * snapshot (`X-Board-Seq` carries the same value); a long-poll that times out
 * answers `204` with no body. An archived board answers `200` with
 * `archived: true` and no cards; VIEWERs may read it.
 */
export interface BoardReadyDto {
  boardId: string;
  boardTitle: string;
  archived: boolean;
  seq: number;
  limit: number;
  cards: ReadyCardDto[];
}

/** One accessible board in the cross-board ready snapshot. */
export interface ReadyBoardSummary {
  id: string;
  title: string;
  archived: boolean;
  seq: number;
}

/**
 * `GET /boards/ready?limit=` — a snapshot across every board the caller can
 * read, built with constant-size SQL (no per-board fan-out). Archived boards
 * are listed with `archived: true` and contribute no cards. This endpoint is
 * a snapshot only; long-poll one board with `/boards/:id/ready?wait=`.
 */
export interface BoardsReadyDto {
  boards: ReadyBoardSummary[];
  limit: number;
  cards: ReadyCardDto[];
}

/**
 * A non-command event type stored in `Activity` (§7.3): membership changes
 * and comments — everything a `BoardAction` cannot express (TASK-28).
 */
export const ACTIVITY_EVENT_TYPES = [
  "member_invited",
  "member_invite_accepted",
  "member_invite_declined",
  "member_role_changed",
  "member_expiry_changed",
  "member_removed",
  "member_left",
  "comment_added",
  "comment_deleted",
  "comment_updated",
  "comment_restored",
  "attachment_restored",
  // TASK-166 agent control / approvals / pause.
  "approval_requested",
  "approval_approved",
  "approval_rejected",
  "approval_cancelled",
  "approval_expired",
  "approval_consumed",
  "agent_session_started",
  "agent_session_ended",
  "agent_session_paused",
  "agent_session_resumed",
  "agents_paused",
  "agents_resumed",
  "agent_policy_changed",
  "run_reverted",
] as const;

export type ActivityEventType = (typeof ACTIVITY_EVENT_TYPES)[number];

/** Where a feed entry came from: the command log or an `Activity` row. */
export type ActivityFeedSource = "command" | "activity";

/**
 * One "from → to" line of a command's history diff (TASK-37). `field` names
 * the changed slot (`title`, `description`, `dueDate`, `column`, `label`,
 * `checklist`, `checklistItem`); values are display snapshots captured when
 * the command was applied, so a deleted label still renders its name.
 */
export interface ActivityChange {
  field: string;
  from: string | null;
  to: string | null;
}

/**
 * One entry of `GET /boards/:id/activity` or `GET /cards/:id/activity`
 * (§7.4). The feed merges the Command log with `Activity` rows by time; the
 * cursor is opaque and pages are newest-first.
 */
export interface ActivityFeedEntry {
  source: ActivityFeedSource;
  /** `commandId` for commands, `Activity.id` otherwise. */
  id: string;
  /** Command `seq` — present on command entries (the composite tie-break). */
  seq?: number;
  /** Creation time, Unix ms — the primary sort key. */
  at: number;
  /** `BoardAction.type` or `Activity.type`. */
  type: string;
  /** Who caused the entry (real user id). */
  actorId: string;
  /**
   * Display identity snapshotted from `User` at read time (TASK-177.2).
   * Optional: legacy/agent rows may lack it; `actorEmail` also falls back to
   * the membership `details.email` so a leaver still renders with a name.
   */
  actorName?: string;
  actorEmail?: string;
  /**
   * Whether a person or an agent caused the entry (TASK-157). Omitted on
   * legacy rows — treat as `"human"`.
   */
  actorType?: ActorType;
  /** TASK-166 attribution: the PAT, session and run behind the entry. */
  apiTokenId?: string;
  agentSessionId?: string;
  runId?: string | null;
  /** Token-name snapshot at write time. */
  agentName?: string;
  /** Command entries: the single card the command touched, when unambiguous. */
  cardId?: string;
  /**
   * TASK-185.2: the comment a `comment_*` entry refers to. Allowed metadata
   * only — the text-bearing `changes` projection stays separate, and `detail`
   * is never a comment id on this feed.
   */
  commentId?: string;
  /** `Activity.details` snapshot (member email/role, comment text, …). */
  details?: Record<string, unknown> | null;
  /** Write-time snapshot for the sentence (label, item text, comment id). */
  detail?: string;
  /** Before → after lines captured at write time (TASK-37): commands freeze
   *  the display snapshot at apply time; comment rows expose only the
   *  protected text projection (snapshot/diff) allowed by TASK-185.2. */
  changes?: ActivityChange[];
}

/** A page of an activity feed, newest-first (`nextCursor: null` = end). */
export interface ActivityFeedPage {
  items: ActivityFeedEntry[];
  nextCursor: string | null;
}

/**
 * TASK-166 agent sessions: the board-scoped work context of one PAT
 * (`start`/`heartbeat`/`end`). A session is not an account and grants no
 * rights beyond the token that owns it.
 */
export const AGENT_SESSION_STATUSES = [
  "active",
  "idle",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
] as const;

export type AgentSessionStatus = (typeof AGENT_SESSION_STATUSES)[number];

/** A session whose heartbeat is older than this is reported as `stale`. */
export const AGENT_SESSION_STALE_MS = 5 * 60 * 1000;

/** Body of `POST /boards/:id/agent-sessions`. */
export interface CreateAgentSessionRequest {
  name?: string;
  clientName?: string;
  model?: string;
}

/** Body of `POST /boards/:id/agent-sessions/:sessionId/heartbeat`. */
export interface AgentSessionHeartbeatRequest {
  status?: Exclude<AgentSessionStatus, "completed" | "failed" | "cancelled">;
  currentCardId?: string | null;
  summary?: string;
}

/** Body of `POST /boards/:id/agent-sessions/:sessionId/end`. */
export interface EndAgentSessionRequest {
  status?: "completed" | "failed" | "cancelled";
  summary?: string;
}

/** One agent session (`GET` list/detail and the start/heartbeat/end replies). */
export interface AgentSessionDto {
  id: string;
  userId: string;
  apiTokenId: string;
  /** Token display name for board attribution; null when not disclosed. */
  tokenName?: string | null;
  boardId: string;
  name: string | null;
  clientName: string | null;
  model: string | null;
  status: AgentSessionStatus;
  currentCardId: string | null;
  /** Member-facing context for the current card, when it still exists. */
  cardIssueKey?: string;
  cardTitle?: string | null;
  currentRunId: string | null;
  startedAt: number;
  lastHeartbeatAt: number;
  /** Computed: no heartbeat for `AGENT_SESSION_STALE_MS` and not terminal. */
  stale: boolean;
  paused: boolean;
  pausedAt: number | null;
  pausedBy: string | null;
  pausedReason: string | null;
  pauseScope: "board" | "token" | "session" | null;
  endedAt: number | null;
  endReason: string | null;
  summary: string | null;
}

/**
 * The pause state of one level (TASK-166.3).
 */
export interface AgentPauseStateDto {
  scope: "board" | "token" | "session";
  paused: boolean;
  pausedAt: number | null;
  pausedBy: string | null;
  reason: string | null;
}

/** `POST /boards/:id/agents/pause|resume` response. */
export interface BoardAgentPauseDto extends AgentPauseStateDto {
  scope: "board";
  boardId: string;
}

/**
 * `POST /agents/pause-all|resume-all` response. `affected` is the number of
 * live tokens whose `stopAllPausedAt` stamp changed in this call.
 */
export interface AgentStopAllPauseDto {
  paused: boolean;
  pausedAt: number | null;
  pausedBy: string | null;
  affected: number;
}

/**
 * `GET /boards/:id/agent-policy` (TASK-166.15). `policy: null` means the safe
 * defaults are stored; `effective` always carries the policy the server will
 * apply. `version` is the CAS token for the next PATCH, and the pause fields
 * are operational state (never exported).
 */
export interface BoardAgentPolicyStateDto {
  policy: BoardAgentPolicy | null;
  effective: BoardAgentPolicy;
  version: number;
  paused: boolean;
  pausedAt: number | null;
  pausedBy: string | null;
  pauseReason: string | null;
  /**
   * Who last saved the policy and when, from the latest
   * `agent_policy_changed` Activity row. `null` on a board that has never
   * saved a policy and still uses the safe defaults.
   */
  lastSavedBy: string | null;
  lastSavedAt: number | null;
}

/**
 * Body of `PATCH /boards/:id/agent-policy` (TASK-166.15). Session-only board
 * ADMIN; `policy: null` restores the defaults. A stale `version` gets
 * `409 version_conflict` with `details.currentVersion`, and the version
 * increments on every successful PATCH.
 */
export interface UpdateBoardAgentPolicyRequest {
  policy: BoardAgentPolicy | null;
  version: number;
}

/** Where a board search query matched a card (TASK-157, TASK-177.13). */
export type BoardSearchMatchKind =
  "title" | "issueKey" | "description" | "checklist" | "comment" | "attachment";

/**
 * One reason a card appeared in a board search. A card can appear once per
 * kind; comments and attachments carry their own row id so the UI can open
 * the exact entry, and description/checklist/comment/attachment matches
 * carry a short snippet. A title-only match omits `text`.
 */
export interface BoardSearchMatch {
  cardId: string;
  matchIn: BoardSearchMatchKind;
  /** Display fields on title and exact-key matches, without loading the card. */
  cardTitle?: string;
  issueKey?: string;
  /** Short snippet for description/checklist/comment/attachment matches. */
  text?: string;
  commentId?: string;
  attachmentId?: string;
}

/**
 * `GET /boards/:id/search?q=` (TASK-157, D11) — cards whose title,
 * description, a checklist item, a comment or a visible attachment file name
 * contains the query. `cardIds` is complete and remains the compact
 * MCP-facing projection; `matches` explains why each id is present and lets
 * the UI deep-link to the matched comment/attachment. The match list is
 * deduped per card/kind and capped at 200; `includeMatches=0` returns
 * `matches: []` while keeping `cardIds` complete.
 */
export interface BoardCardSearchResult {
  cardIds: string[];
  matches: BoardSearchMatch[];
  /** Distinct card/kind matches before the bounded detail list. */
  matchesTotal: number;
  /** Whether `matchesTotal` exceeds the returned `matches`. */
  matchesTruncated: boolean;
}

/** Bounded card faces for an MCP search. No documents or match snippets. */
export interface BoardCardLookupQuery {
  query?: string;
  cardId?: string;
  issueKey?: string;
  labelId?: string;
  priority?: CardPriority;
  assigneeId?: string;
  includeArchived: boolean;
  includeDescription: boolean;
  limit: number;
}

export interface BoardCardLookupHit {
  id: string;
  issueKey?: string;
  title: string;
  boardId: string;
  boardTitle: string;
  column: string;
  priority: CardPriority;
  assigneeId: string | null;
  dueDate: number | null;
  archived: boolean;
  description?: string | null;
  descriptionChars?: number;
}
interface WorkspaceSearchMatchBase {
  boardId: string;
  boardTitle: string;
  cardId: string;
  cardTitle: string;
  /** Short snippet around the matched comment, file name, description or checklist item. */
  text?: string;
}

/** A comment hit from `GET /boards/search?q=` (TASK-177.13). */
export interface WorkspaceCommentSearchMatch extends WorkspaceSearchMatchBase {
  matchIn: "comment";
  commentId: string;
}

/** An attachment file-name hit from `GET /boards/search?q=`. */
export interface WorkspaceAttachmentSearchMatch extends WorkspaceSearchMatchBase {
  matchIn: "attachment";
  attachmentId: string;
}

/**
 * A card-description hit from `GET /boards/search?q=` (TASK-200.9). The read
 * model no longer ships description bodies, so the workspace palette cannot
 * match them locally.
 */
export interface WorkspaceDescriptionSearchMatch extends WorkspaceSearchMatchBase {
  matchIn: "description";
  /** Snippet around the matched description text. */
  text: string;
}

/** A checklist-item hit from `GET /boards/search?q=` (TASK-200.9). */
export interface WorkspaceChecklistSearchMatch extends WorkspaceSearchMatchBase {
  matchIn: "checklist";
  /** Snippet around the matched item text. */
  text: string;
}

/**
 * An exact `issueKey` hit from `GET /boards/search?q=`. Keys are stored on
 * the list-facing model, but a read-model client may not have loaded the page
 * that holds the card; the server answers with enough identity to render the
 * palette row without hydrating the board.
 */
export interface WorkspaceIssueKeySearchMatch extends WorkspaceSearchMatchBase {
  matchIn: "issueKey";
  issueKey: string;
  columnId: string | null;
  columnTitle: string | null;
  cardArchived: boolean;
  boardArchived: boolean;
}

/**
 * One cross-board content hit. Comment, attachment, description and checklist
 * text live outside the list-facing read model, so the server matches them in
 * one request; titles and labels stay local.
 */
export type WorkspaceSearchMatch =
  | WorkspaceCommentSearchMatch
  | WorkspaceAttachmentSearchMatch
  | WorkspaceDescriptionSearchMatch
  | WorkspaceChecklistSearchMatch
  | WorkspaceIssueKeySearchMatch;

export interface WorkspaceEpicKeyMatch {
  id: string;
  issueNumber: number;
  title: string;
  boardId: string;
  boardTitle: string;
}

interface WorkspaceReferenceBase {
  id: string;
  title: string;
  boardId: string;
  boardTitle: string;
}

export type WorkspaceReferenceMatch = WorkspaceReferenceBase &
  ({ kind: "card"; issueKey?: string } | { kind: "epic"; issueNumber: number });

/** `GET /boards/search?q=` — bounded to live memberships (TASK-177.13). */
export interface WorkspaceSearchResult {
  /** Newest first, deduped per board/card/kind, capped at 200. */
  matches: WorkspaceSearchMatch[];
  epicKeyMatches?: WorkspaceEpicKeyMatch[];
  /** Identity matches returned when references=1. */
  referenceMatches?: WorkspaceReferenceMatch[];
  /** Distinct board/card/kind matches before the cap. */
  total: number;
  /** Whether `total` exceeds the returned `matches`. */
  truncated: boolean;
}

/**
 * Body of `PATCH /comments/:commentId` (TASK-176.2, TASK-177.11). Author-only.
 * Both fields are optional, but at least one must be present: `text` replaces
 * the body, `kind` changes the structured type. An omitted field stays as it
 * was, and an empty body is a `400`.
 */
export interface UpdateCommentRequest {
  text?: string;
  kind?: CommentKind;
}

/** A card comment (plain text, TASK-28; UI in TASK-37). */
export interface CommentDto {
  id: string;
  cardId: string;
  authorId: string;
  /**
   * Author display identity (TASK-177.2), joined from `User` on read. Lets a
   * comment keep its author's name after that person leaves the board; the
   * member roster alone would render them as `?`.
   */
  authorName?: string | null;
  authorEmail?: string | null;
  text: string;
  /**
   * Structured kind (TASK-157, D10) — `note` by default, or one of the swarm
   * vocabulary values (`status`, `question`, `blocker`, `evidence`,
   * `handoff`). Lets a reader filter ("only blockers") without parsing text.
   */
  kind: CommentKind;
  /** TASK-166: `agent` when a PAT wrote the comment, otherwise `human`. */
  actorType: ActorType;
  /** TASK-166 attribution; absent on public shares and legacy rows. */
  apiTokenId?: string | null;
  agentSessionId?: string | null;
  agentName?: string | null;
  /**
   * TASK-177.12 — user ids carried by explicit `https://janosik.invalid/mention/<userId>` links in
   * `text`, in first-mention order. The backend validates every id against
   * the board's active roster at write time; a bare `@name` is not a mention.
   */
  mentionedUserIds?: string[];
  /** Unix ms. */
  createdAt: number;
  /**
   * Unix ms of the last author text edit (TASK-176.2, TASK-185.1); absent =
   * never edited, or only the structured kind changed.
   */
  editedAt?: number;
}

/** A page of `GET /cards/:id/comments`, newest-first. */
export interface CommentPage {
  items: CommentDto[];
  nextCursor: string | null;
}

/** Why a saved comment edit exists (TASK-185.1). */
export type CommentRevisionCause =
  "author_edit" | "attachment_deleted" | "system";

/**
 * Why a comment's edit history is incomplete (TASK-185.1, §3.1). The severity
 * order is `writer_gap` → `gdpr_erase` → `revision_limit` → `legacy_cutover`.
 */
export type CommentHistoryIncompleteReason =
  "legacy_cutover" | "revision_limit" | "gdpr_erase" | "writer_gap";

/**
 * One immutable text-edit snapshot from `GET /comments/:commentId/revisions`
 * (TASK-185.3). Token and session identifiers stay server-side: only the
 * current public display name of the editor crosses the boundary.
 */
export interface CommentRevisionDto {
  id: string;
  revisionNumber: number;
  /** Unix ms. */
  createdAt: number;
  editorId: string | null;
  /** Current public `displayName`; `null` for an absent or unnamed editor. */
  editorName: string | null;
  actorType: ActorType;
  agentName: string | null;
  cause: CommentRevisionCause;
  beforeText: string;
  afterText: string;
}

/**
 * A page of comment revisions, newest revision first. The incomplete-history
 * fields describe the live comment and are present on every page, including
 * an empty one.
 */
export interface CommentRevisionPage {
  items: CommentRevisionDto[];
  nextCursor: string | null;
  historyIncomplete: boolean;
  historyIncompleteReason: CommentHistoryIncompleteReason | null;
}

/** Lifecycle of the TASK-50 video transcode ("ужиматор"): video uploads
 * re-encode to a compact H.264 MP4 in a background job — `none` for
 * non-videos, `pending` while queued/running, `done` once `content`
 * serves the MP4, `failed` keeps the playable original. */
export type AttachmentTranscodeStatus = "none" | "pending" | "done" | "failed";

/** One card file attachment (TASK-47) — metadata only; the blob streams
 * from `GET /attachments/:id/content` to board members. */
export interface AttachmentDto {
  id: string;
  cardId: string;
  /** Original client-side file name (untrusted — never a path). */
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedById: string;
  /** TASK-166 attribution for the "own upload" rule; null on legacy rows. */
  uploadedByTokenId?: string | null;
  uploadedBySessionId?: string | null;
  /** Unix ms. */
  createdAt: number;
  /** TASK-50 video transcode state; `none` for non-video files. */
  transcodeStatus: AttachmentTranscodeStatus;
  /** TASK-70: an ffmpeg-made image thumbnail is available. */
  hasThumbnail: boolean;
  /** TASK-70: a video poster frame is available. */
  hasPoster: boolean;
}

/**
 * JSON envelope shared with the UI file format (§7.4): body of
 * `POST /boards/import` and payload of `GET /boards/:id/export`.
 */
export type BoardEnvelope = BoardExportFile;

/** TASK-166: `POST /boards/import?dryRun=1` preview — writes nothing. */
export interface BoardImportPreviewDto {
  epics: number;
  boards: number;
  cards: number;
  columns: number;
  labels: number;
  /** True when the operator cap would accept this envelope right now. */
  withinLimit: boolean;
}

/**
 * TASK-177.7: soft-deleted board content that a board ADMIN/MEMBER can still
 * restore. Cards and columns return through the command log; comments and
 * attachments are restored in place because they live outside it.
 */
export const DELETED_ITEM_TYPES = [
  "cards",
  "columns",
  "comments",
  "attachments",
] as const;

export type DeletedItemType = (typeof DELETED_ITEM_TYPES)[number];

/** One row of `GET /boards/:id/deleted` (TASK-177.7). */
export interface DeletedBoardItemDto {
  type: DeletedItemType;
  id: string;
  /** Card/column title, comment excerpt or attachment file name. */
  title: string;
  /** Unix ms when the item was soft-deleted. */
  deletedAt: number;
  /** Unix ms after which the purge sweep may remove it for good. */
  purgeAt: number;
  /** Cards name their column; comments/attachments name their card. */
  columnTitle?: string;
  cardId?: string;
  cardTitle?: string;
  /** Comments keep the author's display name for the row. */
  authorName?: string | null;
  /** Attachments only. */
  sizeBytes?: number;
}

/** `GET /boards/:id/deleted` body (TASK-177.7). */
export interface DeletedBoardItemsDto {
  /** Operator retention window, in days. */
  retentionDays: number;
  /** Maximum rows returned by this page, for honest truncation copy. */
  limit: number;
  /** Newest deletion first; capped so the dialog stays bounded. */
  items: DeletedBoardItemDto[];
  /** True when older rows fall outside the returned page. */
  truncated: boolean;
}

export type WorkspaceDeletedBoardDto = Omit<DeletedBoardItemDto, "type"> & {
  type: "boards";
  revision: number;
  restorable: boolean;
};

export type WorkspaceDeletedBoardsDto = Omit<DeletedBoardItemsDto, "items"> & {
  items: WorkspaceDeletedBoardDto[];
};

/** Public user projection returned by the auth endpoints (§7.4, TASK-24). */
export interface AuthUserDto {
  id: string;
  email: string;
  displayName: string | null;
  /** Chosen avatar color (TASK-36.1); `null` → the id-hash default. */
  avatarColor: UserAvatarColor | null;
  /** Stored avatar image name (TASK-47); `null` → render the initials. */
  avatarPath: string | null;
  /**
   * Opt-out of scheduled digests/reminders (TASK-153): the documented
   * account setting is now reachable through `PATCH /users/me`.
   */
  notifyDigest?: boolean;
  /**
   * TASK-166.9 opt-out of immediate attention e-mails. Omitted means on; the
   * in-app attention inbox is unaffected.
   */
  notifyAttention?: boolean;
  /**
   * INBOX-08 opt-out of mention e-mails only. Omitted means on; the in-app
   * mention row is always written and operational letters keep using
   * `notifyAttention`.
   */
  notifyMentions?: boolean;
  /**
   * Canonical language of the interface, announcement banner and email.
   * Omitted for accounts created before localization; the client adopts its
   * current language once, and the server treats "not chosen" as English for
   * email while the banner uses the requested/Accept-Language locale.
   */
  locale?: AnnouncementLocale;
  /** Unix ms of account creation — "member since" in the account panel. */
  createdAt: number;
  /**
   * Unix ms of the email confirmation (TASK-53); `null` (or absent, in test
   * doubles) → the address is not confirmed yet and the app shows the
   * verification gate.
   */
  emailVerifiedAt?: number | null;
  /**
   * `GET /auth/me` only: the master who minted the access token this request
   * used (its `imp` claim), or `null` for a normal session or an API key.
   * Lets the app confirm server-side that a hash-delivered token really is a
   * support session before adopting it.
   */
  impersonatedBy?: string | null;
  /**
   * TASK-166: whether this account has a local password. `false` means an
   * OAuth-only account; the account panel uses it to choose the deletion
   * proof instead of guessing from the login method.
   */
  hasPassword?: boolean;
  /**
   * `GET /auth/me` only: which proof `DELETE /users/me` expects.
   */
  deletionMethod?: "password" | "email_code";
  /**
   * `GET /auth/me` only (TASK-166): how the browser session authenticated.
   * Kept for diagnostics; deletion uses `hasPassword`/`deletionMethod`.
   */
  authMethod?: "password" | "oauth";
}

/**
 * Body of register/login/refresh: `{ accessToken, user }` — the refresh
 * token never appears in the body, it rides the httpOnly cookie (§7.0).
 */
export interface AuthResponseDto {
  accessToken: string;
  user: AuthUserDto;
}

export interface RegistrationChallengeResponse {
  status: "check_email";
}

export interface RegistrationConfirmedResponse {
  status: "verified";
}

/**
 * `GET /auth/me`: the user projection plus the optional token identity
 * (TASK-166) and impersonation marker. A browser session gets `token: null`.
 */
export interface ServerInfoDto {
  version: string;
  apiVersion: string;
}

export interface AuthMeResponseDto extends AuthUserDto {
  impersonatedBy: string | null;
  token: ApiTokenIdentityDto | null;
  session: AgentSessionDto | null;
  server?: ServerInfoDto;
}

/**
 * OAuth login (TASK-54). The backend speaks the authorization-code flow of
 * each provider; the ids are stable wire values shared by the admin
 * settings API, so the provider list lives here next to the auth DTOs.
 */
export const OAUTH_PROVIDER_IDS = ["google", "yandex"] as const;

/** Every provider id the OAuth endpoints and admin settings accept. */
export type OAuthProviderId = (typeof OAUTH_PROVIDER_IDS)[number];

/** One login button on the sign-in screen (only enabled providers appear). */
export interface OAuthProviderDto {
  id: OAuthProviderId;
  /** Human-readable button label ("Google", "Яндекс"). */
  label: string;
}

/** Body of `GET /auth/oauth/providers`. */
export interface AuthOAuthProvidersResponse {
  providers: OAuthProviderDto[];
}

/**
 * Body of `GET /auth/config` (TASK-38a) — the sign-in screen reads it before
 * a session exists, to decide whether to offer registration.
 */
export interface AuthConfigResponse {
  /** Hosted opt-in. The standalone registration contract is unchanged. */
  registrationFlow?: "email-first";
  /** False when the operator closed sign-up (env or the master panel). */
  allowRegistration: boolean;
  /** False when public read-only board links are disabled. */
  allowPublicShares: boolean;
  /** Optional HTTPS root for external documentation, including its path prefix. */
  docsBaseUrl: string | null;
  /**
   * TASK-166 runtime limits. `boards: null` means unlimited (the default in
   * server mode); a positive number is an operator safety cap. `importBytes`
   * is the board-import envelope cap.
   */
  limits: {
    boards: number | null;
    importBytes: number;
  };
}

/**
 * TASK-166 self-service data export (`POST /users/me/export`). The bundle is
 * built by the existing `DataExport` queue and downloaded through a TTL link.
 */
/** Lifecycle states of a self-service account export. */
export const USER_DATA_EXPORT_STATUSES = [
  "pending",
  "ready",
  "failed",
  "expired",
] as const;

export type UserDataExportStatus = (typeof USER_DATA_EXPORT_STATUSES)[number];

export interface UserDataExportDto {
  id: string;
  /**
   * `expired` means the seven-day artifact lifetime passed: there is nothing
   * left to download, so the client offers a new copy instead.
   */
  status: UserDataExportStatus;
  /** Unix ms. */
  createdAt: number;
  /** Unix ms; the artifact is deleted at this point. */
  expiresAt: number;
  sizeBytes: number | null;
  error: string | null;
}

/** `POST /users/me/delete/request-code` — OAuth-only accounts. */
export interface RequestAccountDeletionCodeRequest {
  /**
   * An access token issued by OAuth login no more than 10 minutes ago. The
   * server checks the signature, `sub`, `iat` and the `authMethod` claim.
   */
  oauthProof?: string;
}

/** `POST /users/me/delete/request-code` response. */
export interface RequestAccountDeletionCodeResponse {
  expiresAt: number;
  queued: boolean;
}

/**
 * `DELETE /users/me` — session-only. A password account sends its current
 * password; an OAuth-only account sends `oauthProof` plus the `emailCode`.
 */
export interface DeleteAccountRequest {
  password?: string;
  oauthProof?: string;
  emailCode?: string;
  /** Must equal the account email (case-insensitive) — a typed confirmation. */
  confirmEmail: string;
}

/** `DELETE /users/me` response: the account is disabled now, purged later. */
export interface DeleteAccountResponse {
  status: "scheduled";
  /** Unix ms — seven days after the request. */
  deleteAfter: number;
}

/** Body of `PATCH /users/me` (TASK-36.1): only changed fields are sent. */
export interface UpdateProfileRequest {
  /** `null` clears the name (the UI then falls back to the email). */
  displayName?: string | null;
  /** `null` restores the id-hash default color. */
  avatarColor?: UserAvatarColor | null;
  /** Opt out of scheduled digests/reminders (TASK-153). */
  notifyDigest?: boolean;
  /** Opt out of immediate attention e-mails (TASK-166.9). */
  notifyAttention?: boolean;
  /** Opt out of mention e-mails only (INBOX-08). */
  notifyMentions?: boolean;
  /** Canonical language for the UI, announcements and email. */
  locale?: AnnouncementLocale | null;
}

/** Body of `POST /auth/password` (TASK-36.1). */
export interface ChangePasswordRequest {
  /** Required for an account that already has a password. */
  currentPassword?: string;
  /** OAuth-only accounts prove the operation with a fresh OAuth token. */
  oauthProof?: string;
  newPassword: string;
}

/**
 * TASK-166 capability preset. A preset never raises the board role; `readOnly`
 * still yields an effective `observer`.
 */
export const SCOPE_PRESETS = [
  "observer",
  "worker",
  "reviewer",
  "admin",
] as const;

export type ScopePreset = (typeof SCOPE_PRESETS)[number];

/**
 * A personal API token as listed by `GET /users/me/tokens` (TASK-36.1).
 * The plaintext is never returned again after creation.
 */
export interface UserTokenDto {
  id: string;
  name: string;
  /** Unix ms. */
  createdAt: number;
  /** Unix ms of the last authenticated request; `null` until first use. */
  lastUsedAt: number | null;
  /** Unix ms expiry; `null` = never expires. */
  expiresAt: number | null;
  /** Unix ms revoke time; `null` while active/expired. */
  revokedAt: number | null;
  /**
   * Board the token is scoped to (TASK-157); `null` = every board its owner
   * can access.
   */
  boardId: string | null;
  /** When true the token may only read (TASK-157). */
  readOnly: boolean;
  /** Weighted units per minute this token may spend; `null` = no per-token limit. */
  rateLimitPerMinute: number | null;
  /** TASK-166 capability preset; `readOnly` still wins when true. */
  scopePreset: ScopePreset;
  /** TASK-166 trusted-CI escape hatch (explicit, never a preset). */
  trustedCi: boolean;
  journalRead?: boolean;
  /** Unix ms of an individual pause; `null` when not individually paused. */
  individualPausedAt: number | null;
  individualPausedBy: string | null;
  individualPausedReason: string | null;
  /** Unix ms of the bulk "stop all" pause; `null` when not paused that way. */
  stopAllPausedAt: number | null;
  stopAllPausedBy: string | null;
  /** True while either pause source is active. */
  paused: boolean;
  /** `observer` when `readOnly`, otherwise `scopePreset` (not authorization). */
  effectiveTokenScope: ScopePreset;
}

/**
 * The token half of the identity surface (`GET /auth/me` for a PAT and
 * `janosik_whoami`). It exposes no secret and no token hash.
 */
export interface ApiTokenIdentityDto {
  id: string;
  name: string;
  scopePreset: ScopePreset;
  trustedCi: boolean;
  journalRead?: boolean;
  effectiveTokenScope: ScopePreset;
  boardId: string | null;
  readOnly: boolean;
  rateLimitPerMinute: number | null;
  individualPausedAt: number | null;
  stopAllPausedAt: number | null;
  paused: boolean;
}

/** Body of `POST /users/me/tokens` (TASK-36.1). */
export interface CreateUserTokenRequest {
  name: string;
  /** ISO-8601 expiry; omitted/`null` = never expires. Must be in the future. */
  expiresAt?: string | null;
  /** Scope to one board (TASK-157); omitted/`null` = every board. */
  boardId?: string | null;
  /** Read-only token (TASK-157); omitted = read/write. */
  readOnly?: boolean;
  /** Per-token weighted-unit limit per minute (TASK-157); omitted/`null` = none. */
  rateLimitPerMinute?: number | null;
  /** TASK-166 preset; defaults to `worker`. */
  scopePreset?: ScopePreset;
  /** TASK-166 trusted CI; defaults to `false`, session JWT only. */
  trustedCi?: boolean;
}

/** Response of `POST /users/me/tokens`: the plaintext appears exactly once. */
export interface CreateUserTokenResponse {
  token: string;
  apiToken: UserTokenDto;
}

/**
 * Body of `PATCH /users/me/tokens/:id` (TASK-166.15). Session-only owner
 * edit: omitted fields keep their value, `null` clears the board scope or
 * the per-token rate limit. The secret is never accepted or returned.
 */
export interface UpdateUserTokenRequest {
  name?: string;
  /** `null` = every board; omitted = keep the current scope. */
  boardId?: string | null;
  /** `null` = no per-token budget; omitted = keep the current value. */
  rateLimitPerMinute?: number | null;
  readOnly?: boolean;
  scopePreset?: ScopePreset;
  trustedCi?: boolean;
  journalRead?: boolean;
}

/* ------------------------------------------------------------------ *
 * TASK-166.5 — approval & handoff API
 * ------------------------------------------------------------------ */

export const APPROVAL_KINDS = ["destructive", "done", "custom"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
  "consumed",
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const APPROVAL_RISKS = ["low", "medium", "high"] as const;
export type ApprovalRisk = (typeof APPROVAL_RISKS)[number];

/** Lifecycle operations a plan may carry instead of commands (§6.7). */
export const APPROVAL_OPERATIONS = [
  "board.delete",
  "member.invite",
  "member.update",
  "member.remove",
  "share.create",
  "share.update",
  "share.revoke",
  "share.delete",
  "attachment.delete",
] as const;
export type ApprovalOperationName = (typeof APPROVAL_OPERATIONS)[number];

/**
 * One command in an approval plan. `action.at` is deliberately absent: the
 * server clock is not part of the intent or the `planHash`.
 */
export interface ApprovalPlanCommand {
  commandId: string;
  action: Record<string, unknown> & { type: string };
  ifMatch?: number;
  ifMatchVersions?: Record<string, number>;
}

/** One lifecycle operation in an approval plan. */
export interface ApprovalPlanOperation {
  op: ApprovalOperationName;
  target: Record<string, unknown>;
  body: Record<string, unknown>;
}

/** The exact executable plan an approval authorizes (§6.7). */
export interface ApprovalPlan {
  schemaVersion: 1;
  boardId: string;
  commands?: ApprovalPlanCommand[];
  operations?: ApprovalPlanOperation[];
}

/** Body of `POST /boards/:id/approvals` (PAT only). */
export interface CreateApprovalRequest {
  kind: ApprovalKind;
  cardId?: string;
  /** Requested lifetime; the server clamps it to the board policy and 5 min. */
  ttlMinutes?: number;
  plan: ApprovalPlan;
}

/** Body of `POST /boards/:id/approvals/:approvalId/decision` (session only). */
export interface ApprovalDecisionRequest {
  decision: "approve" | "reject";
  planHash: string;
  comment?: string;
}

/**
 * Live counts of the comments and non-inline attachments that a
 * `DELETE_CARD` plan would remove with the card. Computed from current rows,
 * never stored as a snapshot: a list read batches by card, a detail read
 * counts one card. Absent for every other action and for an unknown card.
 */
export interface ApprovalImpactDto {
  comments: number;
  attachments: number;
}

/**
 * One `ApprovalRequest` row. `plan` is present on a detail read for a board
 * ADMIN or the requesting token; the list omits it to keep pages small.
 * `impact` is present when the action is `DELETE_CARD` and `cardId` is
 * known; its counts can be zero when the card was already deleted.
 */
export interface ApprovalRequestDto {
  id: string;
  boardId: string;
  cardId: string | null;
  requestedBy: string;
  requestedByTokenId: string;
  agentSessionId: string | null;
  kind: ApprovalKind;
  actionType: string;
  summary: string;
  risk: ApprovalRisk;
  planHash: string;
  status: ApprovalStatus;
  expiresAt: number;
  decidedBy: string | null;
  decidedAt: number | null;
  decisionComment: string | null;
  runId: string | null;
  consumedAt: number | null;
  createdAt: number;
  plan?: ApprovalPlan;
  impact?: ApprovalImpactDto;
  cardIssueKey?: string;
}

/** `GET /boards/:id/approvals` filters. */
export interface ApprovalListQuery {
  status?: ApprovalStatus;
  kind?: ApprovalKind;
  cardId?: string;
  limit?: number;
}

/* ------------------------------------------------------------------ *
 * TASK-166.7 — run grouping & rollback
 * ------------------------------------------------------------------ */

export const AGENT_RUN_KINDS = ["batch", "plan", "single", "revert"] as const;
export type AgentRunKind = (typeof AGENT_RUN_KINDS)[number];

/**
 * L37: a run has only the two states a committed transaction can produce.
 * Failed batches/plans roll back and never create a run; the old `failed`
 * status had no writer. TASK-180.5 re-checks the public contract.
 */
export const AGENT_RUN_STATUSES = ["applied", "reverted"] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

/**
 * One `AgentRun` — the unit of audit and rollback (§6.6, TASK-166.7). A run
 * belongs to exactly one board; `clientRunId` is the optional idempotency key
 * scoped to that board. `firstSeq`/`lastSeq` are the `Command.seq` range.
 */
export interface AgentRunCommandSummary {
  /** Distinct action types in command order. */
  actionTypes: string[];
  /** First human title carried by a command (add/update), if any. */
  title: string | null;
}

export interface AgentRunDto {
  id: string;
  boardId: string;
  apiTokenId: string | null;
  /** Token display name for board attribution; null when not disclosed. */
  tokenName?: string | null;
  agentSessionId: string | null;
  /** Session display name for the run→session link. */
  sessionName?: string | null;
  actorId: string;
  /** Board actor display name when the caller can see the roster. */
  actorName?: string | null;
  kind: AgentRunKind;
  status: AgentRunStatus;
  clientRunId: string | null;
  planHash: string | null;
  approvalId: string | null;
  commandCount: number;
  firstSeq: number | null;
  lastSeq: number | null;
  revertsRunId: string | null;
  createdAt: number;
  appliedAt: number;
  revertedAt: number | null;
  /** Additive read-only hint for the list title; absent on legacy rows. */
  commandSummary?: AgentRunCommandSummary;
}

/** `GET /boards/:id/runs` returns summaries: no commands or preimages. */
export type RunSummaryDto = AgentRunDto;

/**
 * `GET /boards/:id/runs/:runId`. `preimages` are present for a board ADMIN
 * browser session only; an API token (even its owner is a board ADMIN) gets
 * the run, its commands and attribution without the before-state snapshots
 * (§7.2/§11.3).
 */
export interface RunDetailDto {
  run: AgentRunDto;
  commands: CommandDeltaEntry[];
  preimages: Record<string, unknown>;
}

/**
 * One reason a run cannot be reverted as it stands. `expectedVersion` is the
 * `postVersion` recorded when the run applied; `currentVersion` is what the
 * entity has now.
 */
export interface RevertConflictDto {
  touch: string;
  expectedVersion: number;
  currentVersion: number;
  reason: string;
}

/** Body of `POST /boards/:id/runs/:runId/revert` and `…/revert/preview`. */
export interface RevertRunRequest {
  /** Preview only; the server writes nothing. Defaults to `false`. */
  dryRun?: boolean;
  /** Idempotency key for a real revert (required when `dryRun` is false). */
  commandId?: string;
}

/**
 * `POST …/runs/:runId/revert` with `{ dryRun: true }`. `diff` is present for
 * a board ADMIN browser session only; an observer gets conflicts without
 * snapshots.
 */
export interface RevertPreviewDto {
  dryRun: true;
  run: RunSummaryDto;
  conflicts: RevertConflictDto[];
  canRevert: boolean;
  diff?: Record<string, unknown>;
}

/** `GET /boards/:id/runs` filters. */
export interface RunListQuery {
  status?: AgentRunStatus;
  kind?: AgentRunKind;
  apiTokenId?: string;
  agentSessionId?: string;
  clientRunId?: string;
  /** Unix ms lower bound on `createdAt` (inclusive). */
  from?: number;
  /** Unix ms upper bound on `createdAt` (inclusive). */
  to?: number;
  limit?: number;
  /** Run id to page after (older rows). */
  cursor?: string;
}

/* ------------------------------------------------------------------ *
 * TASK-179.10 — read-only cross-board /agents overview
 * ------------------------------------------------------------------ */

/**
 * The section of the global `/agents` page. `attention` in the UI is built
 * from the `approvals` section (pending filter) plus stale `sessions`; the
 * API keeps the item shapes separate on purpose.
 */
export const AGENTS_OVERVIEW_SECTIONS = [
  "approvals",
  "sessions",
  "runs",
] as const;
export type AgentsOverviewSection = (typeof AGENTS_OVERVIEW_SECTIONS)[number];

export const AGENTS_OVERVIEW_APPROVAL_STATUSES = [
  "all",
  "pending",
  "decided",
  "approved",
  "rejected",
  "expired",
  "cancelled",
  "consumed",
] as const;
export type AgentsOverviewApprovalStatus =
  (typeof AGENTS_OVERVIEW_APPROVAL_STATUSES)[number];

export const AGENTS_OVERVIEW_SESSION_STATUSES = [
  "all",
  "live",
  "stale",
  "paused",
  ...AGENT_SESSION_STATUSES,
] as const;
export type AgentsOverviewSessionStatus =
  (typeof AGENTS_OVERVIEW_SESSION_STATUSES)[number];

export const AGENTS_OVERVIEW_RUN_STATUSES = [
  "all",
  ...AGENT_RUN_STATUSES,
] as const;
export type AgentsOverviewRunStatus =
  (typeof AGENTS_OVERVIEW_RUN_STATUSES)[number];

/** `GET /agents/overview` filters. */
export interface AgentsOverviewQuery {
  /** Defaults to `approvals`. */
  section?: AgentsOverviewSection;
  /** One accessible board; omitted = every accepted, non-expired membership. */
  boardId?: string;
  /** Case-insensitive search over the section's documented field whitelist. */
  q?: string;
  status?:
    | AgentsOverviewApprovalStatus
    | AgentsOverviewSessionStatus
    | AgentsOverviewRunStatus;
  /** Approval kind for `approvals`; run kind for `runs`; refused for sessions. */
  kind?: ApprovalKind | AgentRunKind;
  /** Approval requester token, session token or run token. */
  tokenId?: string;
  /** Approval agent session, session id or run agent session. */
  sessionId?: string;
  /** Unix ms lower bound on `createdAt` (approvals/runs) or `startedAt` (sessions). */
  from?: number;
  /** Unix ms upper bound on `createdAt` (approvals/runs) or `startedAt` (sessions). */
  to?: number;
  cursor?: string;
  /** 1–100; defaults to 50. */
  limit?: number;
}

/** One board in the scope combobox; pending is exact only for an ADMIN. */
export interface AgentsOverviewBoardCount {
  id: string;
  title: string;
  role: BoardRole;
  /**
   * Effective pending approvals on this board when the caller is ADMIN.
   * `null` for MEMBER/VIEWER so the UI never renders a false zero.
   */
  pendingApprovals: number | null;
}

export interface AgentsOverviewApprovalCounts {
  /** Effective pending: stored pending and `expiresAt > refreshedAt`. */
  pending: number;
  /** Everything else (approved/rejected/expired/cancelled/consumed). */
  decided: number;
  total: number;
}

export interface AgentsOverviewSessionCounts {
  total: number;
  /** Non-terminal session with `endedAt === null`. */
  live: number;
  active: number;
  idle: number;
  waiting: number;
  /** Live session with no heartbeat for `AGENT_SESSION_STALE_MS`. */
  stale: number;
  /** Effective pause: session, board or token pause on a live session. */
  paused: number;
}

export interface AgentsOverviewRunCounts {
  total: number;
  applied: number;
  reverted: number;
}

/**
 * Scope counts. They intentionally ignore `q`, `status`, `kind`, `tokenId`,
 * `sessionId`, `from` and `to`: the rail/combobox counts must not collapse to
 * zero while a filter is active. `total` is the filtered count.
 */
export interface AgentsOverviewCounts {
  boards: AgentsOverviewBoardCount[];
  approvals: AgentsOverviewApprovalCounts;
  sessions: AgentsOverviewSessionCounts;
  runs: AgentsOverviewRunCounts;
}

export interface AgentsOverviewScope {
  boardId: string | null;
  boardTitle: string | null;
  /** The caller's role on `boardId`; `null` for the All-boards scope. */
  role: BoardRole | null;
  /** True when approvals can be read in this scope (ADMIN on the board). */
  canViewApprovals: boolean;
}

export interface AgentsOverviewTokenFacet {
  id: string;
  /** The caller's own token name; `null` for another user's token. */
  name: string | null;
  own: boolean;
}

export interface AgentsOverviewSessionFacet {
  id: string;
  name: string | null;
  boardId: string;
  boardTitle: string;
}

/** Named filter options; names are disclosed only for visible objects. */
export interface AgentsOverviewFacets {
  tokens: AgentsOverviewTokenFacet[];
  sessions: AgentsOverviewSessionFacet[];
  tokensTruncated: boolean;
  sessionsTruncated: boolean;
}

/**
 * One approval row in the overview. `status` is effective at `refreshedAt`;
 * `storedStatus` keeps the row's persisted status visible. The plan itself is
 * not part of this read — the existing board approval detail owns it.
 */
export interface AgentsOverviewApprovalItem extends Omit<
  ApprovalRequestDto,
  "status" | "plan"
> {
  status: ApprovalStatus;
  storedStatus: ApprovalStatus;
  boardTitle: string;
  boardRole: BoardRole;
  /** Card title only while the card still exists on the accessible board. */
  cardTitle: string | null;
  /** Session name only while the session is on the accessible board. */
  sessionName: string | null;
  /** The caller's own token name; `null` for another user's token. */
  tokenName: string | null;
  /** Requester display name only while they are an active board member. */
  requestedByName: string | null;
  /** Requester email only while they are an active board member. */
  requestedByEmail: string | null;
  /** Decider display name only while they are an active board member. */
  decidedByName: string | null;
  /** Number of commands in the stored plan (not the plan itself). */
  commandCount: number;
  /** Number of lifecycle operations in the stored plan. */
  operationCount: number;
}

/** One session row in the overview, decorated for the global list. */
export interface AgentsOverviewSessionItem extends AgentSessionDto {
  boardTitle: string;
  boardRole: BoardRole;
  tokenName: string | null;
  cardTitle: string | null;
}

/** One run row in the overview, decorated for the global list. */
export interface AgentsOverviewRunItem extends RunSummaryDto {
  boardTitle: string;
  boardRole: BoardRole;
  tokenName: string | null;
  sessionName: string | null;
  /** Actor display name only while they are an active board member. */
  actorName: string | null;
  /** `appliedAt - createdAt`, clamped at zero; display only. */
  durationMs: number;
}

export interface AgentsOverviewResponseBase {
  scope: AgentsOverviewScope;
  nextCursor: string | null;
  /** Matching rows after filters, before `limit`/`cursor`. */
  total: number;
  counts: AgentsOverviewCounts;
  facets: AgentsOverviewFacets;
  /** The single server time slice used for every effective expiry decision. */
  refreshedAt: number;
}

export interface AgentsOverviewApprovalsResponse extends AgentsOverviewResponseBase {
  section: "approvals";
  items: AgentsOverviewApprovalItem[];
  /** Counts after search and scope filters, across all approval statuses. */
  matchingCounts: AgentsOverviewApprovalCounts;
}

export interface AgentsOverviewSessionsResponse extends AgentsOverviewResponseBase {
  section: "sessions";
  items: AgentsOverviewSessionItem[];
}

export interface AgentsOverviewRunsResponse extends AgentsOverviewResponseBase {
  section: "runs";
  items: AgentsOverviewRunItem[];
}

export type AgentsOverviewResponse =
  | AgentsOverviewApprovalsResponse
  | AgentsOverviewSessionsResponse
  | AgentsOverviewRunsResponse;

/* ------------------------------------------------------------------ *
 * TASK-166.8 — plan preview & atomic apply
 * ------------------------------------------------------------------ */

/**
 * One command of a plan. A plan is the exact intent stored in the approval
 * and hashed by `planHash`; `action.at` and the action-level `boardId` are
 * transport context, so the server strips them before hashing and stamps the
 * clock again on apply.
 */
export interface PlanCommandRequest {
  commandId: string;
  action: Record<string, unknown> & { type: string };
  ifMatch?: number;
  ifMatchVersions?: Record<string, number>;
}

/** Body of `POST /boards/:id/plans` (dry-run) and `/plans/apply`. */
export interface PlanRequest {
  commands: PlanCommandRequest[];
  /** Idempotency key for the `AgentRun` (`kind: "plan"`) on apply. */
  clientRunId?: string;
}

/** Body of `POST /boards/:id/plans/apply`. */
export interface PlanApplyRequest extends PlanRequest {
  /** Lower-case sha256 of the canonical plan returned by the preview. */
  planHash: string;
}

/** Why the preview expects the apply to be refused (all-or-nothing). */
export type PlanConflictCode =
  | "version"
  | "wip"
  | "workflow"
  | "id"
  | "scope"
  | "destructive_denied"
  | "invalid";

/**
 * One reason the plan would not apply as it stands. `index` is the zero-based
 * command position; plan-level conflicts (scope, policy) omit it.
 */
export interface PlanConflictDto {
  index?: number;
  commandId?: string;
  code: PlanConflictCode;
  message: string;
  /** Board `seq` at the command's point in the plan, for version conflicts. */
  currentVersion?: number;
}

/**
 * A non-blocking observation. `approval_required` is a warning, not a
 * conflict: a human decision makes the plan applicable.
 */
export type PlanWarningCode =
  "approval_required" | "destructive" | "reviewer_required" | "no_op";

export interface PlanWarningDto {
  index?: number;
  commandId?: string;
  code: PlanWarningCode;
  message: string;
}

/** One entity changed by the plan, with the state before and after. */
export interface PlanChangeDto {
  /** `touch` label (`card:<id>`, `column:<id>`, `label:<id>`, `board:<id>`). */
  touch: string;
  kind: "create" | "update" | "delete";
  /**
   * Full entity for a create/delete; for an update only the changed
   * top-level fields.
   */
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  /** Top-level fields that differ on an update. */
  fields?: string[];
}

/** How the server classifies the plan against the board and token. */
export interface PlanRequirementDto {
  kind: ApprovalKind;
  requiresApproval: boolean;
  requiredScope: "worker" | "reviewer" | "admin";
  action: string;
  risk: ApprovalRisk;
  summary: string;
}

/**
 * `200` body of `POST /boards/:id/plans` — a pure dry-run. Nothing is written,
 * no `AgentRun` and no `ApprovalRequest` is created. `plan` is the canonical
 * intent (without `at`), so an agent can echo it back to `/plans/apply`.
 */
export interface PlanPreviewDto {
  dryRun: true;
  schemaVersion: 1;
  boardId: string;
  planHash: string;
  plan: ApprovalPlan;
  commandCount: number;
  /** Commands that create cards (`ADD_CARD`/`DUPLICATE_CARD`/`DUPLICATE_COLUMN`). */
  cardCreates: number;
  /** Effective caps after the board policy is applied. */
  limits: { commands: number; cards: number };
  requirement: PlanRequirementDto;
  diff: PlanChangeDto[];
  warnings: PlanWarningDto[];
  conflicts: PlanConflictDto[];
  /** True when `conflicts` is empty; approval may still be required. */
  canApply: boolean;
}

/**
 * `200` body of `POST /boards/:id/plans/apply` — one `CommandResponse` per
 * command, in order, plus the run that groups them (PAT only).
 */
export interface PlanApplyResponse extends CommandBatchResponse {
  planHash: string;
}

/* ------------------------------------------------------------------ *
 * TASK-166.9 — attention inbox, notification settings and digest v2
 * ------------------------------------------------------------------ */

/**
 * Stable wire names of the attention categories (ADR §10.5). `token.revoked`
 * is emitted by the personal-token revocation path; the owner is the only
 * recipient. `comment.mention` (TASK-177.12) goes to each mentioned board
 * member except the comment author. `card.assigned` (TASK-177.20) goes to the
 * new assignee once per command batch, coalescing several cards into one row.
 */
export const ATTENTION_NOTIFICATION_TYPES = [
  "approval.requested",
  "approval.decided",
  "approval.cancelled",
  "approval.consumed",
  "approval.expired",
  "agent.blocked",
  "agent.needs_human",
  "comment.mention",
  "card.assigned",
  "claim.expired",
  "quota.exceeded",
  "token.revoked",
] as const;
export type AttentionNotificationType =
  (typeof ATTENTION_NOTIFICATION_TYPES)[number];

/**
 * Inbox tab grouping. Derived from `type` on read and never stored: an
 * approval/agent update shares the `approval` tab, a mention has its own tab,
 * and assignments plus account/operational notices are `system`.
 */
export const NOTIFICATION_CATEGORIES = [
  "mention",
  "approval",
  "system",
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/**
 * `?category=` values accepted by the notification list. The public filter
 * names are plural for mentions/approvals; the DTO exposes the singular
 * categories above.
 */
export const NOTIFICATION_CATEGORY_FILTERS = [
  "all",
  "mentions",
  "approvals",
  "system",
] as const;
export type NotificationCategoryFilter =
  (typeof NOTIFICATION_CATEGORY_FILTERS)[number];

/** Runtime guard for the `category` query parameter. */
export function isNotificationCategoryFilter(
  raw: string,
): raw is NotificationCategoryFilter {
  return (NOTIFICATION_CATEGORY_FILTERS as readonly string[]).includes(raw);
}

/**
 * Exhaustive wire type → category map. The `Record` makes a new
 * `AttentionNotificationType` a compile error until it is classified, and the
 * shared test pins every individual mapping.
 */
export const NOTIFICATION_CATEGORY_BY_TYPE: Readonly<
  Record<AttentionNotificationType, NotificationCategory>
> = {
  "approval.requested": "approval",
  "approval.decided": "approval",
  "approval.cancelled": "approval",
  "approval.consumed": "approval",
  "approval.expired": "approval",
  "agent.blocked": "approval",
  "agent.needs_human": "approval",
  "comment.mention": "mention",
  "card.assigned": "system",
  "claim.expired": "system",
  "quota.exceeded": "system",
  "token.revoked": "system",
};

/** Types that belong to each category, derived from the exhaustive map. */
export const NOTIFICATION_TYPES_BY_CATEGORY: Readonly<
  Record<NotificationCategory, readonly AttentionNotificationType[]>
> = {
  mention: ATTENTION_NOTIFICATION_TYPES.filter(
    (type) => NOTIFICATION_CATEGORY_BY_TYPE[type] === "mention",
  ),
  approval: ATTENTION_NOTIFICATION_TYPES.filter(
    (type) => NOTIFICATION_CATEGORY_BY_TYPE[type] === "approval",
  ),
  system: ATTENTION_NOTIFICATION_TYPES.filter(
    (type) => NOTIFICATION_CATEGORY_BY_TYPE[type] === "system",
  ),
};

/**
 * Derive the DTO category. Rows written before a type was classified must not
 * disappear from the inbox, so an unknown persisted type falls back to
 * `system` instead of throwing.
 */
export function notificationCategory(type: string): NotificationCategory {
  // `Object.hasOwn` rejects inherited prototype keys such as `constructor`,
  // `toString` and `__proto__`; a plain lookup would return their inherited
  // values and leak a non-category into the DTO.
  if (!Object.hasOwn(NOTIFICATION_CATEGORY_BY_TYPE, type)) return "system";
  return NOTIFICATION_CATEGORY_BY_TYPE[type as AttentionNotificationType];
}

/** The category behind a public filter value; `all` has no category. */
export function notificationFilterCategory(
  filter: NotificationCategoryFilter,
): NotificationCategory | null {
  switch (filter) {
    case "all":
      return null;
    case "mentions":
      return "mention";
    case "approvals":
      return "approval";
    case "system":
      return "system";
  }
}

/**
 * Lifecycle state of the card a notification points at. `null` means the row
 * is not card-scoped (account-level) or has no single card (a coalesced
 * assignment batch). `deleted` covers a card tombstone, a hard purge, a
 * deleted column and a legacy row whose card id can no longer be resolved.
 */
export type AttentionNotificationCardState = "live" | "deleted";

/**
 * One in-app attention event for the current user. `boardId` is null only for
 * account-level events (the board quota); every board-scoped row is filtered
 * against live membership on read.
 */
export interface AttentionNotificationDto {
  id: string;
  type: AttentionNotificationType;
  /** Derived from `type`, never stored. */
  category: NotificationCategory;
  boardId: string | null;
  /**
   * The card this row is about, from the indexed `cardId` column or the
   * legacy `data.cardId` snapshot. Null for non-card rows and multi-card
   * assignment batches. INBOX-11.
   */
  cardId: string | null;
  /** Stable member-only key for a live card on the row's board. */
  cardIssueKey?: string;
  /** Current title of the same visible card, when available. */
  cardTitle?: string;
  /**
   * Resolved on list: whether `cardId` still points at a live card on the
   * row's board. Legacy rows without a resolvable card report `deleted`, so
   * the UI renders a non-navigable "Card deleted" row. INBOX-11.
   */
  cardState: AttentionNotificationCardState | null;
  /** True when the row's board is archived; the UI shows an "Archived board" tag. */
  boardArchived: boolean;
  title: string;
  body: string | null;
  /**
   * Small, non-sensitive context: ids, risk, action, limit, current.
   * Assignment rows name the actor in `actorName`; new mention rows carry
   * `actorId`, `actorName`, `boardTitle`, `cardTitle` and an `excerpt`
   * (plain text, max 160 characters). Legacy mention rows only have
   * `authorId`/`authorName` plus ids, so clients fall back to `title`/`body`.
   */
  data: Record<string, unknown> | null;
  /** Unix ms; null while unread. */
  readAt: number | null;
  createdAt: number;
}

/** Unread per-category totals for the same board scope. */
export interface AttentionNotificationCounts {
  all: number;
  mentions: number;
  approvals: number;
  system: number;
}

/** Newest-first page of the current user's attention inbox. */
export interface AttentionNotificationPage {
  items: AttentionNotificationDto[];
  nextCursor: string | null;
  /**
   * Unread rows for the board (and category, when one is selected) filter.
   * Unchanged from the pre-category API when `category` is omitted.
   */
  unreadCount: number;
  /**
   * Unread totals over the same board scope as the page, grouped by type and
   * mapped to categories. Neither `category` nor `unreadOnly` narrows these:
   * tabs need every unread badge regardless of which filter is active, and
   * `counts.all` equals `unreadCount` for the default `all` filter.
   * Invitations are not notifications and are not included.
   */
  counts: AttentionNotificationCounts;
}

/** `GET /users/me/notifications` filters. */
export interface AttentionNotificationListQuery {
  /** Restrict to one board; requires live membership. */
  boardId?: string;
  /** Tab filter; defaults to `all`. Unknown values are rejected with 400. */
  category?: NotificationCategoryFilter;
  unreadOnly?: boolean;
  cursor?: string;
  limit?: number;
}

/** Body of `POST /users/me/notifications/read-all`. */
export interface AttentionNotificationReadAllRequest {
  /** Restrict to one board; requires live membership. */
  boardId?: string;
  /**
   * Restrict the update to one tab. Defaults to `all`; unknown values are
   * rejected with 400. Counts in the response still cover every category.
   */
  category?: NotificationCategoryFilter;
}

/**
 * Result of `POST /users/me/notifications/read-all`. `updated` is the number
 * of rows that changed from unread to read (0 on a repeated call); `counts` is
 * the remaining unread breakdown for the request's board scope.
 */
export interface AttentionNotificationReadAllResponse {
  updated: number;
  counts: AttentionNotificationCounts;
}

/**
 * `GET /users/me/events` — the personal inbox stream (INBOX-09).
 *
 * One channel per recipient, browser-session only. `notification.created`
 * carries the same DTO as the list endpoint, so a client can prepend the row
 * without a second fetch; `notification.read` and `notification.unread` carry the recipient's global
 * unread total and `notification.read_all` the authoritative per-tab counts.
 * Invitations still have no read state: `invitation.created`/`resolved`
 * represent the pending decision itself.
 *
 * There is no replay cursor in v1 — a missed frame is healed by the next
 * focus/poll refresh. `keepalive` frames only keep proxies and the session
 * check alive.
 */
export type UserSseEvent =
  | { type: "notification.created"; item: AttentionNotificationDto }
  | { type: "notification.read"; id: string; unreadCount: number }
  | { type: "notification.unread"; id: string; unreadCount: number }
  | {
      type: "notification.read_all";
      category: NotificationCategoryFilter;
      updated: number;
      counts: AttentionNotificationCounts;
    }
  | { type: "invitation.created"; invitation: BoardInvitationDto }
  | {
      type: "invitation.resolved";
      id: string;
      resolution: "accepted" | "declined";
    }
  | KeepAliveSseEvent;

/** Per-account notification switches used by the attention/digest flows. */
export interface NotificationSettingsDto {
  /** Scheduled board digests and due reminders (existing TASK-72 switch). */
  notifyDigest: boolean;
  /** Immediate attention e-mails; the in-app inbox is always written. */
  notifyAttention: boolean;
  /** Mention e-mails only; the in-app mention row is always written. */
  notifyMentions: boolean;
}

/** Body of `PATCH /users/me/notification-settings`. */
export interface UpdateNotificationSettingsRequest {
  notifyDigest?: boolean;
  notifyAttention?: boolean;
  notifyMentions?: boolean;
}

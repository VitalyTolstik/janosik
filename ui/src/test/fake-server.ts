import {
  boardReducer,
  validateBoardAction,
  type ActivityFeedEntry,
  type AgentSessionDto,
  type ActivitySseEvent,
  type AuthResponseDto,
  type AuthUserDto,
  type Board,
  type BoardAction,
  type BoardCardDetailDto,
  type BoardCardDetailsDto,
  type BoardCardPageDto,
  type BoardCardSummaryDto,
  type BoardExportFile,
  type BoardInvitationDto,
  type BoardMemberDto,
  type BoardReadSummaryDto,
  boardEpicProgress,
  type BoardRole,
  type BoardSummary,
  type BoardSseEvent,
  type Card,
  type CommandRequest,
  type CommandResponse,
  type CommandSseEvent,
  type CommentDto,
  type CommentHistoryIncompleteReason,
  type CommentKind,
  type CommentRevisionDto,
  type CreateUserTokenRequest,
  type CreateUserTokenResponse,
  type MembershipChange,
  type MembershipSseEvent,
  type PresenceSseEvent,
  type PresenceUser,
  type ResyncSseEvent,
  type UpdateNotificationSettingsRequest,
  type UpdateProfileRequest,
  type UserAvatarColor,
  type UserSseEvent,
  type UserTokenDto,
} from "@janosik/shared";
import { COMMENT_KINDS, LIMITS } from "@janosik/shared";

/**
 * In-memory stand-in for the NestJS API (TASK-29 UI tests).
 *
 * It replays the very same `boardReducer` the client and the backend use,
 * stores commands idempotently by `commandId`, keeps per-entity versions and
 * honors `ifMatchVersions` — enough of the real contract to exercise
 * hydration, the command queue, rollbacks, the focus refetch and the undo
 * conflict policy without a database. `fetch`-shaped: pass `server.handle`
 * to `vi.stubGlobal("fetch", ...)`.
 */

interface FakeAccount {
  id: string;
  email: string;
  password: string;
  notifyDigest: boolean;
  notifyAttention: boolean;
  notifyMentions: boolean;
  displayName: string | null;
  avatarColor: UserAvatarColor | null;
  createdAt: number;
}

/** A recorded request, for assertions about what the client actually sent. */
export interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

/** `touch` fields of an action, mapped onto the version keys. */
const TOUCH_FIELDS: ReadonlyArray<[field: string, prefix: string]> = [
  ["cardId", "card"],
  ["newCardId", "card"],
  ["columnId", "column"],
  ["newColumnId", "column"],
  ["labelId", "label"],
  ["epicId", "epic"],
  ["checklistId", "checklist"],
  ["itemId", "checklistItem"],
  ["newItemId", "checklistItem"],
];

/** `Command.touches`-shaped labels for an action plus the board itself. */
export function touchesOf(boardId: string, action: unknown): string[] {
  const labels = new Set<string>([`board:${boardId}`]);
  for (const [field, prefix] of TOUCH_FIELDS) {
    const value = (action as unknown as Record<string, unknown>)[field];
    if (typeof value === "string") labels.add(`${prefix}:${value}`);
  }
  return [...labels];
}

export class FakeServer {
  readonly requests: RecordedRequest[] = [];
  readonly boards = new Map<string, Board>();
  readonly account: FakeAccount = {
    id: "user-1",
    email: "admin@example.com",
    password: "password123",
    notifyDigest: true,
    notifyAttention: true,
    notifyMentions: true,
    displayName: "Admin",
    avatarColor: null,
    createdAt: Date.UTC(2026, 0, 15, 12, 0, 0),
  };
  /** Personal API tokens of the account (TASK-36.1). */
  readonly apiTokens: UserTokenDto[] = [];
  /** Agent sessions exposed by the board-scoped TASK-166.1 API. */
  readonly agentSessions: AgentSessionDto[] = [];
  refreshValid = true;
  /** Email-change (TASK-51) knobs the tests control. */
  emailChangeCode = "123456";
  takenEmails: string[] = ["taken@example.com"];
  private pendingEmail: string | null = null;
  /**
   * Registration verification (TASK-53) knobs: `unverifiedEmail` makes
   * register/login hand out an unconfirmed account (default keeps every
   * other test on the verified path); `emailVerifyCode` is the code the
   * verify route accepts.
   */
  unverifiedEmail = false;
  emailVerifyCode = "123456";
  /** Live flag the verify route flips; tests may set it directly. */
  emailVerified = true;
  /**
   * `impersonatedBy` of `GET /auth/me` (U-8): the master id when the token
   * in use is a view-as one, `null` for a normal session.
   */
  impersonatedBy: string | null = null;
  /** Caller's role per board summary (`GET /boards`) — drives VIEWER tests. */
  role: BoardRole = "ADMIN";
  /** Per-board role overrides (mixed-role switcher lists, TASK-36.2). */
  readonly roles = new Map<string, BoardRole>();
  /** Exact pending approvals returned by `GET /agents/overview` (TASK-179.8). */
  readonly pendingApprovals = new Map<string, number>();
  /** Pending invitations of the signed-in user (`GET /invitations`). */
  readonly invitations: BoardInvitationDto[] = [];
  /** Roster every newly opened events stream reports (TASK-36). */
  initialPresence: PresenceUser[] = [];
  /** Presence heartbeats the client sent (`POST /boards/:id/presence`). */
  readonly presencePings: string[] = [];
  /** Boards whose membership was revoked: hidden and refused (TASK-36). */
  readonly revoked = new Set<string>();
  /** `GET /boards/:id/members` answers (TASK-36). */
  readonly membersByBoard = new Map<string, BoardMemberDto[]>();
  /** `GET /cards/:id/comments` storage, newest-first (TASK-37). */
  readonly commentsByCard = new Map<string, CommentDto[]>();
  /** `GET /comments/:id/revisions` storage, newest revision first. */
  readonly revisionsByComment = new Map<string, CommentRevisionDto[]>();
  /** Incomplete-history reason per comment; absent/`null` means complete. */
  readonly historyReasonByComment = new Map<
    string,
    CommentHistoryIncompleteReason | null
  >();
  /** `GET /cards/:id/activity` pages, newest-first (TASK-37). */
  readonly activityByCard = new Map<string, ActivityFeedEntry[]>();

  /** Committed events per board — the SSE catch-up log (TASK-30). */
  private readonly eventLog = new Map<string, CommandSseEvent[]>();
  /** Open `GET /boards/:id/events` streams to push live frames into. */
  private readonly eventStreams = new Map<
    string,
    Set<ReadableStreamDefaultController<Uint8Array>>
  >();
  /** Open `GET /users/me/events` streams (INBOX-09). */
  private readonly personalStreams = new Set<
    ReadableStreamDefaultController<Uint8Array>
  >();

  private readonly commands = new Map<string, CommandResponse>();
  private readonly versions = new Map<string, Map<string, number>>();
  private readonly seq = new Map<string, number>();
  private nextFailure: { status: number; body: unknown } | null = null;
  private nextRequestFailure: { status: number; body: unknown } | null = null;
  /** Held command response (`holdNextCommand`) — the in-flight window. */
  private commandGate: Promise<void> | null = null;
  /**
   * Held command *commit* (`holdNextCommandBeforeCommit`): the request is in
   * flight but the server has not written it yet — a foreign command
   * published meanwhile gets the lower seq, exactly like a concurrent agent.
   */
  private commitGate: Promise<void> | null = null;
  /**
   * Whether events carry the issuing client's `commandId` (the current
   * server contract). `false` mimics an older server for fallback tests.
   */
  emitCommandIds = true;
  /**
   * Whether a DELETE_LABEL command response carries the in-transaction
   * assignment snapshot (`false` mimics the previous server that only had
   * the separate assignments route).
   */
  emitLabelPreimage = true;
  /**
   * Catch-up cap of `GET /events`: a gap larger than this is not replayed —
   * the stream sends `resync` instead (the backend's truncated delta).
   */
  maxCatchUp = Number.POSITIVE_INFINITY;
  private foreignCommandCounter = 0;
  private boardCounter = 0;
  /** Id counter of `POST /cards/:id/comments` (TASK-37). */
  private commentCounter = 0;

  constructor(seed: Board[] = []) {
    for (const board of seed) this.seed(board);
  }

  seed(board: Board): void {
    this.boards.set(board.id, structuredClone(board));
  }

  /** Make the next command answer with this error once (rollback tests). */
  failNextCommand(status: number, body: unknown): void {
    this.nextFailure = { status, body };
  }

  /** Make the next request of any kind answer with this error once. */
  failNextRequest(status: number, body: unknown): void {
    this.nextRequestFailure = { status, body };
  }

  /** Simulate a foreign writer (no command row): replace the board. */
  overwriteBoard(boardId: string, mutate: (board: Board) => Board): void {
    const board = this.boards.get(boardId);
    if (board) this.boards.set(boardId, mutate(structuredClone(board)));
  }

  /**
   * Simulate a server revision this client did not receive on the stream:
   * mutate the board and advance the seq so the next summary fetch reports a
   * newer `atSeq`/`aggregateRevision` (TASK-200.9 page-refresh tests).
   */
  advanceRevision(boardId: string, mutate: (board: Board) => Board): void {
    this.overwriteBoard(boardId, mutate);
    this.seq.set(boardId, (this.seq.get(boardId) ?? 0) + 1);
  }

  /** Simulate a foreign writer bumping one entity's version. */
  bumpVersion(boardId: string, key: string): void {
    const map = this.versions.get(boardId) ?? new Map<string, number>();
    map.set(key, (map.get(key) ?? 0) + 1);
    this.versions.set(boardId, map);
  }

  versionOf(boardId: string, key: string): number | undefined {
    return this.versions.get(boardId)?.get(key);
  }

  handle = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(
      typeof input === "string" ? input : input.toString(),
      "http://api.test",
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path: url.pathname, body });

    return this.route(method, url.pathname, body, url.searchParams);
  };

  /** The board's current seq — the stream baseline (`X-Board-Seq`). */
  seqOf(boardId: string): number {
    return this.seq.get(boardId) ?? 0;
  }

  /**
   * Commit a command from someone else: apply it to the fake board, bump the
   * seq, record it for catch-up and push it to every open stream. The
   * default actor is *not* the signed-in account — an own echo is published
   * by passing `account.id`, and `command()` below does the same for the
   * commands this client sends, exactly like the production server.
   */
  publishCommand(
    boardId: string,
    action: Record<string, unknown>,
    actorId: string = "user-2",
    touches: string[] = touchesOf(boardId, action),
    commandId: string = `foreign-${++this.foreignCommandCounter}`,
  ): number {
    const board = this.boards.get(boardId);
    if (board === undefined) throw new Error(`Unknown board ${boardId}`);
    const scoped = { ...action, boardId } as BoardAction;
    const after =
      boardReducer([structuredClone(board)], scoped, {
        withActivity: false,
      })[0] ?? board;
    this.boards.set(boardId, after);
    return this.recordEvent(boardId, scoped, actorId, touches, commandId);
  }

  /** Append one committed event to the log and push it to open streams. */
  private recordEvent(
    boardId: string,
    action: BoardAction,
    actorId: string,
    touches: string[],
    commandId: string,
  ): number {
    const seq = (this.seq.get(boardId) ?? 0) + 1;
    this.seq.set(boardId, seq);
    const event: CommandSseEvent = {
      type: "command",
      seq,
      action,
      actorId,
      ...(this.emitCommandIds ? { commandId } : {}),
      touches,
    };
    const log = this.eventLog.get(boardId) ?? [];
    log.push(event);
    this.eventLog.set(boardId, log);
    const frame = encodeEvent(event);
    for (const controller of this.eventStreams.get(boardId) ?? []) {
      try {
        controller.enqueue(frame);
      } catch {
        /* the stream was cancelled — the next connect catches up */
      }
    }
    return seq;
  }

  /** Push a presence roster to every open stream of the board (TASK-36). */
  publishPresence(boardId: string, users: PresenceUser[]): void {
    const event: PresenceSseEvent = { type: "presence", op: "sync", users };
    const frame = encodeEvent(event);
    for (const controller of this.eventStreams.get(boardId) ?? []) {
      try {
        controller.enqueue(frame);
      } catch {
        /* the stream was cancelled */
      }
    }
  }

  /**
   * Revoke the caller's membership (TASK-36): the board leaves `GET /boards`
   * and every board-scoped route answers 403, like `MembershipGuard` does.
   * `publishMembership` delivers the live frame the server sends.
   */
  revokeMembership(boardId: string): void {
    this.revoked.add(boardId);
  }

  /** Push one membership frame to every open stream of the board (TASK-36). */
  publishMembership(
    boardId: string,
    userId: string,
    change: MembershipChange,
  ): void {
    const event: MembershipSseEvent = {
      type: "membership",
      boardId,
      userId,
      change,
    };
    const frame = encodeEvent(event);
    for (const controller of this.eventStreams.get(boardId) ?? []) {
      try {
        controller.enqueue(frame);
      } catch {
        /* the stream was cancelled */
      }
    }
  }

  /** Push one activity frame (a comment) to the board's streams (TASK-37). */
  publishActivity(boardId: string, event: ActivitySseEvent): void {
    const frame = encodeEvent(event);
    for (const controller of this.eventStreams.get(boardId) ?? []) {
      try {
        controller.enqueue(frame);
      } catch {
        /* the stream was cancelled */
      }
    }
  }

  /** Seed a card's comment thread, newest-first (TASK-37). */
  seedComments(cardId: string, comments: CommentDto[]): void {
    this.commentsByCard.set(
      cardId,
      comments.map((comment) => structuredClone(comment)),
    );
  }

  /** Seed a card's history page, newest-first (TASK-37). */
  seedActivity(cardId: string, entries: ActivityFeedEntry[]): void {
    this.activityByCard.set(
      cardId,
      entries.map((entry) => structuredClone(entry)),
    );
  }

  /** Seed one comment's revision chain (TASK-185.3/185.4), newest-first. */
  seedRevisions(commentId: string, revisions: CommentRevisionDto[]): void {
    this.revisionsByComment.set(
      commentId,
      [...revisions]
        .sort((a, b) => b.revisionNumber - a.revisionNumber)
        .map((revision) => structuredClone(revision)),
    );
  }

  /** Seed the live comment's incomplete-history reason (TASK-185.3). */
  seedHistoryReason(
    commentId: string,
    reason: CommentHistoryIncompleteReason | null,
  ): void {
    this.historyReasonByComment.set(commentId, reason);
  }

  /**
   * Whether a `GET /boards/:id/events` stream is currently open. Tests wait
   * on this instead of sleeping a fixed time, so a live-frame assertion is
   * deterministic however busy the machine is.
   */
  hasEventStream(boardId: string): boolean {
    return (this.eventStreams.get(boardId)?.size ?? 0) > 0;
  }

  /** Close every open stream of the board (simulates a dropped SSE). */
  closeEvents(boardId: string): void {
    for (const controller of this.eventStreams.get(boardId) ?? []) {
      try {
        controller.close();
      } catch {
        /* already closed */
      }
    }
    this.eventStreams.delete(boardId);
  }

  /** Whether the shared personal inbox stream is open (INBOX-09). */
  hasPersonalStream(): boolean {
    return this.personalStreams.size > 0;
  }

  /** Push one personal frame to every open `/users/me/events` stream. */
  publishPersonalEvent(event: UserSseEvent): void {
    const frame = encodeEvent(event);
    for (const controller of [...this.personalStreams]) {
      try {
        controller.enqueue(frame);
      } catch {
        /* the stream was cancelled */
      }
    }
  }

  /** Drop every personal stream (a reconnect test). */
  closePersonalEvents(): void {
    for (const controller of [...this.personalStreams]) {
      try {
        controller.close();
      } catch {
        /* already closed */
      }
    }
    this.personalStreams.clear();
  }

  /**
   * Hold the next command response open and return its release. While held
   * the client stays busy — the window in which the bridge must defer
   * streamed events instead of applying them out of order.
   */
  /**
   * Hold the next command *before* it is committed and return its release:
   * anything published meanwhile is ordered before it (lower seq) — the
   * "agent commits while my drag is in flight" race (U-1, U-7).
   */
  holdNextCommandBeforeCommit(): () => void {
    let release: (() => void) | null = null;
    this.commitGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      this.commitGate = null;
      release?.();
    };
  }

  /** Push a `resync` frame to every open stream of the board. */
  publishResync(boardId: string): void {
    const event: ResyncSseEvent = { type: "resync" };
    const frame = encodeEvent(event);
    for (const controller of this.eventStreams.get(boardId) ?? []) {
      try {
        controller.enqueue(frame);
      } catch {
        /* the stream was cancelled */
      }
    }
  }

  holdNextCommand(): () => void {
    let release: (() => void) | null = null;
    this.commandGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      this.commandGate = null;
      release?.();
    };
  }

  private route(
    method: string,
    path: string,
    body: unknown,
    searchParams: URLSearchParams,
  ): Response | Promise<Response> {
    if (this.nextRequestFailure !== null) {
      const failure = this.nextRequestFailure;
      this.nextRequestFailure = null;
      return json(failure.status, failure.body);
    }
    // A revoked membership refuses every board-scoped route, like the real
    // `MembershipGuard` (TASK-36). `GET /boards` filters the board out below.
    const revoked = /^\/api\/v1\/boards\/([^/]+)\//.exec(path);
    if (revoked !== null && this.revoked.has(revoked[1])) {
      return json(403, { message: "No access to this board" });
    }
    if (path === "/api/v1/auth/refresh" && method === "POST") {
      return this.refreshValid
        ? json(200, this.session())
        : json(401, { message: "Unauthorized" });
    }
    if (path === "/api/v1/auth/login" && method === "POST") {
      const { email, password } = (body ?? {}) as Record<string, string>;
      return email === this.account.email && password === this.account.password
        ? json(200, this.session())
        : json(401, { message: "Invalid credentials" });
    }
    if (path === "/api/v1/auth/register" && method === "POST") {
      this.emailVerified = !this.unverifiedEmail;
      return json(200, this.session());
    }
    if (path === "/api/v1/auth/logout" && method === "POST") {
      return json(200, { status: "ok" });
    }
    // Registration verification (TASK-53): the code route activates the
    // account, the resend route mimics the email dispatch.
    if (path === "/api/v1/auth/verify-email" && method === "POST") {
      const { code } = (body ?? {}) as Record<string, string>;
      if (this.emailVerified || code !== this.emailVerifyCode) {
        return json(400, { message: "Invalid verification code" });
      }
      this.emailVerified = true;
      return json(200, { user: this.publicUser() });
    }
    if (path === "/api/v1/auth/verify-email/resend" && method === "POST") {
      if (this.emailVerified) {
        return json(400, { message: "Email is already verified" });
      }
      return json(200, { expiresAt: Date.now() + 15 * 60 * 1000 });
    }
    if (path === "/api/v1/auth/me" && method === "GET") {
      return json(200, {
        ...this.publicUser(),
        impersonatedBy: this.impersonatedBy,
        token: null,
        session: null,
      });
    }
    if (path === "/api/v1/auth/password" && method === "POST") {
      const { currentPassword, newPassword } = (body ?? {}) as {
        currentPassword?: string;
        newPassword?: string;
      };
      if (currentPassword !== this.account.password) {
        return json(401, { message: "Current password is incorrect" });
      }
      this.account.password = newPassword ?? this.account.password;
      return json(200, { status: "ok" });
    }
    // Email change (TASK-51): password proof, then a code against the new
    // address. The test controls the code via `emailChangeCode`.
    if (path === "/api/v1/auth/email/change/request" && method === "POST") {
      const { newEmail, currentPassword } = (body ?? {}) as Record<
        string,
        string
      >;
      if (currentPassword !== this.account.password) {
        return json(401, { message: "Current password is incorrect" });
      }
      if (newEmail === this.account.email) {
        return json(400, {
          message: "New email must differ from the current one",
        });
      }
      if (this.takenEmails.includes(newEmail)) {
        return json(409, { message: "Email is already registered" });
      }
      this.pendingEmail = newEmail;
      return json(200, { expiresAt: Date.now() + 15 * 60 * 1000 });
    }
    if (path === "/api/v1/auth/email/change/confirm" && method === "POST") {
      const { code } = (body ?? {}) as Record<string, string>;
      if (this.pendingEmail === null || code !== this.emailChangeCode) {
        return json(400, { message: "Invalid verification code" });
      }
      this.account.email = this.pendingEmail;
      this.pendingEmail = null;
      return json(200, this.session());
    }
    if (path === "/api/v1/users/me" && method === "PATCH") {
      const patch = (body ?? {}) as UpdateProfileRequest;
      if (patch.displayName !== undefined) {
        this.account.displayName = patch.displayName;
      }
      if (patch.avatarColor !== undefined) {
        this.account.avatarColor = patch.avatarColor;
      }
      if (patch.notifyDigest !== undefined) {
        this.account.notifyDigest = patch.notifyDigest;
      }
      if (patch.notifyAttention !== undefined) {
        this.account.notifyAttention = patch.notifyAttention;
      }
      if (patch.notifyMentions !== undefined) {
        this.account.notifyMentions = patch.notifyMentions;
      }
      return json(200, this.publicUser());
    }
    if (
      path === "/api/v1/users/me/notification-settings" &&
      method === "PATCH"
    ) {
      const patch = (body ?? {}) as UpdateNotificationSettingsRequest;
      if (typeof patch.notifyDigest === "boolean") {
        this.account.notifyDigest = patch.notifyDigest;
      }
      if (typeof patch.notifyAttention === "boolean") {
        this.account.notifyAttention = patch.notifyAttention;
      }
      if (typeof patch.notifyMentions === "boolean") {
        this.account.notifyMentions = patch.notifyMentions;
      }
      return json(200, {
        notifyDigest: this.account.notifyDigest,
        notifyAttention: this.account.notifyAttention,
        notifyMentions: this.account.notifyMentions,
      });
    }
    if (path === "/api/v1/users/me/tokens" && method === "GET") {
      return json(200, structuredClone(this.apiTokens));
    }
    if (path === "/api/v1/users/me/tokens" && method === "POST") {
      const request = (body ?? {}) as CreateUserTokenRequest;
      const scopePreset = request.scopePreset ?? "worker";
      const apiToken: UserTokenDto = {
        id: `token-${this.apiTokens.length + 1}`,
        name: request.name,
        createdAt: Date.now(),
        lastUsedAt: null,
        expiresAt:
          request.expiresAt == null
            ? null
            : new Date(request.expiresAt).getTime(),
        revokedAt: null,
        boardId: request.boardId ?? null,
        readOnly: request.readOnly === true,
        rateLimitPerMinute: request.rateLimitPerMinute ?? null,
        scopePreset,
        trustedCi: request.trustedCi === true,
        individualPausedAt: null,
        individualPausedBy: null,
        individualPausedReason: null,
        stopAllPausedAt: null,
        stopAllPausedBy: null,
        paused: false,
        effectiveTokenScope:
          request.readOnly === true ? "observer" : scopePreset,
      };
      this.apiTokens.unshift(apiToken);
      const response: CreateUserTokenResponse = {
        token: `jnk_fake-token-${this.apiTokens.length}`,
        apiToken: structuredClone(apiToken),
      };
      return json(201, response);
    }
    const replaceMatch =
      /^\/api\/v1\/users\/me\/tokens\/([^/]+)\/replace$/.exec(path);
    if (replaceMatch && method === "POST") {
      const id = decodeURIComponent(replaceMatch[1]);
      const previous = this.apiTokens.find((item) => item.id === id);
      if (!previous) return json(404, { message: "API token not found" });
      const now = Date.now();
      if (
        previous.revokedAt !== null ||
        (previous.expiresAt !== null && previous.expiresAt <= now)
      ) {
        return json(409, { code: "token_inactive" });
      }
      const apiToken = {
        ...previous,
        id: crypto.randomUUID(),
        createdAt: now,
        lastUsedAt: null,
      };
      previous.revokedAt = now;
      this.apiTokens.unshift(apiToken);
      return json(201, {
        token: `jnk_fake-token-${this.apiTokens.length}`,
        apiToken: structuredClone(apiToken),
      } satisfies CreateUserTokenResponse);
    }
    const tokenMatch = /^\/api\/v1\/users\/me\/tokens\/([^/]+)$/.exec(path);
    if (tokenMatch && method === "DELETE") {
      const token = this.apiTokens.find((item) => item.id === tokenMatch[1]);
      if (token === undefined) {
        return json(404, { message: "API token not found" });
      }
      token.revokedAt = Date.now();
      return json(200, { status: "ok" });
    }
    const tokenPermanentMatch =
      /^\/api\/v1\/users\/me\/tokens\/([^/]+)\/permanent$/.exec(path);
    if (tokenPermanentMatch && method === "DELETE") {
      const index = this.apiTokens.findIndex(
        (item) => item.id === tokenPermanentMatch[1],
      );
      if (index === -1) {
        return json(404, { message: "API token not found" });
      }
      if (this.apiTokens[index].revokedAt === null) {
        return json(409, {
          code: "token_active",
          message: "Revoke the token before deleting it",
        });
      }
      this.apiTokens.splice(index, 1);
      return json(200, { status: "ok" });
    }
    const tokenPauseMatch =
      /^\/api\/v1\/users\/me\/tokens\/([^/]+)\/(pause|resume)$/.exec(path);
    if (tokenPauseMatch && method === "POST") {
      const token = this.apiTokens.find(
        (item) => item.id === tokenPauseMatch[1],
      );
      if (token === undefined) {
        return json(404, { message: "API token not found" });
      }
      const reason =
        typeof (body as { reason?: unknown } | null)?.reason === "string"
          ? (body as { reason: string }).reason
          : null;
      if (tokenPauseMatch[2] === "pause") {
        token.individualPausedAt = Date.now();
        token.individualPausedBy = this.account.id;
        token.individualPausedReason = reason;
      } else {
        token.individualPausedAt = null;
        token.individualPausedBy = null;
        token.individualPausedReason = null;
      }
      token.paused =
        token.individualPausedAt !== null || token.stopAllPausedAt !== null;
      return json(200, structuredClone(token));
    }
    if (
      (path === "/api/v1/agents/pause-all" ||
        path === "/api/v1/agents/resume-all") &&
      method === "POST"
    ) {
      const paused = path.endsWith("pause-all");
      const now = paused ? Date.now() : null;
      let affected = 0;
      for (const token of this.apiTokens) {
        if (token.revokedAt !== null) continue;
        if (paused) {
          if (token.stopAllPausedAt === null) affected += 1;
          token.stopAllPausedAt = now;
          token.stopAllPausedBy = paused ? this.account.id : null;
        } else {
          if (token.stopAllPausedAt !== null) affected += 1;
          token.stopAllPausedAt = null;
          token.stopAllPausedBy = null;
        }
        token.paused =
          token.individualPausedAt !== null || token.stopAllPausedAt !== null;
      }
      return json(200, {
        paused,
        pausedAt: now,
        pausedBy: paused ? this.account.id : null,
        affected,
      });
    }
    if (path === "/api/v1/agents/overview" && method === "GET") {
      // TASK-179.10/179.8: one read-only, session-only aggregation. The fake
      // returns exact counts and no rows; the header only exercises counts.
      const section = searchParams.get("section") ?? "approvals";
      const boardId = searchParams.get("boardId");
      const summaries = [...this.boards.values()]
        .filter(
          (board) =>
            !this.revoked.has(board.id) && board.archivedAt === undefined,
        )
        .map((board) => this.toSummary(board));
      const scoped =
        boardId === null
          ? summaries
          : summaries.filter((board) => board.id === boardId);
      if (boardId !== null && scoped.length === 0) {
        return json(404, { message: "Board not found" });
      }
      const canViewApprovals = scoped.some((board) => board.role === "ADMIN");
      if (section === "approvals" && !canViewApprovals) {
        return json(403, {
          code: "board_admin_only",
          message: "Board admin only",
        });
      }
      const pendingOn = (id: string): number =>
        this.pendingApprovals.get(id) ?? 0;
      const pending = scoped
        .filter((board) => board.role === "ADMIN")
        .reduce((sum, board) => sum + pendingOn(board.id), 0);
      const selected = boardId === null ? null : (scoped[0] ?? null);
      return json(200, {
        section,
        scope: {
          boardId,
          boardTitle: selected?.title ?? null,
          role: selected?.role ?? null,
          canViewApprovals,
        },
        items: [],
        nextCursor: null,
        total: 0,
        counts: {
          boards: summaries.map((board) => ({
            id: board.id,
            title: board.title,
            role: board.role,
            pendingApprovals:
              board.role === "ADMIN" ? pendingOn(board.id) : null,
          })),
          approvals: { pending, decided: 0, total: pending },
          sessions: {
            total: 0,
            live: 0,
            active: 0,
            idle: 0,
            waiting: 0,
            stale: 0,
            paused: 0,
          },
          runs: { total: 0, applied: 0, reverted: 0 },
        },
        facets: {
          tokens: [],
          sessions: [],
          tokensTruncated: false,
          sessionsTruncated: false,
        },
        refreshedAt: Date.now(),
      });
    }
    if (path === "/api/v1/boards" && method === "GET") {
      return json(
        200,
        [...this.boards.values()]
          .filter((board) => !this.revoked.has(board.id))
          .map((board) => this.toSummary(board)),
      );
    }
    if (path === "/api/v1/boards" && method === "POST") {
      const { title } = (body ?? {}) as { title?: string };
      const board = emptyBoard(`board-${++this.boardCounter}a`, title ?? "");
      this.seed(board);
      return json(201, structuredClone(board));
    }
    if (path === "/api/v1/boards/import" && method === "POST") {
      const envelope = body as BoardExportFile;
      const imported: Board[] = [];
      for (const board of envelope.boards ?? []) {
        // Like the backend, import mints fresh ids; references follow.
        const clone = structuredClone(board);
        clone.id = `board-${++this.boardCounter}b`;
        this.seed(clone);
        imported.push(structuredClone(clone));
      }
      return json(201, imported);
    }

    const presenceMatch = /^\/api\/v1\/boards\/([^/]+)\/presence$/.exec(path);
    if (presenceMatch && method === "POST") {
      const { clientId } = (body ?? {}) as { clientId?: string };
      if (typeof clientId === "string") this.presencePings.push(clientId);
      return new Response(null, { status: 204 });
    }
    const eventsMatch = /^\/api\/v1\/boards\/([^/]+)\/events$/.exec(path);
    if (eventsMatch && method === "GET") {
      return this.events(
        eventsMatch[1],
        Number(searchParams.get("since") ?? 0),
      );
    }
    if (path === "/api/v1/users/me/events" && method === "GET") {
      return this.personalEvents();
    }
    // TASK-177.2 self-leave: the caller stops being a member. The board
    // leaves `GET /boards`, every board route answers 403 and the live
    // stream gets the same `membership: left` frame as the real server.
    const leaveMatch = /^\/api\/v1\/boards\/([^/]+)\/members\/me$/.exec(path);
    if (leaveMatch && method === "DELETE") {
      const boardId = leaveMatch[1];
      this.revoked.add(boardId);
      this.membersByBoard.delete(boardId);
      this.publishMembership(boardId, this.account.id, "left");
      return json(200, { status: "ok" });
    }
    const membersMatch = /^\/api\/v1\/boards\/([^/]+)\/members$/.exec(path);
    if (membersMatch && method === "GET") {
      return json(
        200,
        structuredClone(this.membersByBoard.get(membersMatch[1]) ?? []),
      );
    }
    // Non-enumerating invite: every address (unknown, known, already
    // pending) gets the same masked 201 — only an accepted member is a 409.
    if (membersMatch && method === "POST") {
      const { email = "", role = "MEMBER" } = (body ?? {}) as {
        email?: string;
        role?: BoardRole;
      };
      const address = email.trim().toLowerCase();
      const members = this.membersByBoard.get(membersMatch[1]) ?? [];
      if (members.some((member) => member.email.toLowerCase() === address)) {
        return json(409, { message: "User is already a board member" });
      }
      const masked: BoardMemberDto = {
        userId: "",
        displayName: null,
        email: address,
        role,
        expiresAt: null,
        avatarColor: null,
        avatarPath: null,
      };
      return json(201, masked);
    }
    // Compatibility read for the previous UI (pre-command-response
    // preimage); the current client only tries it on version skew.
    const labelAssignmentsMatch =
      /^\/api\/v1\/boards\/([^/]+)\/labels\/([^/]+)\/assignments$/.exec(path);
    if (labelAssignmentsMatch && method === "GET") {
      const board = this.boards.get(labelAssignmentsMatch[1]);
      if (board === undefined) return json(404, { message: "Board not found" });
      if (
        !board.labels.some((label) => label.id === labelAssignmentsMatch[2])
      ) {
        return json(404, { message: "Label not found" });
      }
      return json(
        200,
        Object.values(board.cards)
          .map((card) => ({
            cardId: card.id,
            index: card.labelIds.indexOf(labelAssignmentsMatch[2]),
            updatedAt: card.updatedAt,
          }))
          .filter((entry) => entry.index !== -1),
      );
    }

    // TASK-200.9 read model. The fake stores a full board and projects it,
    // which is enough for client hydration/pagination/detail tests.
    const summaryMatch = /^\/api\/v1\/boards\/([^/]+)\/summary$/.exec(path);
    if (summaryMatch && method === "GET") {
      const board = this.boards.get(summaryMatch[1]);
      if (board === undefined) return json(404, { message: "Board not found" });
      const limit = clampPageLimit(searchParams.get("limit"));
      return json(200, this.readSummary(board, limit));
    }
    const epicDetailMatch = /^\/api\/v1\/boards\/([^/]+)\/epics\/([^/]+)$/.exec(
      path,
    );
    if (epicDetailMatch && method === "GET") {
      const board = this.boards.get(epicDetailMatch[1]);
      if (board === undefined) return json(404, { message: "Board not found" });
      const epic = (board.epics ?? []).find(
        (entry) => entry.id === epicDetailMatch[2],
      );
      if (epic === undefined) return json(404, { message: "Epic not found" });
      const progress = boardEpicProgress(board).get(epic.id) ?? {
        total: 0,
        done: 0,
        open: 0,
      };
      return json(200, {
        boardId: board.id,
        epic,
        progress,
        seq: this.seqOf(board.id),
        atSeq: this.seqOf(board.id),
        aggregateRevision: this.seqOf(board.id),
      });
    }
    const detailMatch = /^\/api\/v1\/boards\/([^/]+)\/cards\/([^/]+)$/.exec(
      path,
    );
    if (detailMatch && method === "GET") {
      const board = this.boards.get(detailMatch[1]);
      if (board === undefined) return json(404, { message: "Board not found" });
      const card = board.cards[detailMatch[2]];
      if (card === undefined) return json(404, { message: "Card not found" });
      return json(200, this.readCardDetail(board, card));
    }
    const cardsMatch = /^\/api\/v1\/boards\/([^/]+)\/cards$/.exec(path);
    if (cardsMatch && method === "GET") {
      const board = this.boards.get(cardsMatch[1]);
      if (board === undefined) return json(404, { message: "Board not found" });
      const ids = searchParams.get("ids");
      if (ids !== null) {
        const detail: BoardCardDetailsDto = {
          boardId: board.id,
          cards: ids
            .split(",")
            .map((id) => board.cards[id])
            .filter((card): card is Card => card !== undefined)
            .map((card) => this.readCardDetail(board, card)),
          seq: this.seqOf(board.id),
          atSeq: this.seqOf(board.id),
          aggregateRevision: this.seqOf(board.id),
        };
        return json(200, detail);
      }
      const columnId = searchParams.get("columnId");
      const archived = searchParams.get("archived") === "1";
      const limit = clampPageLimit(searchParams.get("limit"));
      const offset = readFakeCursor(
        searchParams.get("cursor"),
        archived ? "ao" : "o",
      );
      const cards = archived
        ? Object.values(board.cards).filter(
            (card) => card.archivedAt !== undefined,
          )
        : Object.values(board.cards)
            .filter(
              (card) =>
                card.archivedAt === undefined &&
                board.columns
                  .find((column) => column.id === columnId)
                  ?.cardIds.includes(card.id) === true,
            )
            .sort((a, b) => {
              const column = board.columns.find((entry) =>
                entry.cardIds.includes(a.id),
              );
              return (
                (column?.cardIds.indexOf(a.id) ?? 0) -
                (column?.cardIds.indexOf(b.id) ?? 0)
              );
            });
      const page = cards.slice(offset, offset + limit);
      const next = offset + limit < cards.length ? offset + limit : null;
      const body: BoardCardPageDto = {
        boardId: board.id,
        columnId: columnId ?? null,
        archived,
        cards: page.map((card) => this.readSummaryCard(board, card)),
        nextCursor:
          next === null
            ? null
            : encodeFakeCursor(archived ? { ao: next } : { o: next }),
        hasMore: next !== null,
        total: cards.length,
        seq: this.seqOf(board.id),
        atSeq: this.seqOf(board.id),
        aggregateRevision: this.seqOf(board.id),
      };
      return json(200, body);
    }

    const exportMatch = /^\/api\/v1\/boards\/([^/]+)\/export$/.exec(path);
    if (exportMatch && method === "GET") {
      const board = this.boards.get(exportMatch[1]);
      if (!board) return json(404, { message: "Board not found" });
      return json(200, {
        app: "janosik",
        schemaVersion: 4,
        exportedAt: Date.now(),
        boards: [structuredClone(board)],
      });
    }
    const boardMatch = /^\/api\/v1\/boards\/([^/]+)$/.exec(path);
    if (boardMatch) {
      const boardId = boardMatch[1];
      if (method === "GET") {
        const board = this.boards.get(boardId);
        return board
          ? json(200, structuredClone(board), {
              "X-Board-Seq": String(this.seqOf(boardId)),
            })
          : json(404, { message: "Board not found" });
      }
      if (method === "DELETE") {
        this.boards.delete(boardId);
        return json(200, { status: "ok" });
      }
    }
    if (path === "/api/v1/invitations" && method === "GET") {
      return json(200, structuredClone(this.invitations));
    }
    const invitationMatch =
      /^\/api\/v1\/invitations\/([^/]+)\/(accept|decline)$/.exec(path);
    if (invitationMatch && method === "POST") {
      const index = this.invitations.findIndex(
        (row) => row.id === invitationMatch[1],
      );
      if (index === -1) return json(404, { message: "Invitation not found" });
      this.invitations.splice(index, 1);
      return json(200, { status: "ok" });
    }

    const commentsMatch = /^\/api\/v1\/cards\/([^/]+)\/comments$/.exec(path);
    if (commentsMatch !== null) {
      const cardId = commentsMatch[1];
      if (method === "GET") {
        const kind = searchParams.get("kind");
        const list = this.commentsByCard.get(cardId) ?? [];
        const filtered =
          kind !== null ? list.filter((c) => c.kind === kind) : list;
        return json(200, this.pageOf(filtered, searchParams));
      }
      if (method === "POST") {
        const { text, kind } = (body ?? {}) as {
          text?: string;
          kind?: CommentKind;
        };
        const comment: CommentDto = {
          id: `comment-${++this.commentCounter}`,
          cardId,
          authorId: this.account.id,
          text: text ?? "",
          kind: kind ?? "note",
          actorType: "human",
          apiTokenId: null,
          agentSessionId: null,
          agentName: null,
          createdAt: Date.now(),
        };
        const list = this.commentsByCard.get(cardId) ?? [];
        list.unshift(comment);
        this.commentsByCard.set(cardId, list);
        return json(201, structuredClone(comment));
      }
    }
    const deleteCommentMatch = /^\/api\/v1\/comments\/([^/]+)$/.exec(path);
    const revisionMatch = /^\/api\/v1\/comments\/([^/]+)\/revisions$/.exec(
      path,
    );
    if (revisionMatch !== null && method === "GET") {
      const commentId = revisionMatch[1];
      const live = [...this.commentsByCard.values()].some((list) =>
        list.some((comment) => comment.id === commentId),
      );
      // The real route serves a live comment only; a deleted row answers 404.
      if (!live) return json(404, { message: "Comment not found" });
      const reason = this.historyReasonByComment.get(commentId) ?? null;
      return json(200, {
        ...this.pageOf(
          this.revisionsByComment.get(commentId) ?? [],
          searchParams,
        ),
        historyIncomplete: reason !== null,
        historyIncompleteReason: reason,
      });
    }
    if (deleteCommentMatch !== null && method === "PATCH") {
      const { text, kind } = (body ?? {}) as {
        text?: string;
        kind?: CommentKind;
      };
      if (text === undefined && kind === undefined) {
        return json(400, { message: "text or kind is required" });
      }
      const trimmed = text === undefined ? undefined : text.trim();
      if (
        trimmed !== undefined &&
        (trimmed.length === 0 || trimmed.length > LIMITS.comment)
      ) {
        return json(400, { message: "text is invalid", field: "text" });
      }
      if (kind !== undefined && !COMMENT_KINDS.includes(kind)) {
        return json(400, { message: "kind is invalid", field: "kind" });
      }
      for (const list of this.commentsByCard.values()) {
        const comment = list.find((item) => item.id === deleteCommentMatch[1]);
        if (comment === undefined) continue;
        if (comment.authorId !== this.account.id) {
          return json(403, {
            message: "Only the author can edit a comment",
            code: "scope_denied",
          });
        }
        if (trimmed !== undefined && comment.text !== trimmed) {
          comment.text = trimmed;
          // TASK-185.1: editedAt belongs to a real text change; a kind-only
          // save does not move it.
          comment.editedAt = Date.now();
        }
        if (kind !== undefined) comment.kind = kind;
        return json(200, structuredClone(comment));
      }
      return json(404, { message: "Comment not found" });
    }
    if (deleteCommentMatch !== null && method === "DELETE") {
      for (const list of this.commentsByCard.values()) {
        const index = list.findIndex(
          (comment) => comment.id === deleteCommentMatch[1],
        );
        if (index !== -1) {
          list.splice(index, 1);
          return json(200, { status: "ok" });
        }
      }
      return json(404, { message: "Comment not found" });
    }
    const cardActivityMatch = /^\/api\/v1\/cards\/([^/]+)\/activity$/.exec(
      path,
    );
    if (cardActivityMatch !== null && method === "GET") {
      return json(
        200,
        this.pageOf(
          this.activityByCard.get(cardActivityMatch[1]) ?? [],
          searchParams,
        ),
      );
    }

    // TASK-166.1 agent sessions: read-only list/detail plus the TASK-166.3
    // pause/resume and the ADMIN end flow used by the agents console tests.
    const sessionsMatch = /^\/api\/v1\/boards\/([^/]+)\/agent-sessions$/.exec(
      path,
    );
    if (sessionsMatch !== null && method === "GET") {
      const boardId = sessionsMatch[1];
      const active = searchParams.get("active");
      const rows = this.agentSessions.filter(
        (session) =>
          session.boardId === boardId &&
          (active !== "1" || session.endedAt === null),
      );
      return json(200, structuredClone(rows));
    }
    const sessionMatch =
      /^\/api\/v1\/boards\/([^/]+)\/agent-sessions\/([^/]+)$/.exec(path);
    if (sessionMatch !== null && method === "GET") {
      const row = this.agentSessions.find(
        (session) =>
          session.boardId === sessionMatch[1] && session.id === sessionMatch[2],
      );
      return row === undefined
        ? json(404, { message: "Agent session not found" })
        : json(200, structuredClone(row));
    }
    const sessionActionMatch =
      /^\/api\/v1\/boards\/([^/]+)\/agent-sessions\/([^/]+)\/(pause|resume|end)$/.exec(
        path,
      );
    if (sessionActionMatch !== null && method === "POST") {
      const row = this.agentSessions.find(
        (session) =>
          session.boardId === sessionActionMatch[1] &&
          session.id === sessionActionMatch[2],
      );
      if (row === undefined) {
        return json(404, { message: "Agent session not found" });
      }
      const payload = (body ?? {}) as {
        reason?: string;
        status?: AgentSessionDto["status"];
        summary?: string;
      };
      if (sessionActionMatch[3] === "pause") {
        row.paused = true;
        row.pausedAt = Date.now();
        row.pausedBy = this.account.id;
        row.pausedReason = payload.reason ?? null;
        row.pauseScope = "session";
      } else if (sessionActionMatch[3] === "resume") {
        row.paused = false;
        row.pausedAt = null;
        row.pausedBy = null;
        row.pausedReason = null;
        row.pauseScope = null;
      } else {
        row.status = payload.status ?? "completed";
        row.endedAt = Date.now();
        row.endReason = row.status;
        row.paused = false;
        row.pausedAt = null;
        row.pauseScope = null;
        if (payload.summary !== undefined) row.summary = payload.summary;
      }
      return json(200, structuredClone(row));
    }

    const commandMatch = /^\/api\/v1\/boards\/([^/]+)\/commands$/.exec(path);
    if (commandMatch && method === "POST") {
      return this.command(commandMatch[1], body as CommandRequest);
    }
    return json(404, { message: `No route for ${method} ${path}` });
  }

  /**
   * Cursor pagination for the TASK-37 feeds: `cursor` is the next index, the
   * page size is `limit` (default 50, max 100) — newest-first like production.
   */
  private pageOf<T>(
    items: readonly T[],
    searchParams: URLSearchParams,
  ): { items: T[]; nextCursor: string | null } {
    const limitRaw = Number(searchParams.get("limit") ?? 50);
    const limit =
      Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 50;
    const startRaw = Number(searchParams.get("cursor") ?? 0);
    const start = Number.isInteger(startRaw) && startRaw > 0 ? startRaw : 0;
    const page = items.slice(start, start + limit);
    const end = start + page.length;
    return {
      items: structuredClone([...page]),
      nextCursor: end < items.length ? String(end) : null,
    };
  }

  /** `GET /boards/:id/events` — backlog from `since`, then live frames. */
  private events(boardId: string, since: number): Response {
    const backlog = (this.eventLog.get(boardId) ?? []).filter(
      (event) => event.seq > since,
    );
    const truncated = backlog.length > this.maxCatchUp;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        // The real server's connection handshake: the command backlog first
        // (or `resync` when the gap is past the catch-up cap), then the
        // current presence roster (TASK-36).
        if (truncated) {
          controller.enqueue(encodeEvent({ type: "resync" }));
        } else {
          for (const event of backlog) controller.enqueue(encodeEvent(event));
        }
        if (this.initialPresence.length > 0) {
          controller.enqueue(
            encodeEvent({
              type: "presence",
              op: "sync",
              users: this.initialPresence,
            }),
          );
        }
        const streams = this.eventStreams.get(boardId) ?? new Set();
        streams.add(controller);
        this.eventStreams.set(boardId, streams);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }

  /** `GET /users/me/events` — an open personal stream (INBOX-09). */
  private personalEvents(): Response {
    const streams = this.personalStreams;
    let registered: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        registered = controller;
        streams.add(controller);
      },
      cancel: () => {
        if (registered !== null) streams.delete(registered);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }

  /** Apply one command like the backend: reducer + versions + idempotency. */
  private async command(
    boardId: string,
    request: CommandRequest,
  ): Promise<Response> {
    if (this.nextFailure !== null) {
      const failure = this.nextFailure;
      this.nextFailure = null;
      return json(failure.status, failure.body);
    }
    const stored = this.commands.get(request.commandId);
    if (stored !== undefined) return json(200, stored);
    if (this.commitGate !== null) await this.commitGate;

    // The real server's boundary check (S-3 slipped through because this
    // fake never ran it): a malformed action is a 400 with the field path,
    // and only the validated action is applied and echoed.
    const validation = validateBoardAction(request.action);
    if (!validation.ok) {
      return json(400, {
        message: `Invalid command (${validation.field}): ${validation.message}`,
        field: validation.field,
      });
    }

    const board = this.boards.get(boardId);
    if (board === undefined) return json(404, { message: "Board not found" });

    const currentVersion = this.seq.get(boardId) ?? 0;
    for (const [key, expected] of Object.entries(
      request.ifMatchVersions ?? {},
    )) {
      if (this.versionOf(boardId, key) !== expected) {
        return json(409, { conflict: "version", currentVersion });
      }
    }

    const action = validation.action;
    // TASK-200.9: the real server snapshots a DELETE_LABEL's assignments
    // inside the command transaction; the fake captures them from the
    // pre-command board before applying.
    const labelPreimage =
      action.type === "DELETE_LABEL"
        ? {
            labelAssignments: Object.values(board.cards)
              .map((card) => ({
                cardId: card.id,
                index: card.labelIds.indexOf(action.labelId),
                updatedAt: card.updatedAt,
              }))
              .filter((entry) => entry.index !== -1)
              .sort(
                (left, right) =>
                  left.index - right.index ||
                  left.cardId.localeCompare(right.cardId),
              ),
          }
        : undefined;
    const after =
      boardReducer(
        [structuredClone(board)],
        { ...action, boardId } as BoardAction,
        {
          withActivity: false,
        },
      )[0] ?? board;
    this.boards.set(boardId, after);
    const versions = this.bumpTouched(boardId, action);
    // Committed commands are echoed to every open stream before the HTTP
    // response — own echoes included, exactly like the production server.
    const seq = this.recordEvent(
      boardId,
      { ...action, boardId } as BoardAction,
      this.account.id,
      touchesOf(boardId, action),
      request.commandId,
    );
    const response: CommandResponse = {
      seq,
      versions,
      ...(labelPreimage !== undefined && this.emitLabelPreimage
        ? { preimage: labelPreimage }
        : {}),
    };
    this.commands.set(request.commandId, response);
    if (this.commandGate !== null) await this.commandGate;
    return json(200, response);
  }

  private bumpTouched(
    boardId: string,
    action: BoardAction,
  ): Record<string, number> {
    const record = action as unknown as Record<string, unknown>;
    const keys = new Set<string>();
    for (const [field, prefix] of TOUCH_FIELDS) {
      const value = record[field];
      if (typeof value === "string") keys.add(`${prefix}:${value}`);
    }
    if (keys.size === 0) keys.add(`board:${boardId}`);
    const map = this.versions.get(boardId) ?? new Map<string, number>();
    for (const key of keys) map.set(key, (map.get(key) ?? 0) + 1);
    this.versions.set(boardId, map);
    return Object.fromEntries(map);
  }

  private publicUser(): AuthUserDto {
    return {
      id: this.account.id,
      email: this.account.email,
      displayName: this.account.displayName,
      avatarColor: this.account.avatarColor,
      avatarPath: null,
      ...(this.account.notifyAttention === false
        ? { notifyAttention: false }
        : {}),
      ...(this.account.notifyMentions === false
        ? { notifyMentions: false }
        : {}),
      createdAt: this.account.createdAt,
      emailVerifiedAt: this.emailVerified ? this.account.createdAt : null,
    };
  }

  /** TASK-200.9: project the fake's full board into the summary DTO. */
  private readSummary(board: Board, limit: number): BoardReadSummaryDto {
    const role = this.roles.get(board.id) ?? this.role;
    const columns = board.columns.map((column) => {
      const ids = column.cardIds.filter((id) => board.cards[id] !== undefined);
      const page = ids
        .slice(0, limit)
        .map((id) => this.readSummaryCard(board, board.cards[id]));
      return {
        id: column.id,
        title: column.title,
        count: ids.length,
        archivedCount: Object.values(board.cards).filter(
          (card) =>
            card.archivedAt !== undefined &&
            (card.archivedFromColumnId === column.id ||
              board.columns.find((entry) => entry.cardIds.includes(card.id))
                ?.id === column.id),
        ).length,
        wipLimit: column.wipLimit ?? null,
        ...(column.accent !== undefined ? { accent: column.accent } : {}),
        createdAt: column.createdAt,
        cardIds: ids,
        cards: page,
        nextCursor:
          ids.length > limit
            ? encodeFakeCursor({ o: limit, c: column.id })
            : null,
        hasMore: ids.length > limit,
      };
    });
    const archived = Object.values(board.cards).filter(
      (card) => card.archivedAt !== undefined,
    );
    const archivedPage = archived
      .slice(0, limit)
      .map((card) => this.readSummaryCard(board, card));
    const progress = boardEpicProgress(board);
    return {
      board: {
        id: board.id,
        title: board.title,
        createdAt: board.createdAt,
        updatedAt: board.updatedAt,
        ...(board.archivedAt !== undefined
          ? { archivedAt: board.archivedAt }
          : {}),
        ...(board.columnStyle !== undefined
          ? { columnStyle: board.columnStyle }
          : {}),
        ...(board.workflow !== undefined ? { workflow: board.workflow } : {}),
        ...(board.workflowInvalid === true
          ? { workflowInvalid: true as const }
          : {}),
        ...(board.agentPolicy !== undefined
          ? { agentPolicy: board.agentPolicy }
          : {}),
        ...(board.agentsPausedAt !== undefined
          ? {
              agentsPausedAt: board.agentsPausedAt,
              ...(board.agentsPausedBy !== undefined
                ? { agentsPausedBy: board.agentsPausedBy }
                : {}),
              ...(board.agentsPauseReason !== undefined
                ? { agentsPauseReason: board.agentsPauseReason }
                : {}),
            }
          : {}),
        role,
      },
      columns,
      labels: board.labels.map((label) => ({ ...label })),
      epics: (board.epics ?? []).map(
        ({ description: _description, ...epic }) => ({
          ...epic,
          progress: progress.get(epic.id)!,
        }),
      ),
      limits: {
        cardsPerColumn: LIMITS.cardsPerColumn,
        columns: LIMITS.columnsPerBoard,
      },
      archivedCardIds: archived.map((card) => card.id),
      archivedCards: archivedPage,
      archivedNextCursor:
        archived.length > limit ? encodeFakeCursor({ ao: limit }) : null,
      firstPageLimit: limit,
      seq: this.seqOf(board.id),
      atSeq: this.seqOf(board.id),
      aggregateRevision: this.seqOf(board.id),
      readModel: "v1",
    };
  }

  private readSummaryCard(board: Board, card: Card): BoardCardSummaryDto {
    const items = (card.checklists ?? []).flatMap((list) => list.items);
    let linkCount = 0;
    let blocked = false;
    for (const other of Object.values(board.cards)) {
      for (const link of other.links ?? []) {
        if (other.id === card.id && board.cards[link.targetCardId]) {
          linkCount += 1;
        }
        if (link.targetCardId === card.id) {
          linkCount += 1;
          if (link.type === "blocks" && other.archivedAt === undefined) {
            blocked = true;
          }
        }
      }
    }
    return {
      id: card.id,
      title: card.title,
      ...(card.epicId !== undefined ? { epicId: card.epicId } : {}),
      columnId:
        board.columns.find((column) => column.cardIds.includes(card.id))?.id ??
        card.archivedFromColumnId ??
        "",
      position: 0,
      version: 0,
      descriptionChars: card.description?.length ?? 0,
      checklistItemCount: items.length,
      checklistDoneCount: items.filter((item) => item.done).length,
      linkCount,
      blocked,
      labelIds: [...card.labelIds],
      ...(card.dueDate !== undefined ? { dueDate: card.dueDate } : {}),
      ...(card.priority !== undefined ? { priority: card.priority } : {}),
      ...(card.assigneeId !== undefined ? { assigneeId: card.assigneeId } : {}),
      ...(card.claimedBy !== undefined ? { claimedBy: card.claimedBy } : {}),
      ...(card.claimedByTokenId !== undefined
        ? { claimedByTokenId: card.claimedByTokenId }
        : {}),
      ...(card.claimedBySessionId !== undefined
        ? { claimedBySessionId: card.claimedBySessionId }
        : {}),
      ...(card.leaseUntil !== undefined ? { leaseUntil: card.leaseUntil } : {}),
      ...(card.cover !== undefined ? { cover: card.cover } : {}),
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
      ...(card.lastActorId !== undefined
        ? { lastActorId: card.lastActorId }
        : {}),
      ...(card.attachmentCount !== undefined
        ? { attachmentCount: card.attachmentCount }
        : {}),
      ...(card.archivedAt !== undefined
        ? {
            archivedAt: card.archivedAt,
            ...(card.archivedFromColumnId !== undefined
              ? { archivedFromColumnId: card.archivedFromColumnId }
              : {}),
          }
        : {}),
    };
  }

  private readCardDetail(board: Board, card: Card): BoardCardDetailDto {
    const summary = this.readSummaryCard(board, card);
    return {
      boardId: board.id,
      columnId: summary.columnId,
      card: structuredClone(card),
      version: 0,
      linkCount: summary.linkCount,
      blocked: summary.blocked,
      incomingLinks: Object.values(board.cards).flatMap((source) =>
        (source.links ?? [])
          .filter((link) => link.targetCardId === card.id)
          .map((link) => ({
            id: link.id,
            type: link.type,
            fromCardId: source.id,
            fromArchived: source.archivedAt !== undefined,
          })),
      ),
      seq: this.seqOf(board.id),
      atSeq: this.seqOf(board.id),
      aggregateRevision: this.seqOf(board.id),
    };
  }

  private toSummary(board: Board): BoardSummary {
    return {
      id: board.id,
      title: board.title,
      ...(board.archivedAt !== undefined
        ? { archivedAt: board.archivedAt }
        : {}),
      counters: {
        cards: Object.keys(board.cards).length,
        columns: board.columns.length,
      },
      role: this.roles.get(board.id) ?? this.role,
    };
  }

  private session(): AuthResponseDto {
    return { accessToken: "access-token-1", user: this.publicUser() };
  }
}

/** Page size bounds for the fake read model (matches the DTO contract). */
function clampPageLimit(raw: string | null): number {
  const parsed = raw === null ? 50 : Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return 50;
  return Math.min(parsed, 100);
}

function encodeFakeCursor(value: Record<string, number | string>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function readFakeCursor(raw: string | null, key: "o" | "ao"): number {
  if (raw === null) return 0;
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const value = parsed[key];
    return typeof value === "number" && Number.isSafeInteger(value)
      ? Math.max(0, value)
      : 0;
  } catch {
    return 0;
  }
}

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** One `data:` frame, exactly like Nest's `@Sse` serializer writes it. */
function encodeEvent(event: BoardSseEvent | UserSseEvent): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
}

export function emptyBoard(id: string, title: string): Board {
  return {
    id,
    title,
    columns: [],
    cards: {},
    labels: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

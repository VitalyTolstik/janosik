import {
  createContext,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  ActivitySseEvent,
  AgentSseEvent,
  ApprovalSseEvent,
  Board,
  BoardAction,
  BoardMemberDto,
  PresenceSseEvent,
  PresenceUser,
  RunSseEvent,
} from "@janosik/shared";

import { CommitStore } from "@/store/commit-store";

/**
 * Live collaboration state (TASK-36): who is connected, who changed what,
 * and the board's member directory.
 *
 * Three tiny state stores instead of one more React state tree, for one
 * reason: render isolation. An avatar appearing in the header or a foreign
 * highlight ring fading on one card must not re-render the board — every
 * consumer subscribes narrowly (one board roster, one entity, one member row)
 * through `useSyncExternalStore`, and the stores notify only the keys that
 * actually changed. `BoardProvider` owns one instance per lifetime and hands
 * it out through this context, so nothing lives past a logout. A fourth
 * member, `ActivityStore` (TASK-37), fans comment frames out to the open
 * card; it keeps only per-board deletion stamps so a cached feed can reject
 * rows that predate a deletion it missed while idle.
 */

/** How long a foreign change keeps its highlight ring on screen. */
export const FOREIGN_HIGHLIGHT_MS = 2_000;

const EMPTY_USERS: PresenceUser[] = [];

function samePresence(a: PresenceUser[], b: readonly PresenceUser[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (user, i) =>
        user.id === b[i].id &&
        user.displayName === b[i].displayName &&
        user.avatarColor === b[i].avatarColor &&
        // A changed avatar image is a visible change too (A6): without this
        // an `update` that only swaps `avatarPath` is dropped as "identical".
        user.avatarPath === b[i].avatarPath,
    )
  );
}

/** Who is on a board right now, per board (TASK-36 presence SSE). */
export class PresenceStore {
  private readonly byBoard = new Map<string, PresenceUser[]>();
  private readonly listeners = new Set<() => void>();

  set(boardId: string, users: readonly PresenceUser[]): void {
    const previous = this.byBoard.get(boardId);
    if (previous && samePresence(previous, users)) return;
    this.byBoard.set(boardId, [...users]);
    this.emit();
  }

  /**
   * Apply a presence event (TASK-36): `sync` replaces the roster, while
   * `join`/`leave`/`update` mutate it in place. Deltas keep the per-event
   * cost O(1) instead of re-shipping the whole roster to every client.
   */
  apply(boardId: string, event: PresenceSseEvent): void {
    if (event.op === "sync") {
      this.set(boardId, event.users);
      return;
    }
    const current = this.byBoard.get(boardId) ?? [];
    let next: PresenceUser[];
    if (event.op === "leave") {
      next = current.filter((user) => user.id !== event.userId);
    } else {
      const index = current.findIndex((user) => user.id === event.user.id);
      next =
        index === -1
          ? [...current, event.user]
          : current.map((user) =>
              user.id === event.user.id ? event.user : user,
            );
    }
    if (samePresence(current, next)) return;
    this.byBoard.set(boardId, next);
    this.emit();
  }

  get(boardId: string | undefined): PresenceUser[] {
    if (boardId === undefined) return EMPTY_USERS;
    return this.byBoard.get(boardId) ?? EMPTY_USERS;
  }

  clear(): void {
    if (this.byBoard.size === 0) return;
    this.byBoard.clear();
    this.emit();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** The last known author of an entity's change, and its transient ring. */
export interface EntityAttribution {
  boardId: string;
  userId: string;
  /** When the change happened (ms) — the relative time next to the avatar. */
  at: number;
  /** True while the entity wears the foreign-change highlight. */
  highlight: boolean;
}

/**
 * Who last changed an entity (TASK-36 attribution).
 *
 * Three feeds write here: server aggregates seed it (`Card.lastActorId`),
 * local dispatches stamp the current user, and foreign SSE commands stamp
 * the command's `actorId` while raising the 2 s highlight. The highlight
 * clears itself on a timer; the attribution stays for the session, so a
 * card keeps its author's face until the tab is closed or a reload seeds
 * the same value from the database.
 */
export class AttributionStore {
  private readonly map = new Map<string, EntityAttribution>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Map<string, Set<() => void>>();

  /** Record `userId` as the author of every entity id. */
  stamp(
    boardId: string,
    userId: string,
    ids: readonly string[],
    options: { at?: number; highlight?: boolean } = {},
  ): void {
    const at = options.at ?? Date.now();
    const highlight = options.highlight === true;
    for (const id of ids) {
      this.write(id, { boardId, userId, at, highlight });
    }
  }

  /** Seed from a server aggregate — no highlight, `updatedAt` as the time. */
  seed(board: Board): void {
    for (const card of Object.values(board.cards)) {
      if (!card.lastActorId) continue;
      this.write(card.id, {
        boardId: board.id,
        userId: card.lastActorId,
        at: card.updatedAt,
        highlight: false,
      });
    }
  }

  get(entityId: string): EntityAttribution | undefined {
    return this.map.get(entityId);
  }

  subscribe(entityId: string, listener: () => void): () => void {
    let listeners = this.listeners.get(entityId);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(entityId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(entityId);
    };
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const keys = [...this.map.keys()];
    this.map.clear();
    for (const key of keys) this.notify(key);
  }

  private write(entityId: string, next: EntityAttribution): void {
    const pending = this.timers.get(entityId);
    if (pending !== undefined) {
      clearTimeout(pending);
      this.timers.delete(entityId);
    }
    const previous = this.map.get(entityId);
    if (
      previous &&
      previous.userId === next.userId &&
      previous.at === next.at &&
      previous.highlight === next.highlight
    ) {
      return;
    }
    this.map.set(entityId, next);
    this.notify(entityId);
    if (next.highlight) {
      this.timers.set(
        entityId,
        setTimeout(() => {
          this.timers.delete(entityId);
          const current = this.map.get(entityId);
          if (!current || !current.highlight) return;
          this.map.set(entityId, { ...current, highlight: false });
          this.notify(entityId);
        }, FOREIGN_HIGHLIGHT_MS),
      );
    }
  }

  private notify(entityId: string): void {
    for (const listener of [...(this.listeners.get(entityId) ?? [])])
      listener();
  }
}

/**
 * Board member directory: `userId → profile` for names and avatars.
 *
 * Consumers subscribe narrowly (TASK-150, C4): one user id, one board roster,
 * or the global version. A membership change previously bumped one global
 * version, and every card that showed an assignee re-rendered — a second full
 * board render for a directory refresh that changed nothing visible.
 */
export class MembersStore {
  private readonly byBoard = new Map<string, Map<string, BoardMemberDto>>();
  private version = 0;
  private readonly listeners = new Set<() => void>();
  private readonly boardListeners = new Map<string, Set<() => void>>();
  private readonly boardVersions = new Map<string, number>();
  private readonly userListeners = new Map<string, Set<() => void>>();

  set(boardId: string, members: readonly BoardMemberDto[]): void {
    const previous = this.byBoard.get(boardId);
    const byUser = new Map<string, BoardMemberDto>();
    for (const member of members) {
      const before = previous?.get(member.userId);
      // Keep the previous object when the row is unchanged, so a
      // `useSyncExternalStore` snapshot stays identical across a reload.
      byUser.set(
        member.userId,
        before !== undefined && sameMember(before, member) ? before : member,
      );
    }
    this.byBoard.set(boardId, byUser);

    // Notify only the keys whose profile actually changed. A directory load
    // that only touches other users leaves this card's render untouched.
    const touchedUsers = new Set<string>();
    for (const [userId, member] of byUser) {
      if (!sameMember(previous?.get(userId), member)) touchedUsers.add(userId);
    }
    for (const userId of previous?.keys() ?? []) {
      if (!byUser.has(userId)) touchedUsers.add(userId);
    }
    // A no-op reload must not wake every board-level subscriber (TASK-156).
    if (touchedUsers.size === 0) return;
    this.version += 1;
    this.boardVersions.set(boardId, this.getBoardVersion(boardId) + 1);
    for (const userId of touchedUsers) {
      this.notify(this.userListeners, `${boardId}:${userId}`);
    }
    this.notify(this.boardListeners, boardId);
    this.emit();
  }

  get(boardId: string | undefined, userId: string | null | undefined) {
    if (boardId === undefined || !userId) return undefined;
    return this.byBoard.get(boardId)?.get(userId);
  }

  /** Every accepted member of the board (row order as loaded). */
  list(boardId: string | undefined): BoardMemberDto[] {
    if (boardId === undefined) return [];
    const map = this.byBoard.get(boardId);
    return map ? [...map.values()] : [];
  }

  clear(): void {
    if (this.byBoard.size === 0) return;
    const boards = [...this.byBoard.keys()];
    this.byBoard.clear();
    this.version += 1;
    for (const boardId of boards) {
      this.boardVersions.set(boardId, this.getBoardVersion(boardId) + 1);
    }
    for (const boardId of boards) this.notify(this.boardListeners, boardId);
    for (const key of [...this.userListeners.keys()]) {
      this.notify(this.userListeners, key);
    }
    this.emit();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** One user's profile on one board (narrow per-key subscription). */
  subscribeUser(
    boardId: string | undefined,
    userId: string | null | undefined,
    listener: () => void,
  ): () => void {
    if (boardId === undefined || !userId) return () => undefined;
    return this.add(this.userListeners, `${boardId}:${userId}`, listener);
  }

  /** The whole roster of one board. */
  subscribeBoard(
    boardId: string | undefined,
    listener: () => void,
  ): () => void {
    if (boardId === undefined) return () => undefined;
    return this.add(this.boardListeners, boardId, listener);
  }

  /** Snapshot for `useSyncExternalStore`: a counter, not the map itself. */
  getVersion = (): number => this.version;

  /** Per-board counter, so one board's roster load does not wake another. */
  getBoardVersion = (boardId: string | undefined): number =>
    boardId === undefined ? 0 : (this.boardVersions.get(boardId) ?? 0);

  private add(
    map: Map<string, Set<() => void>>,
    key: string,
    listener: () => void,
  ): () => void {
    let listeners = map.get(key);
    if (!listeners) {
      listeners = new Set();
      map.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) map.delete(key);
    };
  }

  private notify(map: Map<string, Set<() => void>>, key: string): void {
    for (const listener of [...(map.get(key) ?? [])]) listener();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** Same directory row? Compared field by field so a reload is quiet. */
function sameMember(a: BoardMemberDto | undefined, b: BoardMemberDto): boolean {
  return (
    a !== undefined &&
    a.userId === b.userId &&
    a.displayName === b.displayName &&
    a.email === b.email &&
    a.role === b.role &&
    a.expiresAt === b.expiresAt &&
    a.avatarColor === b.avatarColor &&
    a.avatarPath === b.avatarPath
  );
}

const NO_DELETIONS: ReadonlyMap<string, number> = new Map();

/**
 * Fan-out of `type: "activity"` SSE frames (TASK-37): comments arriving on
 * an open board. Frames go to the mounted listeners (an open card dialog, the
 * shared activity feed), and their views refetch what they need through the
 * REST API.
 *
 * Comment deletions are the exception: they are recorded per board before the
 * fan-out, because a cached feed may have no listener while Watch/Activity are
 * closed. When it reopens it reconciles the cached page (and any response that
 * was already in flight) against these tombstones instead of briefly showing
 * text the server has already deleted.
 */
export class ActivityStore {
  private readonly listeners = new Set<(event: ActivitySseEvent) => void>();
  private readonly recovery = new Set<(boardId: string) => void>();

  /** Events outside the command log cannot be replayed after a disconnect. */
  recover(boardId: string): void {
    for (const listener of [...this.recovery]) listener(boardId);
  }

  onRecovery(listener: (boardId: string) => void): () => void {
    this.recovery.add(listener);
    return () => this.recovery.delete(listener);
  }
  /** boardId → commentId → deletion generation (kept for the session). */
  private readonly deletions = new Map<string, Map<string, number>>();
  private readonly deletionVersions = new Map<string, number>();

  publish(event: ActivitySseEvent): void {
    if (event.kind === "comment_deleted") {
      const commentId = event.commentId ?? event.detail;
      if (commentId) this.noteCommentDeleted(event.boardId, commentId);
    }
    for (const listener of [...this.listeners]) listener(event);
  }

  /** Record a comment deletion and return its monotonically rising stamp. */
  noteCommentDeleted(boardId: string, commentId: string): number {
    const generation = this.getDeletionVersion(boardId) + 1;
    this.deletionVersions.set(boardId, generation);
    let deleted = this.deletions.get(boardId);
    if (deleted === undefined) {
      deleted = new Map();
      this.deletions.set(boardId, deleted);
    }
    deleted.set(commentId, generation);
    return generation;
  }

  /**
   * Deleted comment ids for one board. Entries stay for the session so an
   * older response can still be recognised as stale after a restore; a fresh
   * response is authoritative through its own deletion generation, which is
   * why a restored row becomes visible without dropping the tombstone.
   */
  getDeletedComments(boardId: string): ReadonlyMap<string, number> {
    return this.deletions.get(boardId) ?? NO_DELETIONS;
  }

  /** Latest deletion stamp for one board; `0` before the first deletion. */
  getDeletionVersion(boardId: string): number {
    return this.deletionVersions.get(boardId) ?? 0;
  }

  subscribe = (listener: (event: ActivitySseEvent) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  clear(): void {
    this.listeners.clear();
    this.recovery.clear();
    this.deletions.clear();
    this.deletionVersions.clear();
  }
}

/** Board-level pause state carried by an `agent` SSE frame. */
export interface LiveBoardPause {
  paused: boolean;
  at: number | null;
  reason: string | null;
}

/**
 * Approval and agent control-plane frames (TASK-166.14).
 *
 * Two kinds of state live here:
 * - a fan-out of approval/agent events, so the approvals queue and the pause
 *   panel can refetch without a full-page reload;
 * - the live board pause flag. The aggregate carries the durable stamp, but a
 *   second tab must learn about pause/resume from SSE before its next snapshot.
 *
 * Events are board-scoped by the stream, so no board id is needed on the
 * approval frame itself; the agent store keys pause state by board id anyway.
 */
export class AgentControlStore {
  private readonly approvalListeners = new Set<
    (event: ApprovalSseEvent) => void
  >();
  private readonly agentListeners = new Set<(event: AgentSseEvent) => void>();
  private readonly runListeners = new Set<(event: RunSseEvent) => void>();
  private readonly boardPause = new Map<string, LiveBoardPause>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  publishApproval(event: ApprovalSseEvent): void {
    for (const listener of [...this.approvalListeners]) listener(event);
  }

  publishAgent(boardId: string, event: AgentSseEvent): void {
    if (event.scope === "board") {
      this.writeBoardPause(boardId, {
        paused: event.op === "paused",
        at: event.at,
        reason: null,
      });
    }
    for (const listener of [...this.agentListeners]) listener(event);
  }

  /** A run-level lifecycle frame (TASK-166.7/166.15 `run.reverted`). */
  publishRun(event: RunSseEvent): void {
    for (const listener of [...this.runListeners]) listener(event);
  }

  setBoardPause(boardId: string, state: LiveBoardPause): void {
    this.writeBoardPause(boardId, state);
  }

  getBoardPause(boardId: string | undefined): LiveBoardPause | undefined {
    return boardId === undefined ? undefined : this.boardPause.get(boardId);
  }

  subscribeApproval = (
    listener: (event: ApprovalSseEvent) => void,
  ): (() => void) => {
    this.approvalListeners.add(listener);
    return () => this.approvalListeners.delete(listener);
  };

  subscribeAgent = (listener: (event: AgentSseEvent) => void): (() => void) => {
    this.agentListeners.add(listener);
    return () => this.agentListeners.delete(listener);
  };

  subscribeRun = (listener: (event: RunSseEvent) => void): (() => void) => {
    this.runListeners.add(listener);
    return () => this.runListeners.delete(listener);
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  clear(): void {
    this.approvalListeners.clear();
    this.agentListeners.clear();
    this.runListeners.clear();
    this.boardPause.clear();
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }

  private writeBoardPause(boardId: string, next: LiveBoardPause): void {
    const previous = this.boardPause.get(boardId);
    if (
      previous !== undefined &&
      previous.paused === next.paused &&
      previous.at === next.at &&
      previous.reason === next.reason
    ) {
      return;
    }
    this.boardPause.set(boardId, next);
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }
}

/** The stores, created together and disposed together. */
export interface BoardLive {
  presence: PresenceStore;
  attribution: AttributionStore;
  members: MembersStore;
  activity: ActivityStore;
  agentControl: AgentControlStore;
  commits: CommitStore;
  dispose: () => void;
}

export function createBoardLive(): BoardLive {
  const presence = new PresenceStore();
  const attribution = new AttributionStore();
  const members = new MembersStore();
  const activity = new ActivityStore();
  const agentControl = new AgentControlStore();
  const commits = new CommitStore();
  return {
    presence,
    attribution,
    members,
    activity,
    agentControl,
    commits,
    dispose: () => {
      presence.clear();
      attribution.clear();
      members.clear();
      activity.clear();
      agentControl.clear();
      commits.clear();
    },
  };
}

const BoardLiveContext = createContext<BoardLive | null>(null);

export function BoardLiveProvider({
  live,
  children,
}: {
  live: BoardLive;
  children: ReactNode;
}) {
  return (
    <BoardLiveContext.Provider value={live}>
      {children}
    </BoardLiveContext.Provider>
  );
}

/**
 * An empty store set for component tests that render a card or a table row
 * without the board provider — the same tolerance `useAuth` has, and the
 * reason isolated render tests do not need another wrapper. Nothing writes
 * into it: only `BoardProvider` stamps presence/attribution.
 */
const FALLBACK_LIVE = createBoardLive();

/**
 * The stores of the current board provider, or an empty set outside one.
 */
export function useBoardLive(): BoardLive {
  return useContext(BoardLiveContext) ?? FALLBACK_LIVE;
}

/** The connected users of one board (empty before the first roster). */
export function useBoardPresence(boardId: string | undefined): PresenceUser[] {
  const { presence } = useBoardLive();
  const get = useCallback(() => presence.get(boardId), [presence, boardId]);
  return useSyncExternalStore(presence.subscribe, get);
}

/** Who last changed one entity, if anyone ever did in this session. */
export function useEntityAttribution(
  entityId: string,
): EntityAttribution | undefined {
  const { attribution } = useBoardLive();
  const subscribe = useCallback(
    (listener: () => void) => attribution.subscribe(entityId, listener),
    [attribution, entityId],
  );
  const get = useCallback(
    () => attribution.get(entityId),
    [attribution, entityId],
  );
  return useSyncExternalStore(subscribe, get);
}

/** The board profile of one user, once the directory has loaded. */
export function useBoardMember(
  boardId: string | undefined,
  userId: string | null | undefined,
): BoardMemberDto | undefined {
  const { members } = useBoardLive();
  const subscribe = useCallback(
    (listener: () => void) => members.subscribeUser(boardId, userId, listener),
    [members, boardId, userId],
  );
  const get = useCallback(
    () => members.get(boardId, userId),
    [members, boardId, userId],
  );
  return useSyncExternalStore(subscribe, get);
}

/**
 * The whole roster of a board (TASK-49): the assignee picker's suggestion
 * pool, the table view's assignee column and the filter facet all enumerate
 * the member directory instead of probing one id at a time. Re-renders on
 * the same version bump as `useMembersVersion`.
 */
export function useBoardMembersList(
  boardId: string | undefined,
): BoardMemberDto[] {
  const { members } = useBoardLive();
  const subscribe = useCallback(
    (listener: () => void) => members.subscribeBoard(boardId, listener),
    [members, boardId],
  );
  useSyncExternalStore(subscribe, () => members.getBoardVersion(boardId));
  return members.list(boardId);
}

/**
 * Bumps whenever the member directory is rewritten — the mount load or a
 * realtime membership event. Views that keep their own roster (the members
 * dialog) reload on it, so accepting an invitation shows up live.
 */
export function useMembersVersion(): number {
  const { members } = useBoardLive();
  return useSyncExternalStore(members.subscribe, members.getVersion);
}

/**
 * Card ids a command changes, for local attribution (TASK-36).
 *
 * Writers stamp `lastActorId` on exactly the cards a command rewrites;
 * this mirrors that set on the client so the author appears immediately,
 * without waiting for a refetch. Pure reorders (`SORT_COLUMN`,
 * `SET_COLUMN_CARD_ORDER`) deliberately return nothing — positions are
 * bookkeeping and the server does not stamp them either.
 */
export function cardIdsTouchedBy(action: BoardAction): string[] {
  if (action.type === "DUPLICATE_CARD") return [action.newCardId];
  if (action.type === "RESTORE_CARD") return [action.card.id];
  if (
    action.type === "RESTORE_COLUMN" ||
    action.type === "RESTORE_COLUMN_CARDS"
  ) {
    return action.cards.map((card) => card.id);
  }
  const record = action as unknown as Record<string, unknown>;
  return typeof record.cardId === "string" ? [record.cardId] : [];
}

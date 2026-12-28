import { beginAttempt } from "@/utils/client-transport";
import {
  isTransportReady,
  type LocalTransport,
} from "@/utils/transport-readiness";
import { recordBrowserIncident } from "@/utils/browser-diagnostics";
import type {
  BoardAction,
  CommandBatchResponse,
  CommandRequest,
  CommandResponse,
  EntityVersions,
  QuotaDetailsV1,
  WorkflowConflictDetails,
} from "@janosik/shared";
import { ApiError } from "@/api/client";

/**
 * Outgoing command queue for one account (TASK-29).
 *
 * Each board has its own FIFO. Ordinary sends wait for the previous receipt.
 * On pagehide the web queue can hand off a ready prefix in one keepalive
 * batch so the server can apply that same order after the page is gone.
 *
 * Quiet live edits (`UPDATE_CARD {quiet:true}`, one per keystroke) are
 * coalesced per card: their patches are merged field by field, so a title
 * and a description typed in the same window both survive, and sent as one
 * after a short idle window or as soon as anything else for the board (a
 * move, undo, refetch) needs a consistent server state. The waiters resolve
 * with the coalesced send's outcome.
 */

/** Why a command did not land on the server. */
export type SendFailure = { requestId?: string } & (
  | { kind: "offline" }
  | { kind: "skipped" }
  /** `columnId` lets the toast name the destination and its limit. */
  | { kind: "wip"; columnId?: string }
  | { kind: "version" }
  | { kind: "restore_target_missing" }
  /** The move is forbidden by the board workflow; carries the reason. */
  | { kind: "workflow"; details: WorkflowConflictDetails }
  /** `503 board_write_timeout` — the board was too busy; nothing was saved. */
  | { kind: "busy" }
  | { kind: "storage_pressure" }
  | { kind: "rejected"; status: number; field?: string; quota?: QuotaDetailsV1 }
);

export type SendOutcome =
  | {
      ok: true;
      versions: EntityVersions;
      seq: number;
      /** Server-assigned card keys created by this command. */
      issueKeys?: Record<string, string>;
      epicIssueNumbers?: Record<string, number>;
      preimage?: CommandResponse["preimage"];
    }
  | { ok: false; failure: SendFailure; uncertainCommandId?: string };

export interface ServerSyncOptions {
  /** One `POST /boards/:id/commands` round-trip. */
  send: (boardId: string, request: CommandRequest) => Promise<CommandResponse>;
  /** Start an ordered keepalive batch immediately, if it fits the transport. */
  sendOnPageHide?: (
    boardId: string,
    commands: CommandRequest[],
  ) => Promise<CommandBatchResponse> | undefined;
  /** Desktop queues wait for their own API. Web keeps its fail-fast behavior. */
  localTransport?: LocalTransport;
  /** Idle window before a coalesced quiet edit goes out on its own. */
  coalesceDelayMs?: number;
}

interface QuietEntry {
  boardId: string;
  action: BoardAction;
  waiters: Array<(outcome: SendOutcome) => void>;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingCommand {
  request: CommandRequest;
  signal: AbortSignal;
  waitingForPrerequisite: boolean;
  handoff?: Promise<CommandResponse | undefined>;
  receiveHandoff?: (response: CommandResponse) => void;
}

interface BoardQueue {
  pending: Set<PendingCommand>;
  tail: Promise<void>;
}

/** Coalesce a keystroke burst this long after the last keystroke. */
const DEFAULT_COALESCE_MS = 400;

// A failed POST can beat the notification from the event stream.
const STREAM_LOSS_GRACE_MS = 80;
const RECONNECT_WAIT_MS = 3_000;

function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * How many recently sent command ids are remembered per board for own-echo
 * detection (U-1). The echo of a command arrives within a round-trip or
 * two; even a long offline burst replays far fewer commands than this, and
 * the cap keeps a tab that stays open for days at a bounded footprint.
 */
export const SENT_IDS_PER_BOARD = 1_000;

function quietKey(boardId: string, action: BoardAction): string {
  const cardId = (action as { cardId?: string }).cardId ?? "";
  return `${boardId}:${cardId}`;
}

/**
 * Merge a newer quiet `UPDATE_CARD` patch into the one already coalescing
 * for the same card, field by field. A description committed on blur and a
 * title typed within the next 400 ms must both reach the server — replacing
 * the whole patch would silently drop the field the newer one does not set
 * (C2). Only keys the newer patch actually set override; identity and clock
 * fields (`commandId`, `at`, `activityIds`) always take the newest value.
 */
function mergeQuietPatch(
  previous: BoardAction,
  next: BoardAction,
): BoardAction {
  const merged: Record<string, unknown> = { ...previous };
  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged as unknown as BoardAction;
}

function isCommandResponse(
  response: CommandResponse | undefined,
): response is CommandResponse {
  return typeof response?.seq === "number" && !!response.versions;
}

export class ServerSync {
  private readonly queues = new Map<string, BoardQueue>();
  private readonly quiet = new Map<string, QuietEntry>();
  /** Insertion-ordered (oldest first) ids this client sent, per board. */
  private readonly sentIds = new Map<string, Set<string>>();
  /** Only explicit disconnects count. A board may have no subscription. */
  private readonly disconnected = new Map<string, AbortController>();
  private disposed = false;
  private lifetime = new AbortController();
  private failures = 0;

  constructor(private readonly options: ServerSyncOptions) {}

  setStreamConnected(boardId: string, connected: boolean): void {
    if (!this.options.localTransport || this.disposed) return;
    if (connected) {
      this.disconnected.get(boardId)?.abort();
      this.disconnected.delete(boardId);
    } else if (!this.disconnected.has(boardId)) {
      this.disconnected.set(boardId, new AbortController());
    }
  }

  /** Monotonic marker for detecting rejected writes while preparing an export. */
  get failureCount(): number {
    return this.failures;
  }

  get hasPending(): boolean {
    return this.queues.size !== 0 || this.quiet.size !== 0;
  }

  /**
   * Queue one command. Resolves when the server has answered — for a quiet
   * edit, when the coalesced patch it was merged into has been answered.
   */
  enqueue(
    boardId: string,
    action: BoardAction,
    preconditions?: Record<string, number>,
    shouldSend?: () => boolean | Promise<boolean>,
  ): Promise<SendOutcome> {
    if (this.disposed) {
      return Promise.resolve({ ok: false, failure: { kind: "offline" } });
    }
    if (shouldSend === undefined) {
      if (!this.options.localTransport && !isTransportReady()) {
        recordBrowserIncident("browser.network", {
          ...beginAttempt({ section: "board" }),
          result: "offline",
        });
        return Promise.resolve(this.recordFailure({ kind: "offline" }));
      }
      if (action.type === "UPDATE_CARD" && action.quiet === true) {
        return this.deferQuiet(boardId, action);
      }
    }
    // Anything else must not overtake the text the user just typed.
    this.flushQuiet(boardId);
    return this.sendNow(boardId, action, preconditions, shouldSend);
  }

  /**
   * Send every coalesced quiet edit now — undo/redo, focus refetch and
   * logout need the server state to match the screen before they act.
   */
  flush(boardId?: string): void {
    if (boardId === undefined) {
      for (const key of [...this.quiet.keys()]) this.flushQuietKey(key);
      return;
    }
    this.flushQuiet(boardId);
  }

  /** Hand off the ready FIFO prefix before the page can stop running JS. */
  flushOnPageHide(): void {
    this.flush();
    const { sendOnPageHide, localTransport } = this.options;
    if (
      sendOnPageHide === undefined ||
      localTransport ||
      this.disposed ||
      !isTransportReady()
    )
      return;

    for (const [boardId, { pending }] of this.queues) {
      const prefix: PendingCommand[] = [];
      for (const entry of pending) {
        if (
          entry.signal.aborted ||
          entry.waitingForPrerequisite ||
          !entry.request.commandId
        )
          break;
        prefix.push(entry);
      }
      if (
        prefix.length < 2 ||
        prefix.every((entry) => entry.handoff !== undefined)
      )
        continue;

      // Include the in-flight head: either it commits first and is replayed,
      // or the batch commits it first. Both use the same server board lock.
      const flight = sendOnPageHide(
        boardId,
        prefix.map((entry) => entry.request),
      );
      if (flight === undefined) continue;
      const receipts = flight.then(
        (response) => {
          const results = response?.results;
          if (
            Array.isArray(results) &&
            results.length === prefix.length &&
            results.every(isCommandResponse)
          )
            return results;
          return undefined;
        },
        () => undefined,
      );
      prefix.forEach((entry, index) => {
        this.rememberSent(boardId, entry.request.action);
        const receipt = receipts.then((results) => {
          const response = results?.[index];
          if (response !== undefined) entry.receiveHandoff?.(response);
          return response;
        });
        // A later pagehide can have a longer prefix after a bfcache restore.
        entry.handoff =
          entry.handoff?.then((prior) => prior ?? receipt) ?? receipt;
      });
    }
  }

  /**
   * Flush every coalesced edit and wait (at most `timeoutMs`) for every
   * queued command to be answered — logout calls it before revoking the
   * session, so nothing the user typed is dropped with the queue (U-3).
   */
  async drain(timeoutMs = 3_000): Promise<void> {
    this.flush();
    const pending = Promise.all(
      [...this.queues.values()].map(({ tail }) => tail),
    ).then(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([pending, timeout]);
    clearTimeout(timer);
  }

  /**
   * Did this client send the command with this idempotency key? The
   * realtime bridge tells its own echoes apart by key, not by actor: one
   * account may run several writers at once (tabs, MCP agents on the same
   * personal key) and their commands must be applied (U-1).
   */
  wasSent(boardId: string, commandId: string): boolean {
    return this.sentIds.get(boardId)?.has(commandId) ?? false;
  }

  /** Are there queued, in-flight or coalesced commands for this board? */
  isBusy(boardId: string): boolean {
    if (this.queues.has(boardId)) return true;
    for (const entry of this.quiet.values()) {
      if (entry.boardId === boardId) return true;
    }
    return false;
  }

  /**
   * Cancel coalescing timers and refuse new work — the provider is going
   * away (logout unmounts it). React StrictMode's mount/cleanup/mount cycle
   * calls `revive()` right after, so the queue stays usable.
   */
  dispose(): void {
    this.disposed = true;
    this.lifetime.abort();
    this.disconnected.clear();
    for (const entry of this.quiet.values()) {
      clearTimeout(entry.timer);
      // The queue is going away; tell every waiter instead of leaving its
      // promise pending forever.
      for (const waiter of entry.waiters)
        waiter({ ok: false, failure: { kind: "offline" } });
    }
    this.quiet.clear();
  }

  /** Accept commands again (StrictMode's second mount of the provider). */
  revive(): void {
    if (this.lifetime.signal.aborted) this.lifetime = new AbortController();
    this.disposed = false;
  }

  private deferQuiet(
    boardId: string,
    action: BoardAction,
  ): Promise<SendOutcome> {
    return new Promise((resolve) => {
      const key = quietKey(boardId, action);
      const existing = this.quiet.get(key);
      if (existing !== undefined) {
        // Merge field by field rather than replace: a title typed while a
        // description committed in the same window both reach the server
        // (C2). The waiters keep waiting — they resolve with the coalesced
        // send's real outcome once their fields are covered by it.
        clearTimeout(existing.timer);
        existing.action = mergeQuietPatch(existing.action, action);
        existing.waiters.push(resolve);
        existing.timer = this.scheduleFlush(key);
        return;
      }
      const entry: QuietEntry = {
        boardId,
        action,
        waiters: [resolve],
        timer: this.scheduleFlush(key),
      };
      this.quiet.set(key, entry);
    });
  }

  private scheduleFlush(key: string): ReturnType<typeof setTimeout> {
    const delay = this.options.coalesceDelayMs ?? DEFAULT_COALESCE_MS;
    return setTimeout(() => this.flushQuietKey(key), delay);
  }

  private flushQuietKey(key: string): void {
    const entry = this.quiet.get(key);
    if (entry === undefined) return;
    this.quiet.delete(key);
    clearTimeout(entry.timer);
    // Quiet edits are last-write-wins per §7.0: no version preconditions are
    // attached (only undo/redo of text carries them).
    const outcome = this.sendNow(entry.boardId, entry.action);
    // Resolve the newest waiter first: the merged patch carries its command
    // id, so it is the only waiter whose history step matches this send. The
    // caller dedupes on the shared outcome object, so the folded waiters do
    // not repeat the failure toast/rollback (TASK-147 follow-up).
    for (let index = entry.waiters.length - 1; index >= 0; index -= 1) {
      void outcome.then(entry.waiters[index]);
    }
  }

  /** All coalesced quiet edits of one board, in one go. */
  private flushQuiet(boardId: string): void {
    for (const [key, entry] of this.quiet) {
      if (entry.boardId === boardId) this.flushQuietKey(key);
    }
  }

  private sendNow(
    boardId: string,
    action: BoardAction,
    preconditions?: Record<string, number>,
    shouldSend?: () => boolean | Promise<boolean>,
  ): Promise<SendOutcome> {
    const entry: PendingCommand = {
      request: {
        commandId: (action as { commandId?: string }).commandId ?? "",
        action,
        ...(preconditions !== undefined
          ? { ifMatchVersions: preconditions }
          : {}),
      },
      signal: this.lifetime.signal,
      waitingForPrerequisite: shouldSend !== undefined,
    };
    const queue = this.queues.get(boardId) ?? {
      pending: new Set<PendingCommand>(),
      tail: Promise.resolve(),
    };
    this.queues.set(boardId, queue);
    queue.pending.add(entry);
    const run = queue.tail.then(async (): Promise<SendOutcome> => {
      // Reserve the position now, but check the prerequisite at send time.
      if (shouldSend !== undefined && !(await shouldSend())) {
        return { ok: false, failure: { kind: "skipped" } };
      }
      entry.waitingForPrerequisite = false;
      return this.attempt(boardId, entry);
    });
    queue.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      queue.pending.delete(entry);
      if (queue.pending.size === 0) this.queues.delete(boardId);
    });
  }

  private async attempt(
    boardId: string,
    entry: PendingCommand,
  ): Promise<SendOutcome> {
    const { request, signal } = entry;
    const { action } = request;
    let uncertain = false;
    let firstOffline = false;
    let lastRequestId: string | undefined;
    const { localTransport } = this.options;
    for (let attempt = 0; ; attempt += 1) {
      // Wait for the local API for ordinary sends. The final replay already
      // waited for recovery and must not block on an unbound session again.
      while (
        localTransport &&
        attempt < 2 &&
        !signal.aborted &&
        !isTransportReady(localTransport)
      ) {
        await localTransport.waitForChange(signal);
      }
      if (
        signal.aborted ||
        (!entry.handoff && !isTransportReady(localTransport))
      ) {
        if (!localTransport && attempt === 0)
          recordBrowserIncident("browser.network", {
            ...beginAttempt({ section: "board" }),
            result: "offline",
          });
        return this.recordFailure(
          {
            kind: "offline",
            ...(lastRequestId ? { requestId: lastRequestId } : {}),
          },
          uncertain ? request.commandId : undefined,
        );
      }
      // The server may echo the command on the stream before the POST returns.
      if (attempt === 0) this.rememberSent(boardId, action);
      try {
        const response = await this.sendPending(boardId, entry);
        // A summary can hide part of a dependency chain. SQLite may reject
        // that edge as a reducer no-op while still recording the receipt.
        // Roll back the optimistic link, including on redo.
        if (
          localTransport &&
          action.type === "ADD_CARD_LINK" &&
          Object.keys(response.versions).length === 0
        ) {
          return this.recordFailure({ kind: "version" });
        }
        return {
          ok: true,
          versions: response.versions,
          seq: response.seq,
          ...(response.issueKeys !== undefined
            ? { issueKeys: response.issueKeys }
            : {}),
          ...(response.epicIssueNumbers !== undefined
            ? { epicIssueNumbers: response.epicIssueNumbers }
            : {}),
          ...(response.preimage !== undefined
            ? { preimage: response.preimage }
            : {}),
        };
      } catch (error) {
        if (error instanceof ApiError)
          lastRequestId = error.requestId ?? lastRequestId;
        const lost = commandResponseLost(error);
        uncertain ||= lost;
        // The same key and payload replays the persisted result if the
        // first request committed. Keep the board FIFO blocked until then.
        if (lost && request.commandId && !this.disposed && !signal.aborted) {
          const offline = error instanceof ApiError && error.offline;
          if (attempt === 0) {
            firstOffline = offline;
            if (offline && localTransport?.isReady())
              await retryDelay(STREAM_LOSS_GRACE_MS, signal);
            continue;
          }
          // Wait once if both POST attempts and this board's stream failed.
          // Keep the same request at the head of the FIFO during recovery.
          const outage = this.disconnected.get(boardId);
          if (attempt === 1 && firstOffline && offline && outage) {
            await retryDelay(
              RECONNECT_WAIT_MS,
              AbortSignal.any([signal, outage.signal]),
            );
            continue;
          }
        }
        return this.recordFailure(
          {
            ...classify(error),
            ...(lastRequestId ? { requestId: lastRequestId } : {}),
          },
          uncertain ? request.commandId : undefined,
        );
      }
    }
  }

  private async sendPending(
    boardId: string,
    entry: PendingCommand,
  ): Promise<CommandResponse> {
    const handoff = entry.handoff;
    if (handoff !== undefined) {
      const response = await handoff;
      if (response !== undefined) return response;
      // The batch could not be confirmed. Resume the ordinary queue with
      // the original idempotency key and retry policy.
      if (entry.signal.aborted || !isTransportReady())
        throw new ApiError(0, null);
    }

    try {
      const single = this.options.send(boardId, entry.request);
      const response =
        this.options.sendOnPageHide === undefined || this.options.localTransport
          ? await single
          : await new Promise<CommandResponse>((resolve, reject) => {
              // A successful batch can settle the in-flight head even if its
              // original response is still suspended after a bfcache restore.
              entry.receiveHandoff = resolve;
              void single.then(resolve, reject);
            });
      if (!isCommandResponse(response)) {
        throw new ApiError(200, null, "Invalid command response");
      }
      return response;
    } catch (error) {
      // Pagehide may have handed this command off while its POST was in flight.
      if (entry.handoff !== undefined && entry.handoff !== handoff) {
        const response = await entry.handoff;
        if (response !== undefined) return response;
      }
      throw error;
    } finally {
      entry.receiveHandoff = undefined;
    }
  }

  private recordFailure(
    failure: SendFailure,
    uncertainCommandId?: string,
  ): SendOutcome {
    this.failures += 1;
    return {
      ok: false,
      failure,
      ...(uncertainCommandId !== undefined ? { uncertainCommandId } : {}),
    };
  }

  /** A rolled-back optimistic command must no longer suppress its echo. */
  forgetOwnCommand(boardId: string, commandId: string): void {
    this.sentIds.get(boardId)?.delete(commandId);
  }

  private rememberSent(boardId: string, action: BoardAction): void {
    const commandId = (action as { commandId?: string }).commandId;
    if (commandId === undefined || commandId === "") return;
    let ids = this.sentIds.get(boardId);
    if (ids === undefined) {
      ids = new Set();
      this.sentIds.set(boardId, ids);
    }
    ids.add(commandId);
    if (ids.size > SENT_IDS_PER_BOARD) {
      // Sets iterate in insertion order: the first id is the oldest.
      const oldest = ids.values().next().value;
      if (oldest !== undefined) ids.delete(oldest);
    }
  }
}

function commandResponseLost(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.quotaRefused || error.quota) return false;
  if (error.clientSide || error.code === "board_write_timeout") return false;
  return (
    error.offline ||
    error.status === 408 ||
    error.status >= 500 ||
    (error.status >= 200 && error.status < 300)
  );
}

/** Map an API/transport error onto the sync layer's vocabulary. */
export function classify(error: unknown): SendFailure {
  if (error instanceof ApiError) {
    if (error.code === "storage_pressure") return { kind: "storage_pressure" };
    const quota = error.quota;
    if (error.quotaRefused || quota) {
      return {
        kind: "rejected",
        status: error.status,
        ...(quota && { quota }),
      };
    }
    if (error.offline) return { kind: "offline" };
    if (error.code === "restore_target_missing") {
      return { kind: "restore_target_missing" };
    }
    if (error.conflict === "wip") {
      const columnId = (error.body as { columnId?: unknown } | null)?.columnId;
      return {
        kind: "wip",
        ...(typeof columnId === "string" ? { columnId } : {}),
      };
    }
    if (error.conflict === "version" || error.code === "version_conflict") {
      const requestId = error.requestId;
      return { kind: "version", ...(requestId ? { requestId } : {}) };
    }
    if (error.conflict === "workflow") {
      const details = (error.body as { workflow?: WorkflowConflictDetails })
        .workflow;
      if (details) return { kind: "workflow", details };
    }
    // A transient refusal (the board's write lock timed out): rolled back
    // like any failure, but reported as "busy, try again", not "rejected".
    if (
      error.status === 503 &&
      (error.code === "board_write_timeout" || error.retryable === true)
    ) {
      return { kind: "busy" };
    }
    // A rate-limited write is safe to retry after the advertised pause.
    if (error.status === 429 && error.retryable === true) {
      return { kind: "busy" };
    }
    // A concurrent retry of the same idempotent write is safe to repeat.
    if (error.code === "idempotency_in_progress" && error.retryable === true) {
      return { kind: "busy" };
    }
    // A board whose old keys are still being backfilled answers 409 with
    // `retryable: true`; this is a temporary "try again", not a rejection.
    if (error.status === 409 && error.retryable === true) {
      return { kind: "busy" };
    }
    return {
      kind: "rejected",
      status: error.status,
      ...(error.field !== undefined ? { field: error.field } : {}),
    };
  }
  return { kind: "rejected", status: 0 };
}

/**
 * The `touch` key of the entity whose *text* a command writes — the only
 * commands that carry version preconditions when undone (§7.0): undoing a
 * rename must not clobber a foreign edit, while positional changes stay
 * last-write-wins. Returns `null` for everything else.
 */
export function textEntityKey(
  boardId: string,
  action: BoardAction,
): string | null {
  const record = action as unknown as Record<string, unknown>;
  const id = (key: string): string | null =>
    typeof record[key] === "string" ? (record[key] as string) : null;
  switch (action.type) {
    case "UPDATE_EPIC":
    case "DELETE_EPIC":
    case "SET_EPIC_STATUS":
      return `epic:${action.epicId}`;
    case "RESTORE_EPIC":
    case "ADD_EPIC":
      return `epic:${action.epic.id}`;
    case "UPDATE_CARD": {
      const cardId = id("cardId");
      return cardId === null ? null : `card:${cardId}`;
    }
    case "RENAME_COLUMN": {
      const columnId = id("columnId");
      return columnId === null ? null : `column:${columnId}`;
    }
    case "RENAME_BOARD":
      return `board:${boardId}`;
    case "RENAME_LABEL": {
      const labelId = id("labelId");
      return labelId === null ? null : `label:${labelId}`;
    }
    case "RENAME_CHECKLIST": {
      const checklistId = id("checklistId");
      return checklistId === null ? null : `checklist:${checklistId}`;
    }
    case "RENAME_CHECKLIST_ITEM": {
      const itemId = id("itemId");
      return itemId === null ? null : `checklistItem:${itemId}`;
    }
    default:
      return null;
  }
}

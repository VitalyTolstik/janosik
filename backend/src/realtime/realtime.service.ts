import {
  bootId,
  release,
  parentContext,
  dependencyState,
} from "@/common/journal-runtime";
import { randomUUID as journalId } from "node:crypto";
import {
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { Observable, Subject } from "rxjs";
import Redis from "ioredis";
import type {
  BoardSseEvent,
  CommandSseEvent,
  UserSseEvent,
} from "@janosik/shared";
import { JournalService } from "@/common/journal.service";
import { env } from "@/config/env";
import { quitRedis } from "@/common/redis-shutdown";
import type { SlowSseConsumer } from "./sse-frames";

/**
 * A command frame as it travels on the internal bus (B-4): the wire event
 * plus `prevSeq`, the board's seq right before this command. Streams use it
 * to prove contiguity — a frame whose `prevSeq` is not the last seq they
 * delivered means something was lost or reordered in between (a second node,
 * a failed Redis publish), and they re-read the log instead of guessing.
 * Never sent to clients: the stream strips it.
 */
export type InternalCommandEvent = CommandSseEvent & { prevSeq?: number };

/** Outcome of the SSE admission check (TASK-146). */
export type SubscriberAdmission =
  | { ok: true; release: () => void }
  | { ok: false; reason: "instance" | "user" | "board"; limit: number };

/**
 * A control-plane cache invalidation (TASK-200.5). It travels on the same
 * Redis connection as board frames but on its own channel, so every API
 * replica drops a stale auth/membership/flag entry at the same moment —
 * no board stream has to be open for the message to arrive.
 *
 * `pat` without `tokenId` and `flags` without `key` mean "all entries".
 * `throttle` carries a new live global request limit (TASK-200.12).
 */
export type CacheInvalidation =
  | { kind: "pat"; tokenId?: string; closeStreamsFor?: string }
  | { kind: "membership"; boardId: string; userId: string }
  | { kind: "board"; boardId: string }
  | { kind: "flags"; key?: string }
  | { kind: "throttle"; limit: number };

export type CacheInvalidationListener = (event: CacheInvalidation) => void;

/**
 * The slice of an ioredis client the fan-out uses. A factory seam lets the
 * multi-replica test drive two services over one in-memory pub/sub bus
 * (TASK-200.12) without a Redis server; production still constructs ioredis.
 */
export interface RealtimeRedisClient {
  publish(channel: string, payload: string): Promise<unknown>;
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(
    event: "message" | "ready" | "close" | "reconnecting",
    listener: (channel: string, payload: string) => void,
  ): unknown;
  quit(): Promise<unknown>;
  disconnect?(): void;
  status?: string;
}

export type RealtimeRedisFactory = (url: string) => RealtimeRedisClient;

export interface RealtimeServiceOptions {
  /** Override `env.REDIS_URL` (tests only; empty = local-only). */
  redisUrl?: string;
  /** Override the ioredis constructor (tests only). */
  createRedis?: RealtimeRedisFactory;
}

const defaultRedisFactory: RealtimeRedisFactory = (url) =>
  new Redis(url, { maxRetriesPerRequest: null });

/**
 * Wire version of the cache-invalidation control frame. Bump it when the
 * event shape changes incompatibly; an unknown version is ignored (TTL is
 * the fallback) instead of being applied to a different cache generation.
 */
export const CACHE_INVALIDATION_VERSION = 1;

/** Redis publish retries before the frame is given up on (B-4). */
const PUBLISH_ATTEMPTS = 3;
const PUBLISH_RETRY_MS = 250;

/**
 * How often the live-connection count is logged (TASK-140). A periodic line is
 * enough to see a stream surge in the logs; it only prints while there is
 * something to report (at least one stream now or on the previous tick).
 */
const CONNECTION_LOG_MS = 60_000;

/**
 * Board event fan-out (§7.0, TASK-30).
 *
 * The MVP ran a single node, so a lazily-created rxjs `Subject` per board was
 * the whole bus. TASK-74 keeps that local bus but, when `REDIS_URL` is set,
 * also publishes each committed event on a Redis channel per board and
 * subscribes to it, so a second node's subscribers see this node's events —
 * multi-node SSE without any module knowing how fan-out works. Single-node
 * (no Redis) behaviour is unchanged; presence stays per-node.
 */
@Injectable()
export class RealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeService.name);
  private readonly channels = new Map<string, Subject<BoardSseEvent>>();
  private readonly subscribed = new Set<string>();
  /** Per-recipient inbox streams (INBOX-09), kept separate from boards. */
  private readonly userChannels = new Map<string, Subject<UserSseEvent>>();
  private readonly userSubscribed = new Set<string>();
  private readonly userRefCounts = new Map<string, number>();
  /** Live subscriber count per board (TASK-102): at zero the channel and its
   *  Redis subscription are torn down, so neither leaks with board count. */
  private readonly refCounts = new Map<string, number>();
  /** Admission counters for the SSE caps (TASK-146). */
  private readonly limitByUser = new Map<string, number>();
  private readonly limitByBoard = new Map<string, number>();
  private subscribers = 0;
  private readonly samples: Array<{ at: number; active: number }> = [];
  private publisher: RealtimeRedisClient | null = null;
  private subscriber: RealtimeRedisClient | null = null;
  /** Periodic connection-count log (TASK-140). */
  private monitor: NodeJS.Timeout | null = null;
  private lastLoggedSubscribers = 0;
  /** This node's id — so it ignores the echo of its own published frames. */
  private readonly nodeId = randomUUID();
  /** Cache-invalidation subscribers (TASK-200.5). */
  private readonly invalidationListeners = new Set<CacheInvalidationListener>();
  /** Slow SSE subscribers dropped instead of buffering without bound
   *  (TASK-200.13). A metric, not a correctness counter: the client resumes
   *  from `?since=` on reconnect. */
  private slowDrops = 0;
  private lastSlowLogAt = Number.NEGATIVE_INFINITY;
  private remotePublishFailed = false;
  private closing = false;
  private readonly redisLinksDown = new Set<"publisher" | "subscriber">();

  constructor(
    // Optional so Nest does not try to resolve the plain options object as a
    // provider; production always uses the env default, tests inject a fake.
    @Optional() private readonly options: RealtimeServiceOptions = {},
    @Optional() private readonly journal?: JournalService,
  ) {}

  private get redisUrl(): string {
    return this.options.redisUrl ?? env.REDIS_URL;
  }

  private createRedis(url: string): RealtimeRedisClient {
    return (this.options.createRedis ?? defaultRedisFactory)(url);
  }

  onModuleInit(): void {
    // Sampling is local to this process regardless of Redis.
    this.startMonitor();
    if (this.redisUrl.trim().length === 0) return;
    try {
      this.publisher = this.createRedis(this.redisUrl);
      this.subscriber = this.createRedis(this.redisUrl);
      this.monitorRedisLink(this.publisher, "publisher");
      this.monitorRedisLink(this.subscriber, "subscriber");
      this.subscriber.on("message", (channel: string, payload: string) => {
        if (channel === CHANNEL_INVALIDATE) {
          this.receiveInvalidation(payload);
          return;
        }
        // INBOX-09: the personal channel is a different namespace, never a
        // board id that happens to start with the same prefix.
        if (channel.startsWith(CHANNEL_USER_PREFIX)) {
          const userId = channel.slice(CHANNEL_USER_PREFIX.length);
          try {
            const envelope = JSON.parse(payload) as {
              origin: string;
              event: UserSseEvent;
            };
            if (envelope.origin === this.nodeId) return;
            this.userChannels.get(userId)?.next(envelope.event);
          } catch {
            /* ignore malformed personal frames */
          }
          return;
        }
        const boardId = channel.replace(CHANNEL_PREFIX, "");
        try {
          const envelope = JSON.parse(payload) as {
            origin: string;
            event: BoardSseEvent;
          };
          // Skip our own echo: `publish` already delivered it locally.
          if (envelope.origin === this.nodeId) return;
          this.channels.get(boardId)?.next(envelope.event);
        } catch {
          /* ignore malformed frames */
        }
      });
      // TASK-200.5: cache invalidation is control-plane, independent of any
      // board subscription. Best-effort: a missed frame is bounded by the
      // TTL, not by correctness.
      void this.subscriber
        .subscribe(CHANNEL_INVALIDATE)
        .catch(() => this.noteRedisTransition("runtime.redis_subscribe", true));
      this.logger.log("Realtime fan-out via Redis pub/sub");
    } catch {
      this.noteRemotePublish(true);
      this.publisher = null;
      this.subscriber = null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    if (this.monitor !== null) {
      clearInterval(this.monitor);
      this.monitor = null;
    }
    await quitRedis(this.publisher);
    await quitRedis(this.subscriber);
  }

  /**
   * Emit one log line per interval with the live-stream count, but only while
   * streams exist (or existed on the previous tick), so an idle instance stays
   * quiet (TASK-140). `unref` keeps the timer from holding the process open.
   */
  private startMonitor(): void {
    this.monitor = setInterval(() => {
      // Record idle minutes too. Never retain identifiers or unbounded history.
      this.samples.push({ at: Date.now(), active: this.subscribers });
      if (this.samples.length > 60) this.samples.shift();
      if (this.subscribers === 0 && this.lastLoggedSubscribers === 0) return;
      this.logger.log(
        `Live SSE connections: ${this.subscribers} ` +
          `(boards: ${this.channels.size}, redis fan-out: ${this.publisher !== null})`,
      );
      this.lastLoggedSubscribers = this.subscribers;
    }, CONNECTION_LOG_MS);
    this.monitor.unref?.();
  }

  /** Push one committed event to every subscriber of the board (all nodes). */
  publish(boardId: string, event: BoardSseEvent): void {
    // TASK-200.5: a membership frame already proves that the (board, user)
    // permission snapshot changed, so it doubles as the invalidation. Doing
    // this here covers every publisher — boards, invitations, admin, profile
    // updates — without threading the cache through each service.
    if (event.type === "membership") {
      this.publishInvalidation({
        kind: "membership",
        boardId: event.boardId,
        userId: event.userId,
      });
    }
    if (
      event.type === "agent" &&
      event.scope === "board" &&
      (event.op === "paused" || event.op === "resumed")
    ) {
      this.publishInvalidation({ kind: "board", boardId });
    }
    // Local first (this node's subscribers), then Redis for the others.
    this.publishLocal(boardId, event);
    if (this.publisher !== null) {
      void this.publishRemote(
        boardId,
        JSON.stringify({ origin: this.nodeId, event }),
        1,
      );
    }
  }

  /**
   * Push one committed event to a user's personal inbox streams (INBOX-09)
   * on every node. Best-effort by design: a Redis outage leaves local
   * subscribers working and the client's poll/focus refresh heals the rest,
   * but it must never fail the write that produced the event.
   */
  publishUser(userId: string, event: UserSseEvent): void {
    this.userChannels.get(userId)?.next(event);
    if (this.publisher === null) return;
    void this.publisher
      .publish(
        CHANNEL_USER_PREFIX + userId,
        JSON.stringify({ origin: this.nodeId, event }),
      )
      .then(
        () => this.noteRemotePublish(false),
        () => this.noteRemotePublish(true),
      );
  }

  onInvalidation(listener: CacheInvalidationListener): () => void {
    this.invalidationListeners.add(listener);
    return () => this.invalidationListeners.delete(listener);
  }

  /**
   * Drop stale auth/membership/flag entries on every node. Local listeners
   * run synchronously, so the writer's next request already sees its own
   * change; Redis carries the same event to the other replicas.
   */
  publishInvalidation(event: CacheInvalidation): void {
    this.emitInvalidation(event);
    if (this.publisher === null) return;
    const started = Date.now();
    void this.publisher
      .publish(
        CHANNEL_INVALIDATE,
        JSON.stringify({
          v: CACHE_INVALIDATION_VERSION,
          origin: this.nodeId,
          event,
        }),
      )
      .then(
        () => {
          dependencyState("cache", false, started, "publish");
          this.noteRemotePublish(false);
        },
        () => {
          dependencyState("cache", true, started, "publish");
          this.noteRemotePublish(true);
        },
      );
  }

  /** Run a remote invalidation received from another node. */
  private receiveInvalidation(payload: string): void {
    try {
      const envelope = JSON.parse(payload) as {
        v?: unknown;
        origin?: string;
        event?: unknown;
      };
      if (envelope.origin === this.nodeId) return;
      // Unknown versions may carry a shape this build cannot apply; letting
      // them through could clear (or worse, mis-key) the wrong cache. Ignore
      // and let the bounded TTL catch up.
      if (envelope.v !== CACHE_INVALIDATION_VERSION) {
        this.logger.warn({ event: "cache_invalidation_version_unsupported" });
        return;
      }
      if (!isCacheInvalidation(envelope.event)) return;
      this.emitInvalidation(envelope.event);
    } catch {
      /* ignore malformed control frames */
    }
  }

  private emitInvalidation(event: CacheInvalidation): void {
    const started = Date.now();
    let failed = false;
    for (const listener of this.invalidationListeners) {
      try {
        listener(event);
      } catch {
        failed = true;
        this.logger.warn({
          event: "cache_invalidation_listener_failed",
          kind: event.kind,
        });
      }
    }
    dependencyState("cache", failed, started, "listener");
  }

  /**
   * Deliver an event to this node's subscribers only, never to Redis
   * (TASK-145). Presence uses this: its registry is in-process, so a roster
   * delta computed here is only valid for streams on this node — fanning it
   * out would make other nodes publish `leave` for users they cannot see.
   * Multi-node presence needs a shared store (tracked in the roadmap).
   */
  publishLocal(boardId: string, event: BoardSseEvent): void {
    // `get` (not `channel`) — publishing to a board nobody listens to must
    // not resurrect a channel that was just released (TASK-102).
    this.channels.get(boardId)?.next(event);
  }

  /**
   * Cross-node fan-out with a short retry (B-4). A frame that still cannot
   * be published is logged, not silently dropped — and it is not lost for
   * good either: every stream proves contiguity through `prevSeq` and
   * re-checks the log on its keep-alive tick, so the remote subscribers
   * re-read the gap from the database.
   */
  private async publishRemote(
    boardId: string,
    payload: string,
    attempt: number,
  ): Promise<void> {
    if (this.publisher === null) return;
    try {
      await this.publisher.publish(CHANNEL_PREFIX + boardId, payload);
      this.noteRemotePublish(false);
    } catch {
      if (attempt >= PUBLISH_ATTEMPTS) {
        this.noteRemotePublish(true);
        return;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, PUBLISH_RETRY_MS * attempt),
      );
      await this.publishRemote(boardId, payload, attempt + 1);
    }
  }

  private monitorRedisLink(
    client: RealtimeRedisClient,
    link: "publisher" | "subscriber",
  ): void {
    const update = (down: boolean) => {
      if (this.closing) return;
      const wasDown = this.redisLinksDown.size > 0;
      if (down) this.redisLinksDown.add(link);
      else this.redisLinksDown.delete(link);
      const isDown = this.redisLinksDown.size > 0;
      if (wasDown !== isDown) {
        this.noteRedisTransition("runtime.redis_connection", isDown);
      }
    };
    client.on("close", () => update(true));
    client.on("reconnecting", () => update(true));
    client.on("ready", () => update(false));
  }

  private noteRemotePublish(failed: boolean): void {
    if (this.remotePublishFailed === failed) return;
    this.remotePublishFailed = failed;
    this.noteRedisTransition("runtime.redis_realtime", failed);
  }

  private noteRedisTransition(eventName: string, failed: boolean): void {
    const event = {
      event: eventName,
      code: failed ? "dependency_unavailable" : "dependency_recovered",
      release,
      runId: bootId,
      requestId: journalId(),
      context: {
        ...parentContext(),
        stage: "service" as const,
        dependency: "redis" as const,
        bootId,
      },
    };
    this.logger[failed ? "warn" : "log"](event);
    this.journal?.push({ ...event, level: failed ? "warn" : "info" });
  }

  /**
   * Events committed from now on; catch-up from the log is the caller's.
   *
   * Ref-counted (TASK-102): the Subject and the Redis subscription live only
   * while at least one subscriber holds the returned Observable, so a
   * long-lived process does not accumulate one channel per board ever seen.
   */
  watch(boardId: string): Observable<BoardSseEvent> {
    return new Observable<BoardSseEvent>((subscriber) => {
      this.ensureSubscribed(boardId);
      const channel = this.channel(boardId);
      this.refCounts.set(boardId, (this.refCounts.get(boardId) ?? 0) + 1);
      const inner = channel.subscribe(subscriber);
      return () => {
        inner.unsubscribe();
        const remaining = (this.refCounts.get(boardId) ?? 1) - 1;
        if (remaining > 0) {
          this.refCounts.set(boardId, remaining);
          return;
        }
        this.refCounts.delete(boardId);
        this.releaseChannel(boardId);
      };
    });
  }

  /**
   * Events for one recipient's inbox from now on (INBOX-09). Ref-counted
   * like a board channel: two tabs share one Subject and one Redis
   * subscription, and both disappear when the last tab disconnects.
   */
  watchUser(userId: string): Observable<UserSseEvent> {
    return new Observable<UserSseEvent>((subscriber) => {
      this.ensureUserSubscribed(userId);
      const channel = this.userChannel(userId);
      this.userRefCounts.set(userId, (this.userRefCounts.get(userId) ?? 0) + 1);
      const inner = channel.subscribe(subscriber);
      return () => {
        inner.unsubscribe();
        this.decrement(this.userRefCounts, userId);
        if ((this.userRefCounts.get(userId) ?? 0) > 0) return;
        const current = this.userChannels.get(userId);
        if (current !== undefined) {
          current.complete();
          this.userChannels.delete(userId);
        }
        if (this.userSubscribed.has(userId) && this.subscriber !== null) {
          this.userSubscribed.delete(userId);
          void this.subscriber
            .unsubscribe(CHANNEL_USER_PREFIX + userId)
            .catch(() => undefined);
        }
      };
    });
  }

  /** Drop a board's Subject + Redis subscription once nobody watches it. */
  private releaseChannel(boardId: string): void {
    const channel = this.channels.get(boardId);
    if (channel) {
      channel.complete();
      this.channels.delete(boardId);
    }
    if (this.subscribed.has(boardId) && this.subscriber !== null) {
      this.subscribed.delete(boardId);
      void this.subscriber
        .unsubscribe(CHANNEL_PREFIX + boardId)
        .catch(() => undefined);
    }
  }

  /** Boards with a live channel (TASK-64 observability). */
  get activeBoards(): number {
    return this.channels.size;
  }

  /** Live SSE subscriber count (TASK-64 observability). */
  get subscriberCount(): number {
    return this.subscribers;
  }

  /** Previous minute samples, separate from the instantaneous reading. */
  sseHistory() {
    const sampledAt = Date.now();
    const samples = this.samples
      .filter(({ at }) => at >= sampledAt - 3_600_000 && at <= sampledAt)
      .map(({ at, active }) => ({ at, active }));
    return { sampledAt, samples };
  }

  /** Slow SSE subscribers destroyed rather than buffered (TASK-200.13). */
  get slowSubscriberDrops(): number {
    return this.slowDrops;
  }

  /**
   * Record a subscriber that stopped reading and was disconnected. Logged at
   * most once a minute — an overloaded event loop must not answer a fan-out
   * problem with one log line per dropped connection.
   */
  noteSlowSubscriber(boardId: string, info: SlowSseConsumer): void {
    this.slowDrops += 1;
    const now = Date.now();
    if (now - this.lastSlowLogAt < 60_000) return;
    this.lastSlowLogAt = now;
    this.logger.warn(
      `SSE slow subscriber dropped (${info.reason}, ${info.queuedFrames} frame(s), ` +
        `${info.queuedBytes} referenced byte(s); shared buffers are not copied) ` +
        `on board ${boardId}; total drops: ${this.slowDrops}`,
    );
  }

  /** True when multi-node fan-out is active. */
  get usingRedis(): boolean {
    return this.publisher !== null;
  }

  /**
   * Reserve an SSE slot for `userId` on `boardId`, or report which cap was
   * hit (TASK-146). The caller refuses the stream with `503` + `Retry-After`
   * and must call `release` when the stream tears down. Counters are
   * per-process, so a multi-node deployment allows each cap per node.
   *
   * A public share stream passes `userId = null`: it is anonymous, so the
   * per-user cap does not apply (`SSE_MAX_PER_USER` must not throttle a
   * popular link); the instance and per-board caps still do.
   */
  reserveSubscriber(
    boardId: string,
    userId: string | null,
  ): SubscriberAdmission {
    const userCount = userId === null ? 0 : (this.limitByUser.get(userId) ?? 0);
    if (
      env.SSE_MAX_CONNECTIONS > 0 &&
      this.subscribers >= env.SSE_MAX_CONNECTIONS
    ) {
      return this.refuse("instance", env.SSE_MAX_CONNECTIONS);
    }
    if (
      userId !== null &&
      env.SSE_MAX_PER_USER > 0 &&
      userCount >= env.SSE_MAX_PER_USER
    ) {
      return this.refuse("user", env.SSE_MAX_PER_USER);
    }
    const boardCount = this.limitByBoard.get(boardId) ?? 0;
    if (env.SSE_MAX_PER_BOARD > 0 && boardCount >= env.SSE_MAX_PER_BOARD) {
      return this.refuse("board", env.SSE_MAX_PER_BOARD);
    }
    this.subscribers += 1;
    if (userId !== null) this.limitByUser.set(userId, userCount + 1);
    this.limitByBoard.set(boardId, boardCount + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.subscribers = Math.max(0, this.subscribers - 1);
        if (userId !== null) this.decrement(this.limitByUser, userId);
        this.decrement(this.limitByBoard, boardId);
      },
    };
  }

  /**
   * Reserve a personal-stream slot (INBOX-09). No board cap applies: the
   * stream is the recipient's own inbox. The per-user cap is shared with
   * board streams deliberately — it bounds one account across every tab and
   * board, not each feature separately.
   */
  reserveUserSubscriber(userId: string): SubscriberAdmission {
    const userCount = this.limitByUser.get(userId) ?? 0;
    if (
      env.SSE_MAX_CONNECTIONS > 0 &&
      this.subscribers >= env.SSE_MAX_CONNECTIONS
    ) {
      return this.refuse("instance", env.SSE_MAX_CONNECTIONS);
    }
    if (env.SSE_MAX_PER_USER > 0 && userCount >= env.SSE_MAX_PER_USER) {
      return this.refuse("user", env.SSE_MAX_PER_USER);
    }
    this.subscribers += 1;
    this.limitByUser.set(userId, userCount + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.subscribers = Math.max(0, this.subscribers - 1);
        this.decrement(this.limitByUser, userId);
      },
    };
  }

  /**
   * Refuse a stream past a cap (TASK-140): the caller answers `503` + the
   * `Retry-After` header, and the refusal is logged so a surge is visible in
   * the logs, not only in the panel's metric.
   */
  private refuse(
    reason: "instance" | "user" | "board",
    limit: number,
  ): SubscriberAdmission {
    this.logger.warn(
      `SSE stream refused (${reason} limit ${limit}); ` +
        `live connections: ${this.subscribers}, boards: ${this.channels.size}`,
    );
    return { ok: false, reason, limit };
  }

  private decrement(map: Map<string, number>, key: string): void {
    const next = (map.get(key) ?? 1) - 1;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  }

  private ensureSubscribed(boardId: string): void {
    if (this.subscriber === null || this.subscribed.has(boardId)) return;
    this.subscribed.add(boardId);
    void this.subscriber
      .subscribe(CHANNEL_PREFIX + boardId)
      .catch(() => this.subscribed.delete(boardId));
  }

  private channel(boardId: string): Subject<BoardSseEvent> {
    let channel = this.channels.get(boardId);
    if (channel === undefined) {
      channel = new Subject<BoardSseEvent>();
      this.channels.set(boardId, channel);
    }
    return channel;
  }

  private ensureUserSubscribed(userId: string): void {
    if (this.subscriber === null || this.userSubscribed.has(userId)) return;
    this.userSubscribed.add(userId);
    void this.subscriber
      .subscribe(CHANNEL_USER_PREFIX + userId)
      .catch(() => this.userSubscribed.delete(userId));
  }

  private userChannel(userId: string): Subject<UserSseEvent> {
    let channel = this.userChannels.get(userId);
    if (channel === undefined) {
      channel = new Subject<UserSseEvent>();
      this.userChannels.set(userId, channel);
    }
    return channel;
  }
}

const CHANNEL_PREFIX = "janosik:board:";
/** Personal inbox fan-out (INBOX-09); one channel per recipient. */
const CHANNEL_USER_PREFIX = "janosik:user:";
/** Control-plane cache invalidation (TASK-200.5), separate from boards. */
const CHANNEL_INVALIDATE = "janosik:cache-invalidate";

/** Runtime shape check for a control frame from another build. */
function isCacheInvalidation(value: unknown): value is CacheInvalidation {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  switch (event.kind) {
    case "pat":
      return (
        (event.tokenId === undefined || typeof event.tokenId === "string") &&
        (event.closeStreamsFor === undefined ||
          typeof event.closeStreamsFor === "string")
      );
    case "membership":
      return (
        typeof event.boardId === "string" && typeof event.userId === "string"
      );
    case "board":
      return typeof event.boardId === "string";
    case "flags":
      return event.key === undefined || typeof event.key === "string";
    case "throttle":
      return (
        typeof event.limit === "number" &&
        Number.isInteger(event.limit) &&
        event.limit > 0
      );
    default:
      return false;
  }
}

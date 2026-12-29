import { clientFetch, failureCode } from "@/utils/client-transport";
import type { ResyncSseEvent, UserSseEvent } from "@janosik/shared";
import { ApiError, api, apiBaseUrl } from "@/api/client";
import { parseEventStream, SSE_STALL_MS } from "@/store/realtime";
import { electPersonalReader } from "@/store/personal-stream-election";
import { localTransport } from "@/utils/transport-readiness";

/**
 * One `GET /users/me/events` connection per signed-in browser account when
 * cross-tab primitives are available, or per tab otherwise (INBOX-09).
 *
 * The header bell and `/inbox` are mounted at the same time, so they register
 * listeners here instead of opening two streams. The connection starts with
 * the first listener and stops with the last one (logout/unmount). A re-open
 * after one or more failures notifies the surfaces so they refetch a full
 * snapshot before trusting the live stream; a missed frame is also healed by
 * the existing 30 s poll.
 *
 * This module is dynamically imported by `usePersonalEvents`, keeping the
 * reader out of the critical-path bundle. It reuses the board stream's SSE
 * parser, including its CRLF and frame-size handling.
 */

export type PersonalEventHandler = (event: UserSseEvent) => void;
export type PersonalReconnectHandler = () => void;

interface Listener {
  onEvent: PersonalEventHandler;
  onReconnect?: PersonalReconnectHandler;
}

const listeners = new Set<Listener>();
let controller: AbortController | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeTransport: (() => void) | undefined;
let generation = 0;
let operation = {};
let attempt = 0;
let accountId: string | undefined;
let shared:
  | {
      channel: BroadcastChannel;
      lifetime: AbortController;
      refreshTimer?: ReturnType<typeof setTimeout>;
      leader: boolean;
    }
  | undefined;

/** Subscribe one surface. The returned function removes it. */
export function subscribePersonalEvents(
  onEvent: PersonalEventHandler,
  onReconnect?: PersonalReconnectHandler,
  sessionAccountId?: string,
): () => void {
  const listener: Listener = { onEvent, onReconnect };
  listeners.add(listener);
  if (listeners.size === 1) {
    accountId = sessionAccountId;
    unsubscribeTransport = localTransport?.subscribe(restart);
    restart();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopPersonalEvents();
  };
}

/** Stop the shared connection and cancel a pending reconnect (tests/auth). */
export function stopPersonalEvents(): void {
  unsubscribeTransport?.();
  unsubscribeTransport = undefined;
  disconnect();
}

function restart(): void {
  disconnect();
  if (localTransport && !localTransport.streamsReady()) return;
  operation = {};
  if (!shareConnection(generation)) void connect(generation);
}

function disconnect(): void {
  generation += 1;
  stopReader();
  closeSharedConnection();
}

function stopReader(): void {
  controller?.abort();
  controller = null;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  attempt = 0;
}

function closeSharedConnection(): void {
  if (!shared) return;
  shared.lifetime.abort();
  clearTimeout(shared.refreshTimer);
  shared.channel.close();
  shared = undefined;
}

function shareConnection(run: number): boolean {
  if (localTransport || !accountId || typeof BroadcastChannel !== "function") {
    return false;
  }
  const name = `janosik:personal-events:${apiBaseUrl()}:${accountId}`;
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(name);
  } catch {
    return false;
  }
  const lifetime = new AbortController();
  const connection: NonNullable<typeof shared> = {
    channel,
    lifetime,
    leader: false,
  };
  shared = connection;
  // Follow with authenticated snapshots. Broadcast only invalidations; a
  // personal event can include private card or invitation data.
  channel.onmessage = (event: MessageEvent<unknown>) => {
    if (
      event.data !== "refresh" ||
      connection.leader ||
      lifetime.signal.aborted ||
      connection.refreshTimer !== undefined
    )
      return;
    connection.refreshTimer = setTimeout(() => {
      connection.refreshTimer = undefined;
      notify(run);
    }, 50);
  };
  const elect = () => {
    electPersonalReader(channel, lifetime.signal, (active) => {
      if (run !== generation || lifetime.signal.aborted) return;
      connection.leader = active;
      if (active) void connect(run);
      else stopReader();
    });
  };
  if (!navigator.locks) {
    elect();
    return true;
  }
  void navigator.locks
    .request(name, { signal: lifetime.signal }, async () => {
      if (lifetime.signal.aborted || run !== generation) return;
      connection.leader = true;
      const released = new Promise<void>((resolve) => {
        lifetime.signal.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      void connect(run);
      await released;
    })
    .catch(() => {
      if (run !== generation || lifetime.signal.aborted) return;
      elect();
    });
  return true;
}

/** Exponential retry with a cap; exported for the store's unit test. */
export function personalReconnectDelay(attemptNumber: number): number {
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attemptNumber));
  // A small spread keeps thousands of tabs from reconnecting in lockstep.
  return base + Math.floor(Math.random() * 250);
}

async function connect(run: number): Promise<void> {
  if (run !== generation || listeners.size === 0) return;
  controller?.abort();
  const nextController = new AbortController();
  controller = nextController;
  const { signal } = nextController;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener("abort", () => clearTimeout(watchdog), {
    once: true,
  });
  const heartbeat = () => {
    if (!localTransport) return;
    clearTimeout(watchdog);
    watchdog = setTimeout(() => nextController.abort(), SSE_STALL_MS);
  };
  heartbeat();
  try {
    let response = await request(signal);
    if (response.status === 401 && !localTransport && run === generation) {
      await api.refreshSession(operation).catch(() => null);
      if (signal.aborted || run !== generation) return;
      response = await request(signal);
    }
    if (
      run !== generation ||
      signal.aborted ||
      !response.ok ||
      response.body === null ||
      (localTransport &&
        !/^text\/event-stream(?:;|$)/iu.test(
          response.headers.get("content-type") ?? "",
        ))
    ) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }
    heartbeat();
    const recovering =
      attempt > 0 || localTransport !== undefined || shared?.leader;
    attempt = 0;
    // There is no replay cursor. Cover writes between the initial GET and
    // stream admission, including discovery and takeover on LAN origins.
    if (recovering) notify(run);
    if (shared?.leader) shared.channel.postMessage("refresh");
    for await (const event of parseEventStream<UserSseEvent | ResyncSseEvent>(
      response.body,
      signal,
    )) {
      if (run !== generation || signal.aborted) return;
      heartbeat();
      if (event.type === "keepalive") continue;
      if (event.type === "resync") break;
      notify(run, event);
      if (shared?.leader) shared.channel.postMessage("refresh");
    }
  } catch {
    // A clean EOF, an interrupted request and a silent stream all retry.
  } finally {
    nextController.abort();
    if (controller === nextController) {
      controller = null;
      scheduleReconnect(run);
    }
  }
}

function notify(run: number, event?: UserSseEvent) {
  for (const listener of [...listeners]) {
    if (run !== generation) return;
    try {
      if (event) listener.onEvent(event);
      else listener.onReconnect?.();
    } catch {
      // One surface must not break the shared stream for the other.
    }
  }
}

function request(signal: AbortSignal): Promise<Response> {
  // The local transport binds its own bearer to the selected loopback port.
  const token = localTransport ? null : api.getAccessToken();
  return clientFetch(
    `${apiBaseUrl()}/users/me/events`,
    {
      headers: {
        Accept: "text/event-stream",
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      credentials: localTransport ? "omit" : "include",
      signal,
    },
    { operation, requestType: "stream" },
  ).catch((error: unknown) => {
    throw new ApiError(0, null, undefined, false, failureCode(error));
  });
}

function scheduleReconnect(run: number): void {
  if (run !== generation || listeners.size === 0) return;
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  const delay = personalReconnectDelay(attempt);
  attempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect(run);
  }, delay);
}

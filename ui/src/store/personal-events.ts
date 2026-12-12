import { clientFetch, failureCode } from "@/utils/client-transport";
import type { UserSseEvent } from "@janosik/shared";
import { ApiError, api, apiBaseUrl } from "@/api/client";
import { parseEventStream } from "@/store/realtime";

/**
 * One shared `GET /users/me/events` connection per browser tab (INBOX-09).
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
let generation = 0;
let operation = {};
let attempt = 0;

/** Subscribe one surface. The returned function removes it. */
export function subscribePersonalEvents(
  onEvent: PersonalEventHandler,
  onReconnect?: PersonalReconnectHandler,
): () => void {
  const listener: Listener = { onEvent, onReconnect };
  listeners.add(listener);
  if (listeners.size === 1) {
    attempt = 0;
    generation += 1;
    operation = {};
    void connect(generation);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopPersonalEvents();
  };
}

/** Stop the shared connection and cancel a pending reconnect (tests/auth). */
export function stopPersonalEvents(): void {
  generation += 1;
  controller?.abort();
  controller = null;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  attempt = 0;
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
  try {
    let response = await request(signal);
    if (response.status === 401) {
      await api.refreshSession(operation).catch(() => null);
      if (signal.aborted || run !== generation) return;
      response = await request(signal);
    }
    if (!response.ok || response.body === null) {
      throw new ApiError(response.status, null);
    }
    const recovering = attempt > 0;
    attempt = 0;
    // A connection that succeeds after one or more failures may have missed
    // frames; every surface refetches once before consuming the live stream.
    if (recovering) {
      for (const listener of [...listeners]) listener.onReconnect?.();
    }
    for await (const event of parseEventStream<UserSseEvent>(response.body)) {
      if (run !== generation || signal.aborted) return;
      if (event.type === "keepalive") continue;
      for (const listener of [...listeners]) {
        try {
          listener.onEvent(event);
        } catch {
          // One surface must not break the shared stream for the other.
        }
      }
    }
    throw new ApiError(0, null);
  } catch {
    if (run !== generation || signal.aborted) return;
    scheduleReconnect(run);
  }
}

function request(signal: AbortSignal): Promise<Response> {
  const token = api.getAccessToken();
  return clientFetch(
    `${apiBaseUrl()}/users/me/events`,
    {
      headers: {
        Accept: "text/event-stream",
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      credentials: "include",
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

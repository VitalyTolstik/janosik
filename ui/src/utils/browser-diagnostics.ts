import {
  BROWSER_JOURNAL_EVENTS,
  type BrowserJournalEvent,
} from "@janosik/shared";
import { version } from "../../package.json";

type Incident = {
  requestId: string;
  event: BrowserJournalEvent;
  release: string;
  queuedAt: number;
};

const STORAGE_KEY = "janosik-browser-diagnostics";
const MAX_PENDING = 16;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const eventNames = new Set<string>(BROWSER_JOURNAL_EVENTS);
const recent = new Map<BrowserJournalEvent, { id: string; at: number }>();
const pending = import.meta.env.PROD ? restorePending() : [];
let inFlight = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

function validIncident(value: unknown): value is Incident {
  if (typeof value !== "object" || value === null) return false;
  const { event, requestId, release, queuedAt } = value as Partial<Incident>;
  const now = Date.now();
  return (
    typeof event === "string" &&
    eventNames.has(event) &&
    typeof requestId === "string" &&
    /^web_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId) &&
    typeof queuedAt === "number" &&
    Number.isSafeInteger(queuedAt) &&
    queuedAt <= now &&
    now - queuedAt <= MAX_AGE_MS &&
    typeof release === "string" &&
    /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,24})?$/.test(release)
  );
}

function restorePending(): Incident[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw || raw.length > 4096) return [];
    const stored: unknown = JSON.parse(raw);
    return Array.isArray(stored)
      ? stored
          .filter(validIncident)
          .slice(-MAX_PENDING)
          .map(({ requestId, event, release, queuedAt }) => ({
            requestId,
            event,
            release,
            queuedAt,
          }))
      : [];
  } catch {
    return [];
  }
}

function persistPending(): void {
  try {
    if (pending.length)
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Continue in memory when the browser blocks storage.
  }
}

function newBrowserId(): string | undefined {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto?.getRandomValues !== "function") return undefined;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function recordBrowserIncident(
  event: BrowserJournalEvent,
): string | undefined {
  if (!import.meta.env.PROD) return undefined;
  const previous = recent.get(event);
  const now = Date.now();
  if (previous && now - previous.at < 10_000) return previous.id;
  const id = newBrowserId();
  if (!id) return undefined;
  const requestId = `web_${id}`;
  recent.set(event, { id: requestId, at: now });
  if (pending.length === MAX_PENDING) pending.shift();
  pending.push({ requestId, event, release: version, queuedAt: now });
  persistPending();
  void flushBrowserIncidents();
  return requestId;
}

async function flushBrowserIncidents(): Promise<void> {
  const next = pending[0];
  if (!next || inFlight || !navigator.onLine || retryTimer !== undefined)
    return;
  inFlight = true;
  let retry: boolean;
  try {
    const response = await fetch("/api/v1/browser-diagnostics", {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: next.requestId,
        event: next.event,
        release: next.release,
      }),
      signal: AbortSignal.timeout(2500),
    });
    retry = response.status >= 500 || response.status === 429;
  } catch {
    retry = true;
  } finally {
    inFlight = false;
  }
  if (retry && pending.includes(next)) {
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void flushBrowserIncidents();
    }, 60_000);
    return;
  }
  if (pending[0] === next) {
    pending.shift();
    persistPending();
  }
  void flushBrowserIncidents();
}

if (import.meta.env.PROD) {
  window.addEventListener("online", () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    void flushBrowserIncidents();
  });
  queueMicrotask(() => void flushBrowserIncidents());
}

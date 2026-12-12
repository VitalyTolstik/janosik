import {
  BROWSER_JOURNAL_EVENTS,
  type BrowserJournalEvent,
  browserSection,
  type BrowserSection,
} from "@janosik/shared";
import { APP_BASE } from "./app-path";
import { version } from "../../package.json";

function currentSection(): BrowserSection {
  const { pathname } = window.location;
  const path = (
    pathname.startsWith(APP_BASE)
      ? pathname.slice(APP_BASE.length)
      : pathname.slice(1)
  ).split("/")[0];
  if (path === "s") return "share";
  if (
    path === "board" &&
    new URLSearchParams(window.location.search).has("account")
  )
    return "account";
  if (
    [
      "login",
      "register",
      "forgot-password",
      "reset-password",
      "verify-email",
    ].includes(path)
  )
    return "auth";
  return browserSection(path) ?? "app";
}

type Incident = {
  section?: BrowserSection;
  requestId: string;
  event: BrowserJournalEvent;
  release: string;
  queuedAt: number;
};

const STORAGE_KEY = "janosik-browser-diagnostics";
const MAX_PENDING = 16;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const eventNames = new Set<string>(BROWSER_JOURNAL_EVENTS);
const recent = new Map<string, { id: string; at: number }>();
const causeIds = new WeakMap<object, Map<BrowserJournalEvent, string>>();
type DropReport = { lossId: string; dropped: number };

const restored = import.meta.env.PROD ? restorePending() : undefined;
const pending = restored?.incidents ?? [];
let dropped = restored?.dropped ?? 0;
let report = restored?.report;
let inFlight = false;
let sendingIncident: Incident | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? Math.min(value, 10_000)
    : 0;
}

function readReport(value: unknown): DropReport | undefined {
  if (!value || typeof value !== "object") return;
  const { lossId, dropped } = value as Partial<DropReport>;
  if (
    typeof lossId === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(lossId) &&
    readCount(dropped) === dropped
  )
    return { lossId, dropped };
}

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
    typeof release === "string" &&
    /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,24})?$/.test(release)
  );
}

function restorePending() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw || raw.length > 4096) return;
    const stored: unknown = JSON.parse(raw);
    const state = Array.isArray(stored) ? { incidents: stored } : stored;
    if (!state || typeof state !== "object") return;
    const { incidents, dropped, report } = state as Record<string, unknown>;
    return {
      incidents: Array.isArray(incidents)
        ? incidents
            .filter(validIncident)
            .slice(-MAX_PENDING)
            .map(({ event, requestId, section, release, queuedAt }) => ({
              event,
              requestId,
              section: browserSection(section),
              release,
              queuedAt,
            }))
        : [],
      dropped: readCount(dropped),
      report: readReport(report),
    };
  } catch {
    return;
  }
}

function expirePending(now: number): void {
  for (let index = pending.length - 1; index >= 0; index--) {
    if (
      pending[index] !== sendingIncident &&
      now - pending[index].queuedAt > MAX_AGE_MS
    ) {
      pending.splice(index, 1);
      markDropped();
    }
  }
}

function markDropped(): void {
  dropped = Math.min(dropped + 1, 10_000);
}

function persistPending(): void {
  try {
    if (pending.length || dropped || report)
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ incidents: pending, dropped, report }),
      );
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
  {
    deduplicate = true,
    cause,
  }: { deduplicate?: boolean; cause?: unknown } = {},
): string | undefined {
  if (!import.meta.env.PROD) return undefined;
  let codes: Map<BrowserJournalEvent, string> | undefined;
  if (
    (typeof cause === "object" && cause !== null) ||
    typeof cause === "function"
  ) {
    codes = causeIds.get(cause) ?? new Map();
    causeIds.set(cause, codes);
    const existing = codes.get(event);
    if (existing) return existing;
  }
  const section = currentSection();
  const group = section + "." + event;
  const previous = recent.get(group);
  const now = Date.now();
  if (!codes && deduplicate && previous && now - previous.at < 10_000)
    return previous.id;
  const id = newBrowserId();
  if (!id) return undefined;
  const requestId = `web_${id}`;
  if (codes) codes.set(event, requestId);
  else recent.set(group, { id: requestId, at: now });
  expirePending(now);
  if (pending.length === MAX_PENDING) {
    pending.splice(pending[0] === sendingIncident ? 1 : 0, 1);
    markDropped();
  }
  pending.push({ requestId, event, section, release: version, queuedAt: now });
  persistPending();
  void flushBrowserIncidents();
  return requestId;
}

async function flushBrowserIncidents(): Promise<void> {
  if (inFlight) return;
  expirePending(Date.now());
  persistPending();
  if (!navigator.onLine || retryTimer !== undefined) return;
  if (!report && dropped) {
    const lossId = newBrowserId();
    if (lossId) {
      report = { lossId, dropped };
      dropped = 0;
      persistPending();
    }
  }
  const sendingReport = report;
  const next = sendingReport ? undefined : pending[0];
  const payload = sendingReport
    ? { event: "journal.dropped", ...sendingReport }
    : next && {
        requestId: next.requestId,
        event: next.event,
        release: next.release,
        occurredAt: next.queuedAt,
        section: browserSection(next.section),
      };
  if (!payload) return;
  inFlight = true;
  sendingIncident = next;
  let retry: boolean;
  try {
    const response = await fetch("/api/v1/browser-diagnostics", {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2500),
    });
    retry = response.status >= 500 || response.status === 429;
  } catch {
    retry = true;
  } finally {
    inFlight = false;
    sendingIncident = undefined;
  }
  if (retry && (sendingReport || (next && pending.includes(next)))) {
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void flushBrowserIncidents();
    }, 60_000);
    return;
  }
  if (sendingReport) report = undefined;
  else if (next && pending[0] === next) pending.shift();
  persistPending();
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

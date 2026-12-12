import {
  BROWSER_JOURNAL_EVENTS,
  type BrowserJournalEvent,
  browserSection,
  supportRequestId,
  type BrowserSection,
} from "@janosik/shared";
import { APP_BASE } from "./app-path";
import { version } from "../../package.json";

/** Vite's normal development server forwards /api to the application.
 * Keep Vitest's implicit mocks and explicitly external dev APIs isolated. */
export function diagnosticsEnabled() {
  if (import.meta.env.PROD) return true;
  if (import.meta.env.MODE !== "development" || typeof window === "undefined")
    return false;
  try {
    const api = new URL(
      import.meta.env.VITE_API_URL ?? "/api/v1",
      window.location.href,
    );
    return api.origin === window.location.origin;
  } catch {
    return false;
  }
}

export function currentSection(): BrowserSection {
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

const requestTypes = ["json", "file", "stream", "document", "asset"] as const;
const results = [
  "offline",
  "cached",
  "cancelled",
  "no_response",
  "interrupted",
  "timeout",
  "not_sent",
] as const;
export type BrowserAttempt = {
  operationId: string;
  attemptId: string;
  requestType: (typeof requestTypes)[number];
  section: BrowserSection;
};
export type BrowserResult = (typeof results)[number];
type AttemptDetails = Partial<BrowserAttempt> & {
  result?: BrowserResult;
  responseRequestId?: string;
  status?: number;
};

// Freeze the release of the document that loaded this bundle. A manifest
// fetched later may already describe a different deployment.
const build =
  typeof document === "undefined"
    ? undefined
    : document.querySelector<HTMLMetaElement>('meta[name="janosik-build"]')
        ?.content;
export const clientRelease =
  build && /^janosik-[0-9a-f]{8}$/.test(build)
    ? `${version}-${build}`
    : version;

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** Session storage and messages from an older worker are untrusted. Project
 * the same bounded fields on admission, restore and delivery. */
function project(details: AttemptDetails): AttemptDetails {
  const {
    operationId,
    attemptId,
    requestType,
    result,
    status,
    responseRequestId,
  } = details;
  const section = browserSection(details.section);
  const fields: AttemptDetails = { section };
  if (
    typeof operationId === "string" &&
    uuid.test(operationId) &&
    typeof attemptId === "string" &&
    uuid.test(attemptId) &&
    requestType &&
    requestTypes.includes(requestType)
  ) {
    fields.operationId = operationId;
    fields.attemptId = attemptId;
    fields.requestType = requestType;
    if (result && results.includes(result)) fields.result = result;
    if (
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 100 &&
      status <= 599
    ) {
      fields.status = status;
      fields.responseRequestId = supportRequestId(responseRequestId);
    }
  }
  return fields;
}

type Incident = AttemptDetails & {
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

const restored = diagnosticsEnabled() ? restorePending() : undefined;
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
    if (!raw || raw.length > 16_384) return;
    const stored: unknown = JSON.parse(raw);
    const state = Array.isArray(stored) ? { incidents: stored } : stored;
    if (!state || typeof state !== "object") return;
    const { incidents, dropped, report } = state as Record<string, unknown>;
    return {
      incidents: Array.isArray(incidents)
        ? incidents
            .filter(validIncident)
            .slice(-MAX_PENDING)
            .map((item) => ({
              ...project(item),
              event: item.event,
              requestId: item.requestId,
              release: item.release,
              queuedAt: item.queuedAt,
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

export function newBrowserId(): string | undefined {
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

// Window also hears some errors caught by React. Give the boundary first
// refusal, and never inspect, stringify or persist a thrown value.
export function installGlobalDiagnostics(target: Window = window) {
  function report(
    event: "browser.javascript" | "browser.unhandled_rejection",
    cause: unknown,
  ) {
    if (!diagnosticsEnabled()) return;
    const section = currentSection();
    const identity =
      typeof cause === "function" ||
      (typeof cause === "object" && cause !== null)
        ? cause
        : undefined;
    queueMicrotask(() => {
      try {
        if (identity && causeIds.has(identity)) return;
        // Coalesce bursts per section even when each throw creates a new Error.
        const id = recordBrowserIncident(event, { section });
        if (identity && id) causeIds.set(identity, new Map([[event, id]]));
      } catch {
        // Instrumentation must not raise another window error.
      }
    });
  }
  function onError(e: ErrorEvent) {
    if (e instanceof ErrorEvent) report("browser.javascript", e.error);
  }
  function onRejection(e: PromiseRejectionEvent) {
    report("browser.unhandled_rejection", e.reason);
  }
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}

export function recordBrowserIncident(
  event: BrowserJournalEvent,
  {
    deduplicate = true,
    cause,
    ...details
  }: { deduplicate?: boolean; cause?: unknown } & AttemptDetails = {},
): string | undefined {
  if (!diagnosticsEnabled() || !eventNames.has(event)) return undefined;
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
  // A sign-in form can be mounted over any deep link. Freeze the action's
  // section now so navigation during an offline retry cannot relabel it.
  const facts = project(details);
  const section = facts.section ?? currentSection();
  const group = section + "." + event;
  const previous = recent.get(group);
  const now = Date.now();
  if (
    !facts.attemptId &&
    !codes &&
    deduplicate &&
    previous &&
    now - previous.at < 10_000
  )
    return previous.id;
  const id = newBrowserId();
  if (!id) return undefined;
  const requestId = `web_${id}`;
  if (codes) codes.set(event, requestId);
  else if (!facts.attemptId) recent.set(group, { id: requestId, at: now });
  enqueue({
    ...facts,
    requestId,
    event,
    section,
    release: clientRelease,
    queuedAt: now,
  });
  return requestId;
}

function enqueue(item: Incident) {
  if (pending.some((incident) => incident.requestId === item.requestId)) return;
  expirePending(Date.now());
  if (pending.length === MAX_PENDING) {
    pending.splice(pending[0] === sendingIncident ? 1 : 0, 1);
    markDropped();
  }
  pending.push(item);
  persistPending();
  void flushBrowserIncidents();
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
        ...project(next),
      };
  if (!payload) return;
  inFlight = true;
  sendingIncident = next;
  let retry: boolean;
  try {
    const attemptId = newBrowserId();
    const operationId = sendingReport?.lossId ?? next?.requestId.slice(4);
    const response = await fetch("/api/v1/browser-diagnostics", {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: {
        "Content-Type": "application/json",
        ...(attemptId && operationId
          ? {
              "X-Operation-Id": operationId,
              "X-Attempt-Id": attemptId,
              "X-Client-Release": clientRelease,
              "X-Client-Section": next?.section ?? "app",
              "X-Client-Request": "json",
            }
          : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2500),
    });
    // Only the collector-backed 204 acknowledges this exact event.
    retry = response.status !== 204;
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
  else if (next && pending[0] === next) {
    pending.shift();
    if (isWorkerIncident(next)) {
      confirmed.add(next.requestId);
      const oldest = confirmed.values().next().value;
      if (confirmed.size > MAX_PENDING && oldest) confirmed.delete(oldest);
      acknowledgeWorker(next.requestId);
    }
  }
  persistPending();
  void flushBrowserIncidents();
}

const confirmed = new Set<string>();

function isWorkerIncident(item: Incident) {
  return (
    item.event === "browser.pwa_precache" ||
    (item.event === "browser.network" &&
      (item.requestType === "document" || item.requestType === "asset"))
  );
}

function acknowledgeWorker(id: string) {
  try {
    navigator.serviceWorker?.controller?.postMessage({
      type: "JANOSIK_DIAGNOSTICS_ACK",
      id,
    });
  } catch {
    // The next page can redeliver the same id after a worker upgrade.
  }
}

/** Startup runs before the app bundle, and a navigation can complete before
 * there is a window for the worker to notify. Import their durable hand-off. */
export function receiveBrowserIncident(value: unknown): void {
  if (!diagnosticsEnabled() || !validIncident(value)) return;
  const { requestId, event, release, queuedAt } = value;
  if (confirmed.has(requestId)) {
    acknowledgeWorker(requestId);
    return;
  }
  enqueue({ ...project(value), requestId, event, release, queuedAt });
}

if (diagnosticsEnabled()) {
  try {
    const key = "janosik-startup-diagnostics";
    const raw = sessionStorage.getItem(key);
    if (raw && raw.length < 16_384) {
      const queued: unknown = JSON.parse(raw);
      if (Array.isArray(queued))
        queued.slice(-MAX_PENDING).forEach(receiveBrowserIncident);
      sessionStorage.removeItem(key);
    }
  } catch {
    // No browser storage is required for normal delivery.
  }
  window.addEventListener("online", () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    void flushBrowserIncidents();
  });
  queueMicrotask(() => void flushBrowserIncidents());
}

export const JOURNAL_SOURCES = ["api", "mcp", "browser", "proxy"] as const;
export type JournalSource = (typeof JOURNAL_SOURCES)[number];
export const BROWSER_JOURNAL_EVENTS = [
  "browser.react",
  "browser.route",
  "browser.chunk",
  "browser.network",
  "browser.timeout",
  "browser.unavailable",
  "browser.local_storage",
  "browser.startup",
  "browser.pwa_registration",
  "browser.pwa_update",
  "browser.pwa_precache",
] as const;
export type BrowserJournalEvent = (typeof BROWSER_JOURNAL_EVENTS)[number];
export type JournalLevel = "debug" | "info" | "warn" | "error";

export const JOURNAL_SESSION_HEADER = "x-janosik-journal-session";

/** Admin-only, bounded facts. Never store raw paths or request bodies. */
export type JournalCardLookup =
  | { reason: "key_as_id" | "key_not_found"; key?: string }
  | { reason: "id_not_found"; id?: string }
  | { reason: "invalid_key" };

export const BROWSER_SECTIONS = [
  "board",
  "admin",
  "share",
  "account",
  "auth",
  "app",
] as const;
export type BrowserSection = (typeof BROWSER_SECTIONS)[number];
export function browserSection(value: unknown): BrowserSection | undefined {
  return BROWSER_SECTIONS.find((section) => value === section);
}

export interface JournalContext {
  section?: BrowserSection;
  cardId?: string;
  expectedVersion?: number;
  batchSize?: number;
  operation?: "byKey" | "byId" | "cardsList";
  attempt?: number;
  maxAttempts?: number;
  actor?: "human" | "agent" | "admin" | "anonymous";
  boardId?: string;
  cardLookup?: JournalCardLookup;
  retryAfter?: number;
  currentVersion?: number;
  limit?: number;
  current?: number;
}

export interface JournalEntry {
  context?: JournalContext;
  source: JournalSource;
  level: JournalLevel;
  event: string;
  requestId?: string;
  upstreamRequestId?: string;
  commandId?: string;
  runId?: string;
  code?: string;
  status?: number;
  durationMs?: number;
  occurredAt?: number;
  dropped?: number;
  lossId?: string;
  owner?: string;
  release?: string;
}

export interface JournalRecord extends JournalEntry {
  id: string;
  time: number;
}

export type OwnJournalRecord = Omit<JournalRecord, "id" | "owner" | "context">;
export interface OwnJournalResult {
  records: OwnJournalRecord[];
}

export interface JournalFile {
  name: string;
  bytes: number;
  createdAt: number;
  firstAt: number | null;
  lastAt: number | null;
  active: boolean;
}

export type JournalFault =
  "write" | "read" | "retention" | "proxy_starting" | "proxy_address";
export interface JournalPage {
  faults?: JournalFault[];
  linked?: JournalRecord[];
  incompleteLinks?: boolean;
  unindexed?: boolean;
  cursorExpired?: boolean;
  records: JournalRecord[];
  nextCursor: string | null;
  rejected: number;
  transportDropped?: Partial<Record<JournalSource, number>>;
  storage: {
    files: JournalFile[];
    usedBytes: number;
    maxBytes: number;
    maxFiles: number;
    oldestAt: number | null;
    latestAt: number | null;
    rotatedAt: number | null;
  };
}

export interface JournalQuery {
  match?: "runId" | "commandId";
  requestId?: string;
  level?: JournalLevel;
  source?: JournalSource;
  since?: string;
  until?: string;
  cursor?: string;
}

export function supportRequestId(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(value) &&
    !/(?:jnk_|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)/i.test(value)
    ? value
    : undefined;
}

const QUEUE_LIMIT = 256;
const BATCH_LIMIT = 32;
// Match the collector ingress limit, including JSON punctuation.
const MAX_BATCH_BYTES = 24 * 1024;
const encoder = new TextEncoder();
const TIMEOUT_MS = 1500;
const BACKOFF_MS = 5000;

export function journalEndpoint(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return undefined;
    return new URL("/records", url);
  } catch {
    return undefined;
  }
}

/** Bounded, best-effort delivery outside the request's awaited work. */
export class JournalTransport {
  private readonly queue: JournalEntry[] = [];
  private drainFlight: Promise<void> | undefined;
  private draining = false;
  private retryAt = 0;
  private pendingLoss = 0;
  private lossReport?: { id: string; count: number };
  private retryTimer?: ReturnType<typeof setTimeout>;
  private closing = false;

  constructor(
    private readonly endpoint: URL | undefined,
    private readonly source: JournalSource,
    private readonly auth?: () => Promise<Record<string, string>>,
  ) {}

  push(entry: Omit<JournalEntry, "source">): void {
    if (!this.endpoint || this.closing) return;
    if (Date.now() < this.retryAt || this.queue.length >= QUEUE_LIMIT) {
      this.pendingLoss++;
      this.scheduleDrain();
      return;
    }
    this.queue.push({ ...entry, source: this.source });
    this.scheduleDrain();
  }

  async flush(): Promise<void> {
    this.closing = true;
    clearTimeout(this.retryTimer);
    await this.drainFlight;
  }

  private scheduleDrain(): void {
    if (this.closing || this.draining || this.retryTimer) return;
    const delay = this.retryAt - Date.now();
    if (delay > 0) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.scheduleDrain();
      }, delay);
      this.retryTimer.unref();
      return;
    }
    this.draining = true;
    this.drainFlight = Promise.resolve().then(() => this.drain());
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0 || this.pendingLoss > 0) {
      // Keep the same report across retries, including when a collector
      // commits the batch but the response is lost.
      if (this.pendingLoss > 0 && !this.lossReport) {
        this.lossReport = { id: crypto.randomUUID(), count: this.pendingLoss };
      }
      const report = this.lossReport;
      const batch: string[] = [];
      let bytes = 2;
      if (report) {
        const marker = JSON.stringify({
          source: this.source,
          event: "journal.dropped",
          level: "warn",
          dropped: report.count,
          lossId: report.id,
        });
        batch.push(marker);
        bytes += marker.length;
      }
      let consumed = 0;
      for (const row of this.queue) {
        if (batch.length === BATCH_LIMIT) break;
        const encoded = JSON.stringify(row);
        const size = encoder.encode(encoded).byteLength;
        if (size + 2 > MAX_BATCH_BYTES) {
          this.pendingLoss++;
          consumed++;
          continue;
        }
        const nextBytes = bytes + size + (batch.length ? 1 : 0);
        if (nextBytes > MAX_BATCH_BYTES) break;
        batch.push(encoded);
        bytes = nextBytes;
        consumed++;
      }
      this.queue.splice(0, consumed);
      if (!batch.length) continue;
      const entries = batch.length - (report ? 1 : 0);
      try {
        const response = await fetch(this.endpoint!, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(await this.auth?.()),
          },
          redirect: "error",
          body: "[" + batch.join(",") + "]",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Journal batch refused");
        }
        await response.arrayBuffer();
        if (report) {
          this.pendingLoss -= report.count;
          this.lossReport = undefined;
        }
      } catch {
        this.retryAt = Date.now() + BACKOFF_MS;
        this.pendingLoss += entries + this.queue.length;
        this.queue.length = 0;
        this.draining = false;
        this.scheduleDrain();
        return;
      }
    }
    this.draining = false;
  }
}

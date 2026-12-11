export type JournalSource = "api" | "mcp";
export type JournalLevel = "debug" | "info" | "warn" | "error";

export interface JournalEntry {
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
  dropped?: number;
}

export interface JournalRecord extends JournalEntry {
  id: string;
  time: number;
}

export interface JournalFile {
  name: string;
  bytes: number;
  createdAt: number;
  firstAt: number | null;
  lastAt: number | null;
  active: boolean;
}

export interface JournalPage {
  records: JournalRecord[];
  nextCursor: string | null;
  rejected: number;
  transportDropped?: number;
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
  requestId?: string;
  level?: JournalLevel;
  source?: JournalSource;
  since?: string;
  cursor?: string;
}

export function supportRequestId(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(value) &&
    !/^jnk_/i.test(value)
    ? value
    : undefined;
}

const QUEUE_LIMIT = 256;
const BATCH_LIMIT = 32;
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
  private loss = 0;

  constructor(
    private readonly endpoint: URL | undefined,
    private readonly source: JournalSource,
  ) {}

  get dropped(): number {
    return this.loss;
  }

  push(entry: Omit<JournalEntry, "source">): void {
    if (!this.endpoint) return;
    if (Date.now() < this.retryAt || this.queue.length >= QUEUE_LIMIT) {
      this.drop(1);
      return;
    }
    this.queue.push({ ...entry, source: this.source });
    if (this.draining) return;
    this.draining = true;
    this.drainFlight = Promise.resolve().then(() => this.drain());
  }

  async flush(): Promise<void> {
    await this.drainFlight;
  }

  private drop(count: number): void {
    this.pendingLoss += count;
    this.loss += count;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const lost = this.pendingLoss;
      const batch = this.queue.splice(0, BATCH_LIMIT - (lost > 0 ? 1 : 0));
      if (lost > 0) {
        batch.unshift({
          source: this.source,
          event: "journal.dropped",
          level: "warn",
          dropped: lost,
        });
      }
      try {
        const response = await fetch(this.endpoint!, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Journal batch refused");
        }
        await response.arrayBuffer();
        this.pendingLoss -= lost;
      } catch {
        this.retryAt = Date.now() + BACKOFF_MS;
        this.drop(batch.length - (lost > 0 ? 1 : 0) + this.queue.length);
        this.queue.length = 0;
      }
    }
    this.draining = false;
  }
}

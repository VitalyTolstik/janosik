export const JOURNAL_SOURCES = ["api", "mcp", "browser", "proxy"] as const;
export type JournalSource = (typeof JOURNAL_SOURCES)[number];
export const BROWSER_JOURNAL_EVENTS = [
  "browser.javascript",
  "browser.unhandled_rejection",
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
  commentKind?:
    "note" | "status" | "question" | "blocker" | "evidence" | "handoff";
  authMethod?: "password" | "oauth" | "refresh" | "totp" | "code" | "token";
  phase?:
    | "requested"
    | "issued"
    | "verified"
    | "expired"
    | "revoked"
    | "blocked"
    | "declined"
    | "accepted"
    | "cancelled"
    | "paused"
    | "active"
    | "closed"
    | "pending"
    | "approved"
    | "applied"
    | "reverted"
    | "rejected"
    | "running"
    | "failed"
    | "ready"
    | "stopped"
    | "partial"
    | "redeemed"
    | "stale"
    | "deleted"
    | "consumed"
    | "waiting_approval"
    | "idle"
    | "completed"
    | "queued"
    | "superseded"
    | "skipped";
  scope?:
    | "personal"
    | "all"
    | "board"
    | "session"
    | "global"
    | "single"
    | "bulk"
    | "member"
    | "operator";
  role?:
    "owner" | "editor" | "viewer" | "admin" | "member" | "master" | "operator";
  permission?: "observer" | "worker" | "reviewer" | "admin";
  language?: "ru" | "en";
  channel?: "email" | "inbox" | "announcement";
  exportType?: "board" | "personal" | "admin";
  versionBefore?: number;
  versionAfter?: number;
  removed?: number;
  remaining?: number;
  created?: number;
  recipients?: number;
  expires?: boolean;
  comments?: boolean;
  attachments?: boolean;
  journalRead?: boolean;
  readOnly?: boolean;
  canApply?: boolean;
  stale?: boolean;
  paused?: boolean;
  changedFields?: Array<
    | "title"
    | "description"
    | "dueDate"
    | "priority"
    | "cover"
    | "columnId"
    | "assigneeId"
    | "position"
    | "epicId"
    | "labelId"
    | "done"
    | "access"
    | "policy"
    | "role"
    | "permissions"
    | "scope"
    | "limit"
    | "expiry"
    | "profile"
    | "language"
    | "notifications"
    | "email"
    | "oauth"
    | "security"
    | "retention"
    | "delivery"
    | "features"
    | "maintenance"
    | "throttle"
    | "schedule"
    | "layout"
  >;

  dependency?:
    | "oauth_token"
    | "oauth_profile"
    | "smtp"
    | "api"
    | "journal_read"
    | "journal_write"
    | "journal_retention"
    | "postgres"
    | "redis"
    | "cache"
    | "queue"
    | "security_audit"
    | "admin_security_audit"
    | "password_reset_audit"
    | "audit"
    | "activity"
    | "runtime"
    | "migration"
    | "index"
    | "journal";
  backend?: "redis" | "memory" | "fallback";
  trigger?: "request" | "scheduler" | "worker" | "legacy";
  protocol?: "smtp" | "http";
  job?:
    | "send"
    | "broadcast"
    | "digest"
    | "due-reminders"
    | "transcode"
    | "sweep"
    | "demo"
    | "media"
    | "export"
    | "invitation"
    | "reminder"
    | "attention";
  requestType?: "json" | "file" | "stream" | "document" | "asset";
  result?:
    | "offline"
    | "cached"
    | "cancelled"
    | "no_response"
    | "interrupted"
    | "timeout"
    | "not_sent";
  payload?: "empty" | "omitted" | "metadata" | "stream";
  fileClass?: "image" | "video" | "audio" | "document" | "other";
  change?:
    | "created"
    | "updated"
    | "deleted"
    | "restored"
    | "copied"
    | "imported"
    | "archived"
    | "replayed"
    | "unchanged"
    | "rolled_back"
    | "rejected";
  variant?:
    | "starter"
    | "blank"
    | "snapshot"
    | "live"
    | "template"
    | "original"
    | "thumbnail"
    | "poster"
    | "content"
    | "summary"
    | "full"
    | "delta"
    | "stream"
    | "page";
  linkType?:
    | "blocks"
    | "relates"
    | "duplicates"
    | "relates_to"
    | "blocked_by"
    | "duplicate";
  delayMs?: number;
  timeoutMs?: number;
  position?: number;
  previousPosition?: number;
  byteCount?: number;
  pageSize?: number;
  revision?: number;
  total?: number;
  completed?: number;
  affected?: number;
  index?: number;
  hasCursor?: boolean;
  held?: boolean;
  hasRange?: boolean;
  hasMore?: boolean;
  resync?: boolean;
  truncated?: boolean;
  filtered?: boolean;
  desired?: boolean;
  wasDone?: boolean;
  done?: boolean;
  assigned?: boolean;
  operationId?: string;
  attemptId?: string;
  parentAttemptId?: string;
  bootId?: string;
  parentRequestId?: string;
  responseRequestId?: string;
  parentRunId?: string;
  smtpStatus?: number;
  clientRelease?: string;

  publisher?: "api" | "mcp";
  proxy?: "nginx" | "caddy";
  cache?:
    | "off"
    | "hit"
    | "miss"
    | "bypass"
    | "expired"
    | "stale"
    | "updating"
    | "revalidated";
  method?: string;
  route?: string;
  boardVersion?: number;
  response?: "complete" | "disconnected" | "failed";
  count?: number;
  canRevert?: boolean;
  withinLimit?: boolean;
  skipped?: number;
  transport?: "stdio" | "http";
  stage?:
    | "message"
    | "gateway"
    | "sdk"
    | "api"
    | "readiness"
    | "authentication"
    | "static"
    | "enqueue"
    | "worker"
    | "outbound"
    | "service"
    | "audit";
  tool?: string;
  commandConfirmed?: boolean;
  mode?: "read" | "write" | "preview";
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
  schema?: 1;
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
  deliveryId?: string;
  id: string;
  time: number;
}

export type OwnJournalRecord = Omit<
  JournalRecord,
  "id" | "owner" | "context" | "deliveryId" | "schema"
>;
export interface OwnJournalResult {
  records: OwnJournalRecord[];
  nextCursor?: string;
}

export const JOURNAL_ENTITY_KINDS = [
  "board",
  "card",
  "epic",
  "column",
  "label",
  "link",
  "checklist",
  "item",
  "comment",
  "revision",
  "attachment",
  "avatar",
  "user",
  "member",
  "invitation",
  "share",
  "snapshot",
  "session",
  "token",
  "approval",
  "plan",
  "run",
  "command",
  "admin",
  "settings",
  "notification",
  "announcement",
  "email",
  "export",
  "demo",
  "workflow",
  "activity",
  "audit",
  "authCode",
  "template",
  "operation",
  "queue",
  "service",
  "request",
] as const;
export type JournalEntityKind = (typeof JOURNAL_ENTITY_KINDS)[number];
export interface JournalEntityRef {
  kind: JournalEntityKind;
  ref: string;
  role:
    | "actor"
    | "target"
    | "source"
    | "destination"
    | "parent"
    | "returned"
    | "scope";
  key?: string;
  boardId?: string;
}
export interface JournalHistoryQuery {
  kind: JournalEntityKind;
  value: string;
  boardId?: string;
  since?: string;
  until?: string;
  cursor?: string;
  mode?: "changes" | "reads" | "failures";
  source?: JournalSource;
  level?: JournalLevel;
}
export const JOURNAL_CHECK_KINDS = [
  "board",
  "column",
  "card",
  "epic",
  "label",
  "checklist",
  "item",
] as const;
export const JOURNAL_STEP_CHECKS_LIMIT = 16;
export type JournalVersionCheck = {
  kind: (typeof JOURNAL_CHECK_KINDS)[number];
  ref?: string;
  expected: number;
  current?: number;
};
export interface JournalStep {
  command: string;
  type: string;
  outcome: "changed" | "unchanged" | "replayed" | "rejected" | "rolled_back";
  version?: number;
  expected?: number;
  /** Legacy ifMatch checks a board sequence, distinct from the version of a board row. */
  expectedSeq?: number;
  currentSeq?: number;
  checks?: JournalVersionCheck[];
  checksTruncated?: boolean;
}
export interface JournalHistoryRecord extends JournalRecord {
  steps?: JournalStep[];
  quotaAudits?: import("./quota").QuotaAuditFact[];
  outcome:
    | "changed"
    | "read"
    | "failed"
    | "unknown"
    | "pending"
    | "preview"
    | "replayed"
    | "accepted";
  entities: JournalEntityRef[];
  schemaVersion?: number;
  delivery?: "pending" | "sent" | "disabled" | "failed";
}
export interface JournalHistoryPage {
  historyCapacity?: HistoryCapacity | null;
  records: JournalHistoryRecord[];
  nextCursor: string | null;
  boards: string[];
  incomplete: boolean;
  observedSince?: number;
  pendingDeliveries?: number;
  rejectedDeliveries?: number;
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
  | "write"
  | "read"
  | "receipt"
  | "retention"
  | "proxy_starting"
  | "proxy_address";
/** Admin-only, measured independently of the rotating collector files. */
export interface HistoryCapacity {
  historyBytes: number;
  queueBytes: number;
  budgetBytes: number;
  sampledAt: number;
  change: { bytes: number; since: number } | null;
}

export interface JournalPage {
  /** Absent on older servers, null when measurement failed. */
  historyCapacity?: HistoryCapacity | null;
  proxyDuplicates?: number;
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
    retentionRevision?: string;
    metadataBytes?: number;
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

/** Entries omitted from rejectedIndices are committed, including duplicates.
 * Older collectors only returned the count. The durable outbox can probe
 * these legacy partial batches individually with the original event IDs. */
export function journalAcknowledgement(value: unknown, length: number) {
  const receipt = value as {
    accepted?: unknown;
    rejectedIndices?: unknown;
  } | null;
  const accepted = receipt?.accepted;
  if (
    typeof accepted !== "number" ||
    !Number.isInteger(accepted) ||
    accepted < 0 ||
    accepted > length
  )
    throw Error("Invalid journal acknowledgement");
  const rejected = receipt?.rejectedIndices;
  if (rejected === undefined) {
    return {
      accepted,
      rejected:
        accepted === length
          ? []
          : accepted === 0
            ? Array.from({ length }, (_, i) => i)
            : undefined,
    };
  }
  if (
    !Array.isArray(rejected) ||
    rejected.length !== length - accepted ||
    rejected.some((n) => !Number.isInteger(n) || n < 0 || n >= length) ||
    new Set(rejected).size !== rejected.length
  )
    throw Error("Invalid journal acknowledgement");
  return { accepted, rejected: rejected as number[] };
}

/** Bounded, best-effort delivery outside the request's awaited work. */
export class JournalTransport {
  private readonly queue: (JournalEntry & { transportId: string })[] = [];
  private rejectedCount = 0;
  get rejected() {
    return this.rejectedCount;
  }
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
    private readonly onRejected?: (count: number) => void,
  ) {}

  push(entry: Omit<JournalEntry, "source">): void {
    if (!this.endpoint || this.closing) return;
    if (this.queue.length >= QUEUE_LIMIT) {
      this.pendingLoss++;
      this.scheduleDrain();
      return;
    }
    this.queue.push({
      ...entry,
      source: this.source,
      transportId: crypto.randomUUID(),
    });
    this.scheduleDrain();
  }

  async flush(): Promise<void> {
    this.closing = true;
    clearTimeout(this.retryTimer);
    await this.drainFlight;
    if (this.queue.length || this.pendingLoss) await this.drain();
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
    // When producers keep filling the queue, alternate reports and normal
    // batches so that new overflow cannot indefinitely starve queued rows.
    let reported = false;
    while (this.queue.length > 0 || this.pendingLoss > 0) {
      // Keep the same report across retries, including when a collector
      // commits the batch but the response is lost.
      if (this.pendingLoss > 0 && !this.lossReport) {
        this.lossReport = { id: crypto.randomUUID(), count: this.pendingLoss };
      }
      const report: typeof this.lossReport =
        reported && this.queue.length ? undefined : this.lossReport;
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
      // A separate report keeps its acknowledgement unambiguous even with
      // count-only collectors. Never clear it on an unknown response.
      let consumed = 0;
      for (const row of report ? [] : this.queue) {
        if (batch.length === BATCH_LIMIT) break;
        const encoded = JSON.stringify(row);
        const size = encoder.encode(encoded).byteLength;
        if (size + 2 > MAX_BATCH_BYTES) {
          if (batch.length) break;
          this.pendingLoss++;
          this.queue.shift();
          break;
        }
        const nextBytes = bytes + size + (batch.length ? 1 : 0);
        if (nextBytes > MAX_BATCH_BYTES) break;
        batch.push(encoded);
        bytes = nextBytes;
        consumed++;
      }
      if (!batch.length) continue;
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
        const { accepted } = journalAcknowledgement(
          await response.json(),
          batch.length,
        );
        reported = !!report;
        if (report) {
          if (accepted !== 1) {
            this.rejectedCount += report.count;
            this.onRejected?.(report.count);
          }
          this.pendingLoss -= report.count;
          this.lossReport = undefined;
        } else {
          // A valid partial receipt is final. Its rejected entries are
          // accounted for by the collector, never as a second dropped marker.
          this.queue.splice(0, consumed);
          const refused = batch.length - accepted;
          if (refused) {
            this.rejectedCount += refused;
            this.onRejected?.(refused);
          }
        }
        this.retryAt = 0;
      } catch {
        this.retryAt = Date.now() + BACKOFF_MS;
        // Keep bounded pending rows and their IDs until the collector
        // acknowledges them. A lost HTTP response may follow a commit.
        this.draining = false;
        this.scheduleDrain();
        return;
      }
    }
    this.draining = false;
  }
}

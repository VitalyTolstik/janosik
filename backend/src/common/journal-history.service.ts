import {
  BadRequestException,
  Injectable,
  Logger,
  type OnModuleDestroy,
} from "@nestjs/common";
import {
  Prisma,
  type JournalRelation,
  type JournalAttempt,
} from "@prisma/client";
import {
  JOURNAL_ENTITY_KINDS,
  JOURNAL_SOURCES,
  MAX_QUOTA_AUDIT_FACTS,
  readQuotaAuditFacts,
  supportRequestId,
  type JournalEntityKind,
  type JournalEntityRef,
  type JournalHistoryRecord,
  type JournalStep,
  type JournalHistoryPage,
} from "@janosik/shared";
import { PrismaService } from "./prisma/prisma.service";
import {
  currentAttempt,
  currentRequestId,
  currentJournalCapture,
} from "./request-context";
import { randomUUID } from "node:crypto";
import {
  clientPair,
  JournalCheckpoint,
  responseDigest,
} from "./journal-checkpoint";
import { JournalDelivery } from "./journal-delivery";
import {
  bindHistory,
  unbindHistory,
  type QuotaAuditAttempt,
  type Reference,
} from "./journal-events";
import { journalOperation } from "./journal-operation";
import {
  journalFacts,
  type JournalContext,
  type JournalEntry,
} from "@janosik/shared";
import {
  JournalLinks,
  searchRef,
  entityRef,
  useJournalNamespace,
} from "./journal-entities";
import type { RequestLogEntry } from "./request-log";

const PAGE = 30;
const RELATED_LIMIT = 80;
type Outcome = JournalHistoryRecord["outcome"];
type Db = Prisma.TransactionClient;
type Key = { attempt: string; requestId: string; startedAt: Date };

export function requestKey(): Key | undefined {
  const requestId = currentRequestId(),
    attempt = currentAttempt();
  return attempt && requestId
    ? { requestId, attempt, startedAt: new Date() }
    : undefined;
}

/** An HTTP finish and a late commit can reach the same attempt in either order. */
function mergeQuotaAuditJson(
  first: Prisma.Sql,
  second: Prisma.Sql,
): Prisma.Sql {
  return Prisma.sql`
    CASE
      WHEN ${first} IS NULL THEN ${second}
      WHEN ${second} IS NULL THEN ${first}
      ELSE (
        SELECT jsonb_agg(fact ORDER BY first_seen)
        FROM (
          SELECT fact, min(ordinal) AS first_seen
          FROM jsonb_array_elements(${first} || ${second})
            WITH ORDINALITY AS candidate(fact, ordinal)
          GROUP BY fact
          ORDER BY first_seen
          LIMIT ${MAX_QUOTA_AUDIT_FACTS}
        ) AS bounded
      )
    END`;
}

async function link(tx: Db, seq: bigint, links: JournalLinks) {
  const data = [...links.refs.values()].map((item) => ({
    ...item,
    seq,
    boardId: item.boardId ?? "",
  }));
  for (let i = 0; i < data.length; i += 2000) {
    await tx.journalRelation.createMany({
      data: data.slice(i, i + 2000),
      skipDuplicates: true,
    });
  }
}

/** Persist the verified edges in the command transaction. Aborting a batch
 * rolls back its edges and its changed state together with the writes. */
export async function persistCommand(
  tx: Db,
  key: Key,
  links: JournalLinks,
  boardId: string,
  outcome: "accepted" | "changed" | "replayed",
) {
  const capture = currentJournalCapture();
  const actor = capture?.actor?.(links, boardId);
  const event = capture?.workerEvent ?? "http.pending";
  // A bulk request commits each transaction separately. Append only this
  // transaction's steps (and any preceding refusals), in commit order.
  // A socket close can finalize the HTTP side before the last write commits.
  const [{ seq }] = await tx.$queryRaw<{ seq: bigint }[]>`
    INSERT INTO "JournalAttempt" AS current ("attempt","requestId","startedAt","actor","event","outcome","steps")
    VALUES (${key.attempt}::uuid, ${key.requestId}, ${key.startedAt}, ${actor ?? null}, ${event}, ${outcome}, ${JSON.stringify(capture?.steps ?? [])}::jsonb)
    ON CONFLICT ("attempt") DO UPDATE SET
      "actor"=COALESCE(excluded."actor",current."actor"),
      "outcome"=CASE
        WHEN 'changed' IN (current."outcome",excluded."outcome") THEN 'changed'
        WHEN 'accepted' IN (current."outcome",excluded."outcome") THEN 'accepted'
        ELSE excluded."outcome" END,
      "steps"=COALESCE(current."steps",'[]'::jsonb) || excluded."steps"
    RETURNING "seq"`;
  await link(tx, seq, links);
}

function classify(entry: RequestLogEntry): Outcome {
  if (
    entry.code === "job_retry" ||
    entry.code === "job_partial_failure" ||
    entry.code === "journal_partial" ||
    entry.code === "transfer_failed" ||
    entry.code === "oauth_failed" ||
    (entry.journalLevel === "warn" &&
      entry.journalEvent?.startsWith("oauth.") &&
      entry.status >= 300 &&
      entry.status < 400) ||
    entry.status >= 400 ||
    entry.journalLevel === "error"
  )
    return "failed";
  if (
    entry.code === "client_disconnected" ||
    entry.context?.response === "disconnected" ||
    entry.journalLevel === "warn"
  )
    return "unknown";
  if (entry.context?.mode === "preview") return "preview";
  if (entry.context?.change === "replayed") return "replayed";
  if (entry.context?.mode === "read") return "read";
  if (
    entry.context?.change &&
    !["rejected", "rolled_back", "unchanged"].includes(entry.context.change)
  )
    return "changed";
  return "accepted";
}

function invalid(): never {
  throw new BadRequestException("Invalid history filter");
}
function parseTime(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 32) return invalid();
  const date = new Date(
    /^\d{1,15}$/.test(value) ? Number(value) : Date.parse(value),
  );
  if (!Number.isFinite(date.getTime())) return invalid();
  return date;
}
function identifier(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(value) ||
    !supportRequestId(value)
  )
    return invalid();
  return value;
}
// A legacy HTTP principal may have no board on its link. Only inherit a
// single verified board scope when we can see the entire set of relations.
function scopedPrincipals(links: JournalRelation[]) {
  const scopes = new Set(
    links
      .filter(
        (l) => l.kind === "board" && l.role === "scope" && l.ref === l.boardId,
      )
      .map((l) => l.ref),
  );
  const boardId =
    links.length <= RELATED_LIMIT && scopes.size === 1
      ? [...scopes][0]
      : undefined;
  const seen = new Set<string>();
  const scoped = new Set(
    links
      .filter((l) => l.role === "actor" && l.boardId)
      .map((l) => l.kind + ":" + l.ref),
  );
  const result: JournalRelation[] = [];
  for (const link of links) {
    if (link.role !== "actor") {
      result.push(link);
      continue;
    }
    const principal = link.kind + ":" + link.ref;
    if (!link.boardId && scoped.has(principal)) continue;
    const target = link.boardId || boardId || "";
    const key = principal + ":" + target;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(target === link.boardId ? link : { ...link, boardId: target });
  }
  return result;
}

function dto(
  row: JournalAttempt & { links: JournalRelation[] },
): JournalHistoryRecord {
  const quotaAudits = readQuotaAuditFacts(row.quotaAudits);
  const entities = scopedPrincipals(row.links)
    .slice(0, RELATED_LIMIT)
    .map(({ kind, ref, role, key, boardId }) => ({
      kind: kind as JournalEntityKind,
      ref,
      role: role as JournalEntityRef["role"],
      key: key ?? undefined,
      boardId: boardId || undefined,
    }));
  return {
    id: row.seq.toString(),
    ...(quotaAudits.length > 0 && { quotaAudits }),
    steps: Array.isArray(row.steps)
      ? (row.steps as unknown as JournalStep[]).map(
          ({
            command,
            type,
            outcome,
            version,
            expected,
            expectedSeq,
            currentSeq,
            checks,
            checksTruncated,
          }) => ({
            command,
            type,
            outcome,
            version,
            expected,
            expectedSeq,
            currentSeq,
            checks,
            checksTruncated,
          }),
        )
      : undefined,
    schemaVersion: row.schemaVersion,
    delivery: row.delivery as JournalHistoryRecord["delivery"],
    upstreamRequestId: row.parentRequestId ?? undefined,
    time: row.startedAt.getTime(),
    event: row.event,
    requestId: row.requestId || undefined,
    level: row.level as JournalHistoryRecord["level"],
    source: row.source as JournalHistoryRecord["source"],
    status: row.status ?? undefined,
    durationMs: row.durationMs ?? undefined,
    code: row.code ?? undefined,
    outcome: row.outcome as Outcome,
    entities,
    context: {
      ...(row.event === "demo.command"
        ? ({ stage: "worker", job: "demo" } as const)
        : {}),
      method: row.method ?? undefined,
      route: row.route ?? undefined,
      actor:
        (row.actor as "admin" | "agent" | "human" | "anonymous" | undefined) ??
        undefined,
      mode:
        row.outcome === "preview"
          ? "preview"
          : row.outcome === "read"
            ? "read"
            : row.event === "demo.command"
              ? "write"
              : undefined,
    },
  };
}

type Work = () => Promise<unknown>;

@Injectable()
export class JournalHistoryService implements OnModuleDestroy {
  private readonly logger = new Logger(JournalHistoryService.name);
  private readonly pending = new Set<Promise<void>>();
  private readonly backlog = new Map<
    string,
    { key: Key; work: Work; phase: string }
  >();
  private readonly delivery: JournalDelivery;
  private readonly checkpoint: JournalCheckpoint;
  private since?: number;
  private lost = false;
  private retry?: NodeJS.Timeout;
  private closed = false;
  constructor(private readonly db: PrismaService) {
    this.delivery = new JournalDelivery(db);
    this.checkpoint = new JournalCheckpoint(db, this.delivery.endpoint);
  }
  get durable() {
    return !!this.delivery.endpoint;
  }
  async onModuleInit() {
    await this.initialize();
    const buffered = bindHistory(this);
    this.lost ||= buffered.lost;
    this.delivery.wake();
    this.checkpoint.start();
  }
  private async initialize() {
    // All replicas must derive the same references before serving traffic.
    // Retry a transient metadata read. Never persist fallback hashes.
    for (let attempt = 0; ; attempt++) {
      try {
        const meta = await this.db.journalRegistry.findUniqueOrThrow({
          where: { id: 1 },
        });
        useJournalNamespace(meta.namespace);
        this.since = meta.startedAt.getTime();
        return;
      } catch {
        if (attempt === 2) {
          this.logger.error({ event: "history_unavailable" });
          throw new Error(
            "Cannot initialize journal namespace. Verify database connectivity and migrations.",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
      }
    }
  }
  external(input: JournalEntry, refs: Reference[]) {
    if (
      !/^[a-z][a-z0-9_.-]{0,63}$/.test(input.event) ||
      input.event.includes("jnk_")
    )
      return;
    const key = {
      attempt: randomUUID(),
      requestId: supportRequestId(input.requestId) ?? randomUUID(),
      startedAt: new Date(),
    };
    const links = new JournalLinks();
    for (const r of refs) links.add(r.kind, r.id, r.role, r.boardId, r.key);
    const raw = input.context;
    const context: JournalContext = { ...journalFacts(raw) };
    for (const field of [
      "count",
      "attempt",
      "maxAttempts",
      "skipped",
      "limit",
      "current",
    ] as const) {
      const n = raw?.[field];
      if (n !== undefined && Number.isSafeInteger(n) && n >= 0)
        context[field] = n;
    }
    if (
      raw?.response &&
      ["failed", "complete", "disconnected"].includes(raw.response)
    )
      context.response = raw.response;
    if (
      raw?.method &&
      /^(GET|HEAD|POST|DELETE|PUT|PATCH|OPTIONS|OTHER)$/.test(raw.method)
    )
      context.method = raw.method;
    if (raw?.mode && ["read", "write", "preview"].includes(raw.mode))
      context.mode = raw.mode;
    if (
      (raw?.actor === "admin" ||
        raw?.actor === "human" ||
        raw?.actor === "agent") &&
      [...links.refs.values()].some(
        (ref) =>
          ref.role === "actor" &&
          ref.kind === (raw.actor === "admin" ? "admin" : "user"),
      )
    )
      context.actor = raw.actor;
    if (context.parentRequestId)
      links.add("request", context.parentRequestId, "parent");
    if (context.parentRunId) links.add("run", context.parentRunId, "parent");
    if (input.runId) links.add("run", input.runId, "target");
    if (!links.refs.size)
      links.add("service", context.dependency ?? "runtime", "scope");
    const entry: RequestLogEntry = {
      event: "request",
      method: context.method ?? "",
      path: "",
      actorType: context.actor ?? "anonymous",
      status: input.status ?? 0,
      durationMs: input.durationMs ?? 0,
      requestId: key.requestId,
      journalLevel: input.level === "debug" ? undefined : input.level,
      action: input.event,
      upstreamRequestId: supportRequestId(input.upstreamRequestId),
      release:
        input.release &&
        /^(?:[a-f0-9]{7,40}|\d{1,5}\.\d{1,5}\.\d{1,5})$/.test(input.release)
          ? input.release
          : undefined,
      commandId:
        input.commandId &&
        /^(?:cmd:[a-f0-9]{40}|[a-f0-9-]{36})$/i.test(input.commandId)
          ? input.commandId
          : undefined,
      code: input.code,
      runId:
        input.runId &&
        /^(?:[a-f0-9]{16,32}|[a-f0-9-]{36}|c[a-z0-9]{24})$/i.test(input.runId)
          ? input.runId
          : undefined,
      context,
    };
    this.finish(key, entry, links, undefined, input.level);
  }

  quotaAudit(record: QuotaAuditAttempt): void {
    const facts = readQuotaAuditFacts(record.facts);
    if (facts.length === 0 && !record.refusal) return;
    const { refusal } = record;
    const status = refusal?.status ?? null;
    const code = refusal?.code ?? null;
    const auditJson = facts.length > 0 ? JSON.stringify(facts) : null;
    const outcome = refusal
      ? "failed"
      : record.event === "http.pending"
        ? "pending"
        : "accepted";
    const level = status === 503 ? "error" : refusal ? "warn" : "info";
    const existing = Prisma.sql`current."quotaAudits"`;
    const incoming = Prisma.sql`excluded."quotaAudits"`;
    const audits = refusal
      ? mergeQuotaAuditJson(incoming, existing)
      : mergeQuotaAuditJson(existing, incoming);
    void this.schedule(
      record,
      async () => {
        await this.db.$executeRaw`
        INSERT INTO "JournalAttempt" AS current
          ("attempt","requestId","startedAt","event","status","code","outcome","level","quotaAudits")
        VALUES (${record.attempt}::uuid,${record.requestId},${record.startedAt},${record.event},${status},${code},${outcome},${level},${auditJson}::jsonb)
        ON CONFLICT ("attempt") DO UPDATE SET
          "quotaAudits"=${audits},
          "status"=COALESCE(excluded."status",current."status"),
          "code"=COALESCE(excluded."code",current."code"),
          "level"=CASE WHEN excluded."status" IS NULL THEN current."level" ELSE excluded."level" END,
          "outcome"=CASE
            WHEN excluded."status" IS NULL OR current."outcome" IN ('changed','replayed')
              THEN current."outcome"
            ELSE excluded."outcome"
          END`;
      },
      refusal ? "quota_refusal" : `quota_commit_${facts.length}`,
    );
  }
  private schedule(key: Key, work: Work, phase = "finish") {
    const id = phase + key.attempt;
    const defer = () => {
      if (this.closed || this.backlog.size >= 256) {
        this.lost = true;
        this.logger.error({
          event: "history_buffer_full",
          requestId: key.requestId,
        });
        return;
      }
      if (!this.backlog.size)
        this.logger.error({
          event: "history_unavailable",
          requestId: key.requestId,
        });
      this.backlog.set(id, { key, work, phase });
      if (!this.retry) {
        this.retry = setTimeout(() => {
          this.retry = undefined;
          const queued = [...this.backlog.values()];
          this.backlog.clear();
          for (const job of queued) this.schedule(job.key, job.work, job.phase);
        }, 2000);
        this.retry.unref();
      }
    };
    if (this.pending.size >= 512) {
      defer();
      return Promise.resolve();
    }
    const pending = Promise.resolve()
      .then(work)
      .then(() => {}, defer)
      .finally(() => this.pending.delete(pending));
    this.pending.add(pending);
    return pending;
  }
  async flush() {
    while (this.pending.size) await Promise.all(this.pending);
  }
  async onModuleDestroy() {
    unbindHistory(this);
    this.closed = true;
    clearTimeout(this.retry);
    await this.flush();
    if (this.backlog.size)
      this.logger.error({
        event: "history_unavailable",
        count: this.backlog.size,
      });
    await Promise.all([this.delivery.stop(), this.checkpoint.stop()]);
  }
  begin(key: Key) {
    return this.schedule(
      key,
      () =>
        this.db.journalAttempt.createMany({
          data: [{ ...key, event: "http.pending" }],
          skipDuplicates: true,
        }),
      "start",
    );
  }
  finish(
    key: Key,
    entry: RequestLogEntry,
    links: JournalLinks,
    started?: Promise<void>,
    externalLevel?: JournalEntry["level"],
  ) {
    const code =
      entry.code &&
      /^[a-z][a-z0-9_.-]{0,63}$/.test(entry.code) &&
      !entry.code.includes("jnk_")
        ? entry.code
        : null;
    const event =
      entry.action ??
      entry.operation ??
      entry.journalEvent ??
      journalOperation(undefined, entry.method);
    const outcome = classify(entry);
    const level =
      externalLevel ??
      entry.journalLevel ??
      (entry.rateLimited || entry.backpressure
        ? "warn"
        : entry.status >= 500
          ? "error"
          : entry.status >= 400
            ? "warn"
            : "info");
    const status = entry.status || null;
    const queued = this.durable;
    const parent = entry.context?.parentRequestId ?? null;
    const pair =
      externalLevel === undefined && status && status >= 100 && status <= 599
        ? clientPair(key.requestId, entry.context?.attemptId)
        : null;
    const record = queued
      ? JSON.stringify({
          eventId: key.attempt,
          source: "api",
          event,
          level,
          code,
          requestId: key.requestId,
          runId: entry.runId,
          upstreamRequestId: entry.upstreamRequestId,
          release: entry.release,
          commandId: entry.commandId,
          owner: entry.journalOwner,
          status,
          durationMs: entry.durationMs,
          context: entry.context,
        })
      : null;
    const refs = JSON.stringify([...links.refs.values()]);
    const audits = readQuotaAuditFacts(entry.quotaAudits);
    const auditJson = audits.length === 0 ? null : JSON.stringify(audits);
    const quotaAudits = mergeQuotaAuditJson(
      Prisma.sql`excluded."quotaAudits"`,
      Prisma.sql`"JournalAttempt"."quotaAudits"`,
    );
    return this.schedule(key, async () => {
      await started;
      // The final event, its relations and the pending technical detail are
      // committed together. A retried finish cannot resurrect a sent detail.
      await this.db.$executeRaw`
          WITH finished AS (
          INSERT INTO "JournalAttempt" ("attempt","requestId","startedAt","method","route","actor","event","status","durationMs","level","code","outcome","delivery","parentRequestId","clientPair","steps","quotaAudits")
          VALUES (${key.attempt}::uuid,${key.requestId},${key.startedAt},${entry.context?.method ?? null},${entry.context?.route ?? null},${entry.actorType},${event},${status},${Math.min(Math.round(entry.durationMs), 2147483647)},${level},${code},${outcome},${queued ? "pending" : "disabled"},${parent},${pair},${entry.steps?.length ? JSON.stringify(entry.steps) : null}::jsonb,${auditJson}::jsonb)
          ON CONFLICT ("attempt") DO UPDATE SET
          "method"=excluded."method", "route"=excluded."route", "actor"=excluded."actor", "event"=excluded."event",
          "status"=excluded."status", "durationMs"=excluded."durationMs", "level"=excluded."level", "code"=excluded."code",
          "parentRequestId"=excluded."parentRequestId","clientPair"=excluded."clientPair",
          "quotaAudits"=${quotaAudits},
          -- A refused final transaction has no commit of its own. Preserve
          -- private replay evidence in the committed prefix, even on retry.
          "steps"=CASE
            WHEN "JournalAttempt"."steps" IS NULL THEN excluded."steps"
            WHEN jsonb_array_length("JournalAttempt"."steps") < jsonb_array_length(excluded."steps")
              THEN "JournalAttempt"."steps" || (
                SELECT jsonb_agg(step ORDER BY n)
                FROM jsonb_array_elements(excluded."steps") WITH ORDINALITY AS incoming(step,n)
                WHERE n > jsonb_array_length("JournalAttempt"."steps"))
            ELSE "JournalAttempt"."steps" END,
          "delivery"=CASE WHEN "JournalAttempt"."delivery"='sent' THEN 'sent' ELSE excluded."delivery" END,
          "outcome"=CASE WHEN "JournalAttempt"."outcome" IN ('changed','replayed') THEN "JournalAttempt"."outcome" ELSE excluded."outcome" END
          RETURNING "seq", "attempt","delivery"),
          queued AS (
            INSERT INTO "JournalDelivery" ("id","record")
            SELECT "attempt",${record}::jsonb FROM finished WHERE delivery='pending'
            ON CONFLICT DO NOTHING
          )
          INSERT INTO "JournalRelation" ("seq","kind","ref","boardId","role","key")
          SELECT finished."seq", rel.kind, rel.ref, COALESCE(rel."boardId",''), rel.role, rel.key
          FROM finished CROSS JOIN jsonb_to_recordset(${refs}::jsonb)
            AS rel(kind text, ref text, "boardId" text, role text, key text)
          ON CONFLICT DO NOTHING`;
      if (queued) this.delivery.wake();
    });
  }

  private async historyStatus(incomplete: boolean) {
    const registry = await this.db.journalRegistry.findUniqueOrThrow({
      where: { id: 1 },
    });
    return {
      observedSince: this.since,
      pendingDeliveries: registry.queued,
      rejectedDeliveries: Number(registry.rejected),
      incomplete:
        this.lost ||
        this.checkpoint.unavailable ||
        registry.gap ||
        registry.rejected > 0n ||
        this.backlog.size > 0 ||
        incomplete,
    };
  }

  async list(query: Record<string, unknown>): Promise<JournalHistoryPage> {
    const kind =
      JOURNAL_ENTITY_KINDS.find((t) => t === query.kind) ?? invalid();
    const forceId =
      (kind === "card" || kind === "epic") &&
      typeof query.value === "string" &&
      query.value.startsWith("id:");
    const value =
      kind === "request" || kind === "command"
        ? (supportRequestId(query.value) ?? invalid())
        : identifier(forceId ? String(query.value).slice(3) : query.value);
    let boardId =
      query.boardId === undefined
        ? undefined
        : searchRef("board", identifier(query.boardId));
    const since = parseTime(query.since),
      until = parseTime(query.until);
    if (since && until && since >= until) invalid();
    const source =
      query.source === undefined
        ? undefined
        : (JOURNAL_SOURCES.find((s) => s === query.source) ?? invalid());
    const level =
      query.level === undefined
        ? undefined
        : (["debug", "info", "warn", "error"].find((l) => l === query.level) ??
          invalid());
    const mode = query.mode;
    if (
      mode !== undefined &&
      mode !== "changes" &&
      mode !== "reads" &&
      mode !== "failures"
    )
      invalid();
    const cursor = query.cursor;
    if (
      cursor !== undefined &&
      (typeof cursor !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(cursor) ||
        BigInt(cursor) > 9223372036854775807n)
    )
      invalid();
    const key = value.toUpperCase();
    const byKey =
      (kind === "card" && /^[A-Z0-9]{1,12}-[0-9]{1,16}$/.test(key)) ||
      (kind === "epic" && /^EP-[1-9][0-9]{0,17}$/.test(key));
    let ref = forceId ? entityRef(kind, value) : searchRef(kind, value);
    if (byKey && !forceId) {
      // Resolve server-issued keys only in the authenticated admin query.
      const aliases = await this.db.journalRelation.groupBy({
        where: { kind, key, boardId },
        by: ["boardId", "ref"],
        orderBy: [{ boardId: "asc" }, { ref: "asc" }],
        take: 101,
      });
      if (kind === "card") {
        const card = await this.db.card.findUnique({
          where: { issueKey: key },
          select: { id: true, column: { select: { boardId: true } } },
        });
        if (card)
          aliases.push({
            ref: entityRef("card", card.id),
            boardId: searchRef("board", card.column.boardId),
          });
      } else {
        const epics = await this.db.epic.findMany({
          where: {
            issueNumber: BigInt(key.slice(3)),
            ...(boardId && !boardId.startsWith("ref_") ? { boardId } : {}),
          },
          select: { id: true, boardId: true },
          take: 101,
        });
        for (const epic of epics)
          aliases.push({
            ref: entityRef("epic", epic.id),
            boardId: searchRef("board", epic.boardId),
          });
      }
      const unique = aliases.filter((a) => !boardId || a.boardId === boardId);
      const boards = [...new Set(unique.map((a) => a.boardId))];
      if (boards.length !== 1 || new Set(unique.map((a) => a.ref)).size !== 1)
        return {
          records: [],
          nextCursor: null,
          boards,
          ...(await this.historyStatus(
            boards.length > 100 || (boards.length === 1 && unique.length > 1),
          )),
        };
      ref = unique[0].ref;
      boardId = boards[0];
    }
    const anchor =
      typeof cursor === "string"
        ? await this.db.journalAttempt.findUnique({
            where: { seq: BigInt(cursor) },
            select: { startedAt: true, seq: true },
          })
        : null;
    if (cursor !== undefined && !anchor) invalid();
    // A client incident can reach the ledger before the API detail reaches
    // SQLite. Match at read time too, but never by an unverified claim alone.
    const gateways =
      kind === "request"
        ? await this.db.journalAttempt.findMany({
            where: {
              requestId: value,
              source: "proxy",
              event: { in: ["proxy.gateway", "proxy.asset"] },
              parentRequestId: { not: null },
            },
            orderBy: { seq: "desc" },
            select: { parentRequestId: true },
            take: RELATED_LIMIT + 1,
          })
        : [];
    const responseIds = [
      value,
      ...gateways.flatMap((g) =>
        g.parentRequestId ? [g.parentRequestId] : [],
      ),
    ];
    const pairs =
      kind === "request"
        ? await this.db.journalAttempt.findMany({
            where: {
              requestId: { in: responseIds },
              source: "api",
              status: { gte: 100, lte: 599 },
              clientPair: { not: null },
            },
            orderBy: { seq: "desc" },
            select: { clientPair: true },
            take: RELATED_LIMIT + 1,
          })
        : [];
    const prefix = responseDigest(value);
    const matchedPairs = pairs.flatMap((row) =>
      row.clientPair ? [prefix + row.clientPair.slice(32)] : [],
    );
    // Older HTTP rows stored the verified principal without a board, plus
    // a separate scope link. Only bridge *actor* links on those attempts.
    const subject: Prisma.JournalAttemptWhereInput = {
      links: { some: { kind, ref, boardId } },
    };
    const scope: Prisma.JournalAttemptWhereInput = {
      links: {
        some: { kind: "board", ref: boardId, role: "scope", boardId },
        none: { kind: "board", role: "scope", ref: { not: boardId } },
      },
    };
    const match: Prisma.JournalAttemptWhereInput =
      kind === "request"
        ? boardId
          ? { links: { some: { boardId } } }
          : {}
        : boardId && ["user", "token", "session", "admin"].includes(kind)
          ? {
              OR: [
                subject,
                {
                  AND: [
                    scope,
                    {
                      links: {
                        some: { kind, ref, role: "actor", boardId: "" },
                      },
                    },
                  ],
                },
              ],
            }
          : subject;
    const where: Prisma.JournalAttemptWhereInput = {
      AND: [
        match,
        ...(anchor
          ? [
              {
                OR: [
                  { startedAt: { lt: anchor.startedAt } },
                  { startedAt: anchor.startedAt, seq: { lt: anchor.seq } },
                ],
              },
            ]
          : []),
        ...(kind === "request"
          ? [
              {
                OR: [
                  { requestId: value },
                  { parentRequestId: value },
                  ...(gateways.length
                    ? [{ source: "api", requestId: { in: responseIds } }]
                    : []),
                  ...(matchedPairs.length
                    ? [{ source: "browser", clientPair: { in: matchedPairs } }]
                    : []),
                ],
              },
            ]
          : []),
      ],
      startedAt: { gte: since, lt: until },
      source,
      level,
      ...(mode === "changes"
        ? { outcome: "changed" }
        : mode === "reads"
          ? { outcome: "read" }
          : mode === "failures"
            ? {
                OR: [
                  { outcome: { in: ["failed", "unknown"] } },
                  { level: "error" },
                ],
              }
            : {}),
    };
    const rows = await this.db.journalAttempt.findMany({
      where,
      orderBy: [{ startedAt: "desc" }, { seq: "desc" }],
      take: PAGE + 1,
    });
    const page = rows.slice(0, PAGE);
    // Cap the result in PostgreSQL for each request. Preserve the subject of
    // this search and identity links even for responses with thousands of cards.
    const refs = page.length
      ? await this.db.$queryRaw<JournalRelation[]>`
      SELECT related.* FROM unnest(ARRAY[${Prisma.join(page.map((r) => r.seq))}]::bigint[]) AS ids(seq)
      CROSS JOIN LATERAL (
         SELECT r.* FROM "JournalRelation" r WHERE r.seq=ids.seq
         ORDER BY
           (r.kind=${kind} AND r.ref=${ref} AND (${boardId ?? ""}='' OR r."boardId"=${boardId ?? ""} OR (r.role='actor' AND r."boardId"=''))) DESC,
           (r.role='actor') DESC,
           r.kind,r.ref,r."boardId",r.role
         LIMIT ${RELATED_LIMIT + 1}
      ) related`
      : [];
    const byAttempt = new Map<bigint, JournalRelation[]>();
    for (const link of refs) {
      if (!byAttempt.has(link.seq)) byAttempt.set(link.seq, []);
      byAttempt.get(link.seq)!.push(link);
    }
    const records = page.map((r) =>
      dto({
        ...r,
        parentRequestId:
          r.parentRequestId ??
          (r.source === "browser" &&
          r.clientPair &&
          matchedPairs.includes(r.clientPair)
            ? value
            : null),
        links: (byAttempt.get(r.seq) ?? []).map((link) =>
          boardId &&
          link.role === "actor" &&
          !link.boardId &&
          link.kind === kind &&
          link.ref === ref
            ? { ...link, boardId }
            : link,
        ),
      }),
    );
    return {
      records,
      nextCursor: rows.length > PAGE ? records.at(-1)!.id : null,
      boards: [],
      ...(await this.historyStatus(
        gateways.length > RELATED_LIMIT ||
          pairs.length > RELATED_LIMIT ||
          page.some(
            (r) =>
              (byAttempt.get(r.seq)?.length ?? 0) > RELATED_LIMIT ||
              r.outcome === "pending" ||
              r.event === "http.pending" ||
              (r.event === "commands.create" &&
                r.status === null &&
                !r.actor) ||
              r.delivery === "failed",
          ),
      )),
    };
  }
}

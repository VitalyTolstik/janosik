import { proxyContext } from "./proxy.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_SEGMENT_BYTES = 100 * 1024 * 1024;
export const DEFAULT_SEGMENT_COUNT = 10;
const MAX_CONFIGURED_SEGMENT_MIB = 1000;
const RETENTION_RECEIPTS = 128;
const INITIAL_REVISION = "00000000-0000-0000-0000-000000000000";
const MIB = 1024 * 1024;

export function isRetentionSize(value) {
  return (
    Number.isInteger(value) &&
    value >= 100 &&
    value <= MAX_CONFIGURED_SEGMENT_MIB &&
    value % 100 === 0
  );
}
const PAGE_BYTES = 4096;
const FILE_PATTERN = /^journal-(\d{10})\.sqlite$/;
const LIMIT = 50;
const MAX_RESPONSE_ATTEMPTS = 256;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CODE = /^[a-z][a-z0-9_.-]{0,63}$/;
const LOSS_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CONTEXT_ID = new RegExp(LOSS_ID.source, "i");
const OWNER = /^[a-f0-9]{64}$/;
const LOSS_EVENT = "journal.dropped";
const MAX_BROWSER_DELAY_MS = 24 * 60 * 60 * 1000;
const MAX_BROWSER_CLOCK_SKEW_MS = 5 * 60 * 1000;
const SOURCES = new Set(["api", "mcp", "browser", "proxy"]);
const LEVELS = new Set(["debug", "info", "warn", "error"]);

function isIdentifier(value) {
  return (
    typeof value === "string" &&
    ID.test(value) &&
    !/(?:jnk_|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)/i.test(value)
  );
}

function commandReference(value) {
  if (!isIdentifier(value)) return undefined;
  if (
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ||
    /^cmd:[a-f0-9]{40}$/.test(value)
  )
    return value;
  return "cmd:" + createHash("sha256").update(value).digest("hex").slice(0, 40);
}

function codeField(value) {
  return (
    typeof value === "string" && CODE.test(value) && !value.includes("jnk_")
  );
}

const httpRoutes = new Set(
  JSON.parse(
    readFileSync(
      new URL("../shared/src/journal-http.json", import.meta.url),
      "utf8",
    ),
  ),
);
const OBJECT_ID =
  /^(?:c[a-z0-9]{24}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

const factRules = JSON.parse(
  readFileSync(
    new URL("../shared/src/journal-facts.json", import.meta.url),
    "utf8",
  ),
);
function extendedFacts(raw, source) {
  const out = {};
  for (const [key, allowed] of Object.entries(factRules.enums)) {
    if (source === "browser" && !["requestType", "result"].includes(key))
      continue;
    if (allowed.includes(raw[key])) out[key] = raw[key];
  }
  for (const key of factRules.ids) {
    if (source === "browser" && !["operationId", "attemptId"].includes(key))
      continue;
    if (typeof raw[key] === "string" && CONTEXT_ID.test(raw[key]))
      out[key] = raw[key];
  }
  if (source === "browser") {
    if (isIdentifier(raw.responseRequestId))
      out.responseRequestId = raw.responseRequestId;
    return out;
  }
  if (Array.isArray(raw.changedFields)) {
    const fields = factRules.fields.filter((key) =>
      raw.changedFields.includes(key),
    );
    if (fields.length) out.changedFields = fields;
  }
  for (const key of factRules.ids2)
    if (isIdentifier(raw[key])) out[key] = raw[key];
  for (const key of factRules.counts)
    if (Number.isSafeInteger(raw[key]) && raw[key] >= 0) out[key] = raw[key];
  for (const key of factRules.flags)
    if (typeof raw[key] === "boolean") out[key] = raw[key];
  if (
    typeof raw.parentRunId === "string" &&
    (LOSS_ID.test(raw.parentRunId) ||
      /^(?:[a-f0-9]{32}|c[a-z0-9]{24})$/i.test(raw.parentRunId))
  )
    out.parentRunId = raw.parentRunId;
  if (
    Number.isInteger(raw.smtpStatus) &&
    raw.smtpStatus >= 100 &&
    raw.smtpStatus < 600
  )
    out.smtpStatus = raw.smtpStatus;
  if (
    typeof raw.clientRelease === "string" &&
    /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,24})?$/.test(
      raw.clientRelease,
    )
  )
    out.clientRelease = raw.clientRelease;
  return out;
}

const isCopy = (tool) =>
  tool === "janosik_duplicate_card" || tool === "duplicate_card";
function safeContext(input) {
  const raw = input.context;
  if (!raw || typeof raw !== "object") return;
  if (input.source === "browser") {
    const facts = extendedFacts(raw, "browser");
    if (
      ["board", "admin", "share", "account", "auth", "app"].includes(
        raw.section,
      )
    )
      facts.section = raw.section;
    return Object.keys(facts).length ? facts : undefined;
  }
  if (input.source === "proxy") return proxyContext(raw);
  if (input.source === "mcp") {
    if (
      !["http", "stdio"].includes(raw.transport) ||
      ![
        "message",
        "gateway",
        "sdk",
        "api",
        "readiness",
        "authentication",
      ].includes(raw.stage)
    )
      return;
    const context = {
      ...extendedFacts(raw, "mcp"),
      transport: raw.transport,
      stage: raw.stage,
    };
    if (
      codeField(raw.tool) &&
      (/^janosik_[a-z_]+$/.test(raw.tool) || isCopy(raw.tool))
    )
      context.tool = raw.tool;
    if (["read", "write", "preview"].includes(raw.mode))
      context.mode = raw.mode;
    if (Number.isSafeInteger(raw.attempt) && raw.attempt > 0)
      context.attempt = raw.attempt;
    if (Number.isSafeInteger(raw.maxAttempts) && raw.maxAttempts > 0)
      context.maxAttempts = raw.maxAttempts;
    if (["complete", "failed", "disconnected"].includes(raw.response))
      context.response = raw.response;
    if (Number.isSafeInteger(raw.current) && raw.current >= 0)
      context.current = raw.current;
    if (raw.stage === "api" && input.status >= 200 && input.status < 300) {
      if (
        isCopy(context.tool) &&
        input.event === "upstream_response" &&
        input.level === "info" &&
        raw.response === "complete" &&
        raw.commandConfirmed === true
      )
        context.commandConfirmed = true;
      for (const key of ["boardId", "cardId"]) {
        if (typeof raw[key] === "string" && OBJECT_ID.test(raw[key]))
          context[key] = raw[key];
      }
    }
    return context;
  }
  if (input.source !== "api") return;
  const context = extendedFacts(raw, "api");
  if (
    ["board", "admin", "share", "account", "auth", "app"].includes(raw.section)
  )
    context.section = raw.section;
  if (
    input.event === "journal.ingest" &&
    ["mcp", "api"].includes(raw.publisher)
  )
    context.publisher = raw.publisher;
  if (
    [
      "GET",
      "POST",
      "HEAD",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
      "OTHER",
    ].includes(raw.method)
  ) {
    context.method = raw.method;
    if (
      typeof raw.route === "string" &&
      (httpRoutes.has(raw.method + " " + raw.route) ||
        (raw.method === "HEAD" && httpRoutes.has("GET " + raw.route)))
    )
      context.route = raw.route;
  }
  if (
    input.event === "frontend.static" &&
    raw.stage === "static" &&
    ["GET", "HEAD"].includes(raw.method) &&
    ["app", "asset", "site", "docs"].includes(raw.route)
  ) {
    context.stage = "static";
    context.route = raw.route;
    context.cache = "off";
  }
  if (["read", "write", "preview"].includes(raw.mode)) context.mode = raw.mode;
  if (["complete", "disconnected", "failed"].includes(raw.response))
    context.response = raw.response;
  if (
    input.event === "boards.import_preview" &&
    typeof raw.withinLimit === "boolean"
  )
    context.withinLimit = raw.withinLimit;
  if (
    input.event === "runs.revert_preview" &&
    typeof raw.canRevert === "boolean"
  )
    context.canRevert = raw.canRevert;
  if (["human", "admin", "agent", "anonymous"].includes(raw.actor))
    context.actor = raw.actor;
  if (typeof raw.boardId === "string" && OBJECT_ID.test(raw.boardId))
    context.boardId = raw.boardId;
  if (typeof raw.cardId === "string" && OBJECT_ID.test(raw.cardId))
    context.cardId = raw.cardId;
  for (const field of [
    "boardVersion",
    "count",
    "skipped",
    "expectedVersion",
    "batchSize",
    "currentVersion",
    "retryAfter",
    "limit",
    "current",
  ]) {
    if (Number.isSafeInteger(raw[field]) && raw[field] >= 0)
      context[field] = raw[field];
  }
  if (
    input.event === "cards.get" &&
    ["byKey", "byId", "cardsList"].includes(raw.operation)
  )
    context.operation = raw.operation;
  if (
    /^(?:queue\.|outbound\.|audit\.write$|runtime\.(?:dependency|deploy)$)/.test(
      input.event,
    )
  ) {
    for (const field of ["attempt", "maxAttempts"]) {
      if (Number.isSafeInteger(raw[field]) && raw[field] > 0)
        context[field] = raw[field];
    }
  }
  const lookup = raw.cardLookup;
  if (
    lookup &&
    input.event === "cards.get" &&
    input.code === "not_found" &&
    input.status === 404
  ) {
    const { reason, key, id } = lookup;
    if (
      reason === "invalid_key" ||
      (key === undefined &&
        (reason === "key_not_found" || reason === "key_as_id"))
    )
      context.cardLookup = { reason };
    if (reason === "id_not_found") {
      context.cardLookup = { reason };
      if (typeof id === "string" && OBJECT_ID.test(id))
        context.cardLookup.id = id;
    }
    if (
      (reason === "key_as_id" || reason === "key_not_found") &&
      typeof key === "string" &&
      /^[A-Z0-9]{1,12}-[0-9]{1,16}$/.test(key)
    ) {
      const number = Number(key.split("-")[1]);
      if (Number.isSafeInteger(number) && number > 0)
        context.cardLookup = { reason, key };
    }
  }
  return Object.keys(context).length ? context : undefined;
}

export function sanitizeRecord(input, receivedAt) {
  if (
    !input ||
    !SOURCES.has(input.source) ||
    !LEVELS.has(input.level) ||
    !codeField(input.event)
  )
    return null;

  const record = {
    time: receivedAt,
    source: input.source,
    level: input.level,
    event: input.event,
  };
  if (
    input.source === "api" &&
    typeof input.eventId === "string" &&
    LOSS_ID.test(input.eventId)
  )
    record.eventId = input.eventId;
  if (
    (input.source === "mcp" || input.source === "api") &&
    typeof input.transportId === "string" &&
    LOSS_ID.test(input.transportId)
  )
    record.transportId = input.transportId;
  if (input.schema === 1) record.schema = 1;
  if (typeof input.deliveryId === "string" && LOSS_ID.test(input.deliveryId))
    record.deliveryId = input.deliveryId;
  const context = safeContext(input);
  if (context) record.context = context;
  if (typeof input.owner === "string" && OWNER.test(input.owner))
    record.owner = input.owner;
  if (codeField(input.code)) record.code = input.code;
  if (
    typeof input.release === "string" &&
    /^(?:[a-f0-9]{7,40}|\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,24})?)$/.test(
      input.release,
    )
  ) {
    record.release = input.release;
  }
  for (const key of ["requestId", "upstreamRequestId"]) {
    // Browser hints need a matching response and attempt. An older SDK
    // summary copied the last response ID across session changes.
    if (
      key === "upstreamRequestId" &&
      (input.source === "browser" ||
        (input.source === "mcp" && input.event.startsWith("tool.")))
    )
      continue;
    if (isIdentifier(input[key])) record[key] = input[key];
  }
  if (
    typeof input.runId === "string" &&
    (OBJECT_ID.test(input.runId) ||
      /^[a-f0-9]{16}$/i.test(input.runId) ||
      (input.source === "api" &&
        input.event.startsWith("queue.") &&
        /^[a-f0-9]{32}$/.test(input.runId)))
  )
    record.runId = input.runId;
  const commandId = commandReference(input.commandId);
  if (
    commandId &&
    (input.source !== "mcp" ||
      !isCopy(input.context?.tool) ||
      context?.commandConfirmed)
  )
    record.commandId = commandId;
  if (
    Number.isInteger(input.status) &&
    input.status >= 100 &&
    input.status <= 599
  ) {
    record.status = input.status;
  }
  if (Number.isSafeInteger(input.durationMs) && input.durationMs >= 0) {
    record.durationMs = input.durationMs;
  }
  if (
    input.source === "browser" &&
    Number.isSafeInteger(input.occurredAt) &&
    input.occurredAt >= receivedAt - MAX_BROWSER_DELAY_MS &&
    input.occurredAt <= receivedAt + MAX_BROWSER_CLOCK_SKEW_MS
  ) {
    record.occurredAt = input.occurredAt;
  }
  if (input.event === LOSS_EVENT) {
    if (
      input.level !== "warn" ||
      !Number.isSafeInteger(input.dropped) ||
      input.dropped < 1
    )
      return null;
    // Keep loss markers independent of request lookup.
    return {
      time: receivedAt,
      source: input.source,
      level: input.level,
      event: LOSS_EVENT,
      dropped: input.dropped,
      ...(typeof input.lossId === "string" && LOSS_ID.test(input.lossId)
        ? { lossKey: "!journal:" + input.lossId }
        : {}),
    };
  }
  return record;
}

export function parseQuery(params) {
  const requestId = params.get("requestId") || undefined;
  const match = params.get("match") ?? undefined;
  const owner = params.get("owner") ?? undefined;
  const level = params.get("level") || undefined;
  const source = params.get("source") || undefined;
  const sinceValue = params.get("since");
  const untilValue = params.get("until");
  const parseTime = (value) =>
    value === null ? undefined : /^\d+$/.test(value) ? Number(value) : NaN;
  const since = parseTime(sinceValue);
  const until = parseTime(untilValue);
  const cursorValue = params.get("cursor") || undefined;
  const cursor =
    cursorValue === undefined
      ? undefined
      : /^(\d{1,10}):(\d{1,10})$/.exec(cursorValue);
  if (
    (match !== undefined &&
      (!["runId", "commandId"].includes(match) ||
        !requestId ||
        owner !== undefined)) ||
    (requestId !== undefined && !isIdentifier(requestId)) ||
    (owner !== undefined && (!OWNER.test(owner) || !requestId)) ||
    (level !== undefined && !LEVELS.has(level)) ||
    (source !== undefined && !SOURCES.has(source)) ||
    (since !== undefined && !Number.isSafeInteger(since)) ||
    (until !== undefined && !Number.isSafeInteger(until)) ||
    (since !== undefined && until !== undefined && since >= until) ||
    cursor === null
  )
    return null;
  return { requestId, match, owner, level, source, since, until, cursor };
}

function receiptBounds({ source, since, until }) {
  if (source !== undefined && source !== "browser") return { since, until };
  return {
    since: since === undefined ? undefined : since - MAX_BROWSER_CLOCK_SKEW_MS,
    until:
      until === undefined
        ? undefined
        : Math.min(until + MAX_BROWSER_DELAY_MS, Number.MAX_SAFE_INTEGER),
  };
}

// Keep a 128-bit content witness inside the existing VARCHAR(60) checkpoint.
// Every segment remembers the prefix it followed, so normal eviction does not
// break a newer checkpoint. Rebuild the sparse in-memory index once on open.
const HASH_BLOCK = 2048;
export function isHistoryCheckpoint(value) {
  return (
    typeof value === "string" &&
    value.length <= 60 &&
    /^(?:0:0:0|[1-9]\d{0,9}:[1-9]\d{0,9}:\d{1,15}(?::[\w-]{22})?)$/.test(value)
  );
}
function rowHash(hash, id, record) {
  hash.update(String(id)).update("\0").update(record).update("\0");
}
function fingerprint(hash) {
  return hash.copy().digest("base64url").slice(0, 22);
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS metadata (created_at INTEGER NOT NULL, predecessor TEXT);
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY,
    time INTEGER NOT NULL,
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    request_id TEXT,
    upstream_id TEXT,
    record TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS entries_request ON entries(request_id) WHERE request_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS entries_upstream ON entries(upstream_id) WHERE upstream_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS entries_time ON entries(time);
  CREATE INDEX IF NOT EXISTS entries_level ON entries(level);
  CREATE INDEX IF NOT EXISTS entries_source ON entries(source);
  CREATE INDEX IF NOT EXISTS entries_level_source ON entries(level, source);
`;

class Segment {
  constructor(directory, number, maxBytes, now, previous) {
    this.number = number;
    this.name = `journal-${String(number).padStart(10, "0")}.sqlite`;
    this.path = join(directory, this.name);
    this.db = new DatabaseSync(this.path);
    try {
      chmodSync(this.path, 0o600);
      this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
        PRAGMA temp_store=MEMORY; PRAGMA cache_size=-512;
        PRAGMA max_page_count=${Math.floor(maxBytes / PAGE_BYTES)};`);
      this.db.exec(SCHEMA);
      // A retained segment may already be full. Never evict history just to
      // add indexes. The original request ID search remains available.
      this.hasRelatedIndex = true;
      try {
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS entries_run_id ON entries(json_extract(record, '$.runId'))
            WHERE json_extract(record, '$.runId') IS NOT NULL;
          CREATE INDEX IF NOT EXISTS entries_command_id ON entries(json_extract(record, '$.commandId'))
            WHERE json_extract(record, '$.commandId') IS NOT NULL;
          CREATE INDEX IF NOT EXISTS entries_parent ON entries(json_extract(record, '$.context.parentRequestId'))
            WHERE json_extract(record, '$.context.parentRequestId') IS NOT NULL;`);
      } catch (error) {
        if (error.errcode !== 13) throw error;
        this.hasRelatedIndex = false;
      }
      // Old, full segments remain searchable via entries_source. Failing to
      // add this index must not hide their existing command and run indexes.
      try {
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS entries_browser_response ON entries(
            json_extract(record, '$.context.responseRequestId'),
            json_extract(record, '$.context.attemptId')
          ) WHERE source = 'browser' AND json_extract(record, '$.context.responseRequestId') IS NOT NULL;`);
      } catch (error) {
        if (error.errcode !== 13) throw error;
      }
      const stored = this.db.prepare("SELECT * FROM metadata").get();
      this.createdAt = stored?.created_at ?? now;
      const predecessor = previous?.proof() ?? stored?.predecessor ?? null;
      this.discontinuity =
        !!previous &&
        (previous.number + 1 !== number ||
          (stored?.predecessor != null && stored.predecessor !== predecessor));
      if (!stored) {
        this.db
          .prepare(
            "INSERT INTO metadata (created_at, predecessor) VALUES (?,?)",
          )
          .run(now, predecessor);
      }
      this.lastRow = 0;
      const seed = [number, this.createdAt, predecessor].join(":");
      this.blocks = new Map([[0, seed]]);
      this.hash = createHash("sha256").update(seed);
      for (const { id, record } of this.db
        .prepare("SELECT id,record FROM entries ORDER BY id")
        .iterate()) {
        this.indexRow(id, record);
      }
      this.firstAt =
        this.db.prepare("SELECT time FROM entries ORDER BY id LIMIT 1").get()
          ?.time ?? null;
      this.lastAt =
        this.db
          .prepare("SELECT time FROM entries ORDER BY id DESC LIMIT 1")
          .get()?.time ?? null;
      const browserBounds = this.db
        .prepare(
          `
        SELECT MIN(COALESCE(json_extract(record, '$.occurredAt'), time)) AS first,
               MAX(COALESCE(json_extract(record, '$.occurredAt'), time)) AS last
        FROM entries WHERE source = 'browser'
      `,
        )
        .get();
      const firstOther = this.db
        .prepare(
          "SELECT time FROM entries WHERE source <> 'browser' ORDER BY id LIMIT 1",
        )
        .get()?.time;
      const lastOther = this.db
        .prepare(
          "SELECT time FROM entries WHERE source <> 'browser' ORDER BY id DESC LIMIT 1",
        )
        .get()?.time;
      const firstEventAt = Math.min(
        firstOther ?? Infinity,
        browserBounds.first ?? Infinity,
      );
      const lastEventAt = Math.max(
        lastOther ?? -Infinity,
        browserBounds.last ?? -Infinity,
      );
      this.firstEventAt = Number.isFinite(firstEventAt) ? firstEventAt : null;
      this.lastEventAt = Number.isFinite(lastEventAt) ? lastEventAt : null;
      this.insert = this.db.prepare(
        "INSERT INTO entries(time, level, source, request_id, upstream_id, record) VALUES (?, ?, ?, ?, ?, ?)",
      );
      this.losses = { api: 0, mcp: 0 };
      this.hasProxyEntry = this.db.prepare(
        "SELECT 1 FROM entries WHERE request_id = ? AND source = 'proxy'",
      );
      this.hasAttempt = this.db.prepare(
        "SELECT 1 FROM entries WHERE request_id = ? AND source='api' AND json_extract(record,'$.eventId')=? LIMIT 1",
      );
      // Outbound HTTP calls also carry a status and attempt UUID. Only
      // incoming HTTP responses can have been observed by the browser.
      this.responseAttempts = this.db.prepare(`
        SELECT DISTINCT json_extract(record, '$.context.attemptId') AS attempt
          FROM entries INDEXED BY entries_request
          WHERE request_id = ? AND source = 'api'
            AND json_extract(record, '$.status') BETWEEN 100 AND 599
            AND json_extract(record, '$.context.attemptId') IS NOT NULL
            AND COALESCE(json_extract(record, '$.context.stage'), 'http') IN ('http', 'static')
            AND json_extract(record, '$.event') NOT GLOB 'outbound.*'
            AND json_extract(record, '$.event') NOT GLOB 'queue.*'
            AND json_extract(record, '$.event') NOT GLOB 'runtime.*'
            AND json_extract(record, '$.event') NOT GLOB 'audit.*'
          LIMIT ?`);
      this.gatewayResponse = this.db.prepare(`
        SELECT upstream_id FROM entries INDEXED BY entries_request
          WHERE request_id = ? AND source = 'proxy' AND upstream_id IS NOT NULL
            AND json_extract(record, '$.event') IN ('proxy.gateway','proxy.asset')
          LIMIT 1`);
      this.hasBrowserIncident = this.db.prepare(
        "SELECT 1 FROM entries WHERE request_id = ? AND source = 'browser' AND json_extract(record,'$.event')=?",
      );
      this.hasTransport = this.db.prepare(
        "SELECT 1 FROM entries WHERE request_id = ? AND source = ? AND json_extract(record,'$.transportId')=? LIMIT 1",
      );
      this.hasLoss = this.db.prepare(
        "SELECT 1 FROM entries WHERE request_id = ? AND source = ?",
      );
      // Older segments already have the markers, but no report keys. Read
      // their counts once on open without writing to potentially full files.
      const reports = this.db
        .prepare(
          `
        SELECT source, TOTAL(json_extract(record, '$.dropped')) AS dropped
        FROM entries
        WHERE level = 'warn'
          AND (request_id IS NULL OR request_id GLOB '!journal:*')
          AND upstream_id IS NULL
          AND json_extract(record, '$.event') = ?
        GROUP BY source
      `,
        )
        .all(LOSS_EVENT);
      for (const { source, dropped } of reports) this.losses[source] = dropped;
      this.size = statSync(this.path).size;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  indexRow(id, record) {
    rowHash(this.hash, id, record);
    this.lastRow = id;
    if (id % HASH_BLOCK === 0) {
      const digest = fingerprint(this.hash);
      this.blocks.set(id, digest);
      this.hash = createHash("sha256").update(digest);
    }
  }

  proof(id = this.lastRow) {
    if (!id || id > this.lastRow) return null;
    if (id === this.lastRow) return fingerprint(this.hash);
    const start = id - (id % HASH_BLOCK);
    const seed = this.blocks.get(start);
    if (!seed) return null;
    const hash = createHash("sha256").update(seed);
    let last = start;
    for (const row of this.db
      .prepare("SELECT id,record FROM entries WHERE id>? AND id<=? ORDER BY id")
      .iterate(start, id)) {
      rowHash(hash, row.id, row.record);
      last = row.id;
    }
    return last === id ? fingerprint(hash) : null;
  }

  append(records) {
    const committed = [];
    this.db.exec("BEGIN");
    try {
      for (const { lossKey, ...record } of records) {
        const data = JSON.stringify(record);
        const { lastInsertRowid } = this.insert.run(
          record.time,
          record.level,
          record.source,
          lossKey ??
            record.requestId ??
            (record.transportId ? "!transport:" + record.transportId : null),
          record.upstreamRequestId ?? null,
          data,
        );
        committed.push([lastInsertRowid, data]);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    for (const [id, data] of committed) this.indexRow(id, data);
    for (const record of records) {
      const eventTime = record.occurredAt ?? record.time;
      this.firstEventAt = Math.min(this.firstEventAt ?? Infinity, eventTime);
      this.lastEventAt = Math.max(this.lastEventAt ?? -Infinity, eventTime);
      if (record.dropped) {
        this.losses[record.source] =
          (this.losses[record.source] ?? 0) + record.dropped;
      }
    }
    this.firstAt ??= records[0].time;
    this.lastAt = records.at(-1).time;
    this.size = statSync(this.path).size;
  }

  query(query, bounds, cursorId, limit, browserAttempts) {
    const where = [];
    const bindings = [];
    if (cursorId !== undefined) {
      where.push("id < ?");
      bindings.push(cursorId);
    }
    if (query.requestId !== undefined) {
      if (query.upstreamOnly && query.owner === undefined) {
        where.push(
          "request_id = ? AND source = 'api' AND json_extract(record, '$.status') IS NOT NULL",
        );
        bindings.push(query.requestId);
        if (query.attemptId) {
          where.push("json_extract(record,'$.context.attemptId') = ?");
          bindings.push(query.attemptId);
        }
      } else if (query.match && query.owner === undefined) {
        if (query.match === "commandId") {
          // A legacy copy attempt may have indexed the proposed command.
          // Filter before LIMIT so even its presence is not disclosed.
          where.push(`(source <> 'mcp' OR COALESCE(json_extract(record, '$.context.tool'),'') NOT IN ('janosik_duplicate_card','duplicate_card')
            OR json_type(record, '$.context.commandConfirmed')='true')`);
        }
        where.push(
          query.match === "runId"
            ? "json_extract(record, '$.runId') = ?"
            : "json_extract(record, '$.commandId') = ?",
        );
        bindings.push(
          query.match === "commandId"
            ? (commandReference(query.requestId) ?? null)
            : query.requestId,
        );
      } else {
        // A pre-upgrade upstream index can still contain the stale summary
        // ID. Do not let a lookup by that ID reveal even the summary itself.
        const conditions = [
          "request_id = ?",
          "(upstream_id = ? AND source <> 'browser' AND (source <> 'mcp' OR json_extract(record, '$.event') NOT GLOB 'tool.*'))",
        ];
        bindings.push(query.requestId, query.requestId);
        if (query.owner === undefined) {
          conditions.push(
            "(source <> 'browser' AND json_extract(record, '$.context.parentRequestId') = ?)",
          );
          bindings.push(query.requestId);
          if (browserAttempts?.size) {
            // Apply this before LIMIT so incidents take ordinary cursor slots
            // even if their response landed on another page or segment.
            const slots = Array.from(browserAttempts, () => "?").join(",");
            conditions.push(`(source = 'browser'
              AND json_extract(record, '$.context.responseRequestId') = ?
              AND json_extract(record, '$.context.attemptId') IN (${slots}))`);
            bindings.push(query.requestId, ...browserAttempts);
          }
        }
        where.push("(" + conditions.join(" OR ") + ")");
      }
      if (query.owner !== undefined) {
        where.push("json_extract(record, '$.owner') = ?");
        bindings.push(query.owner);
      }
    } else {
      if (bounds.since !== undefined) {
        const first = this.db
          .prepare(
            "SELECT id FROM entries WHERE time >= ? ORDER BY time, id LIMIT 1",
          )
          .get(bounds.since);
        if (!first) return [];
        where.push("id >= ?");
        bindings.push(first.id);
      }
      if (bounds.until !== undefined && bounds.until <= this.lastAt) {
        const last = this.db
          .prepare(
            "SELECT id FROM entries WHERE time < ? ORDER BY time DESC, id DESC LIMIT 1",
          )
          .get(bounds.until);
        if (!last) return [];
        where.push("id <= ?");
        bindings.push(last.id);
      }
      if (query.source === undefined || query.source === "browser") {
        const eventTime =
          "CASE WHEN source = 'browser' THEN COALESCE(json_extract(record, '$.occurredAt'), time) ELSE time END";
        if (query.since !== undefined) {
          where.push(eventTime + " >= ?");
          bindings.push(query.since);
        }
        if (query.until !== undefined) {
          where.push(eventTime + " < ?");
          bindings.push(query.until);
        }
      }
      for (const [column, value] of [
        ["level", query.level],
        ["source", query.source],
      ]) {
        if (value === undefined) continue;
        where.push(`${column} = ?`);
        bindings.push(value);
      }
    }
    const sql = `SELECT id, record FROM entries ${query.upstreamOnly ? "INDEXED BY entries_request" : ""} ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY id DESC LIMIT ?`;
    return this.db
      .prepare(sql)
      .all(...bindings, limit)
      .map((row) => {
        const stored = JSON.parse(row.record);
        const {
          owner: _owner,
          eventId: _eventId,
          transportId: _transportId,
          lossKey: _lossKey,
          ...record
        } = sanitizeRecord(stored, stored.time) ?? {};
        if (record.context) delete record.context.commandConfirmed;
        return { id: `${this.number}:${row.id}`, ...record };
      });
  }

  remove() {
    unlinkSync(this.path);
    this.db.close();
  }
}

export class JournalStore {
  constructor(
    directory,
    {
      maxBytes = DEFAULT_SEGMENT_BYTES,
      maxFiles = DEFAULT_SEGMENT_COUNT,
      now = Date.now,
    } = {},
  ) {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < PAGE_BYTES * 8 ||
      !Number.isInteger(maxFiles) ||
      maxFiles < 2 ||
      maxFiles > 100
    ) {
      throw new Error("Invalid journal retention");
    }
    this.directory = directory;
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
    this.now = now;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.retentionPath = join(directory, "retention.json");
    this.retentionOperations = {};
    this.retentionBytes = 0;
    this.retentionRevision = INITIAL_REVISION;
    this.revisionRequired = false;
    try {
      chmodSync(this.retentionPath, 0o600);
      const data = readFileSync(this.retentionPath, "utf8");
      const {
        segmentMiB,
        operations,
        revision = INITIAL_REVISION,
        revisionRequired = false,
      } = JSON.parse(data);
      if (
        !isRetentionSize(segmentMiB) ||
        !LOSS_ID.test(revision) ||
        typeof revisionRequired !== "boolean"
      )
        throw new Error("Invalid journal retention");
      this.maxBytes = segmentMiB * MIB;
      this.retentionOperations = operations ?? {};
      this.retentionRevision = revision;
      this.revisionRequired = revisionRequired;
      this.retentionBytes = Buffer.byteLength(data);
      // Bound the old append-only format on upgrade, including conflicts.
      if (Object.keys(this.retentionOperations).length > RETENTION_RECEIPTS)
        this.writeRetention(segmentMiB, this.retentionOperations, randomUUID());
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const files = readdirSync(directory)
      .map((name) => FILE_PATTERN.exec(name))
      .filter(Boolean)
      .map((match) => Number(match[1]))
      .sort((a, b) => a - b);
    this.segments = [];
    for (const number of files) {
      this.segments.push(
        new Segment(directory, number, this.maxBytes, now(), this.active),
      );
    }
    // A crash before a new segment's first commit must not evict real history.
    if (this.active && this.active.firstAt === null)
      this.segments.pop().remove();
    this.prune();
  }

  get active() {
    return this.segments.at(-1);
  }

  close() {
    for (const segment of this.segments) segment.db.close();
  }

  applyRetention({
    segmentMiB,
    expectedSegmentMiB,
    operationId,
    expectedRevision,
  }) {
    if (
      !isRetentionSize(segmentMiB) ||
      !isRetentionSize(expectedSegmentMiB) ||
      (operationId !== undefined &&
        (typeof operationId !== "string" || !LOSS_ID.test(operationId))) ||
      (expectedRevision !== undefined &&
        (typeof expectedRevision !== "string" ||
          !LOSS_ID.test(expectedRevision)))
    )
      throw new Error("Invalid journal retention");
    const previous = operationId && this.retentionOperations[operationId];
    if (previous) {
      if (
        previous.segmentMiB !== segmentMiB ||
        previous.expectedSegmentMiB !== expectedSegmentMiB ||
        previous.expectedRevision !== expectedRevision
      )
        return false;
      if (previous.status === "conflict") return false;
      this.prune();
      return true;
    }
    // Once a receipt has been evicted an unversioned request is ambiguous.
    // Never re-apply it, even after the setting cycles back to its old size.
    if (
      expectedRevision === undefined
        ? this.revisionRequired
        : expectedRevision !== this.retentionRevision
    )
      return false;
    if (this.maxBytes !== expectedSegmentMiB * MIB) {
      if (operationId) {
        this.writeRetention(this.maxBytes / MIB, {
          ...this.retentionOperations,
          [operationId]: {
            segmentMiB,
            expectedSegmentMiB,
            expectedRevision,
            status: "conflict",
          },
        });
      }
      return false;
    }
    this.setRetention(
      segmentMiB,
      operationId,
      expectedSegmentMiB,
      expectedRevision,
    );
    return true;
  }

  setRetention(segmentMiB, operationId, expectedSegmentMiB, expectedRevision) {
    if (!isRetentionSize(segmentMiB))
      throw new Error("Invalid journal retention");
    const operations = operationId
      ? {
          ...this.retentionOperations,
          [operationId]: { segmentMiB, expectedSegmentMiB, expectedRevision },
        }
      : this.retentionOperations;
    this.writeRetention(segmentMiB, operations, randomUUID());
    this.maxBytes = segmentMiB * MIB;
    this.active?.db.exec(`PRAGMA max_page_count=${this.maxBytes / PAGE_BYTES}`);
    this.prune();
  }

  writeRetention(segmentMiB, operations, revision = this.retentionRevision) {
    const entries = Object.entries(operations);
    const revisionRequired =
      this.revisionRequired || entries.length > RETENTION_RECEIPTS;
    const retained = Object.fromEntries(entries.slice(-RETENTION_RECEIPTS));
    const data = JSON.stringify({
      segmentMiB,
      operations: retained,
      revision,
      revisionRequired,
    });
    const temporary = this.retentionPath + ".tmp";
    writeFileSync(temporary, data, {
      mode: 0o600,
      flush: true,
    });
    renameSync(temporary, this.retentionPath);
    this.retentionOperations = retained;
    this.retentionRevision = revision;
    this.revisionRequired = revisionRequired;
    this.retentionBytes = Buffer.byteLength(data);
  }

  prune() {
    let bytes = this.segments.reduce(
      (total, segment) => total + segment.size,
      0,
    );
    while (
      this.segments.length > this.maxFiles ||
      (this.segments.length > 1 && bytes > this.maxBytes * this.maxFiles)
    ) {
      const oldest = this.segments[0];
      oldest.remove();
      this.segments.shift();
      bytes -= oldest.size;
    }
  }

  /** A duplicate datagram, even across a restart, is one proxy response. */
  appendProxy(record) {
    if (
      this.segments.some((segment) =>
        segment.hasProxyEntry.get(record.requestId),
      )
    )
      return false;
    this.append([record]);
    return true;
  }

  append(input, deliveryId, rejectedIndices = []) {
    const receivedAt = Math.max(this.now(), this.active?.lastAt ?? 0);
    const accepted = [];
    for (const [index, item] of input.entries()) {
      const row = sanitizeRecord(
        { ...item, schema: 1, deliveryId },
        receivedAt,
      );
      if (row) accepted.push(row);
      else rejectedIndices.push(index);
    }
    const lossKeys = new Set();
    const browserIds = new Set();
    const eventIds = new Set();
    const records = accepted.filter(
      ({ lossKey, source, requestId, eventId, event, transportId }) => {
        if (transportId) {
          const trace = requestId ?? "!transport:" + transportId;
          const key = [source, transportId, trace].join(":");
          if (
            eventIds.has(key) ||
            this.segments.some((segment) =>
              segment.hasTransport.get(trace, source, transportId),
            )
          )
            return false;
          eventIds.add(key);
        }
        if (eventId && requestId) {
          const key = eventId + ":" + requestId;
          if (
            eventIds.has(key) ||
            this.segments.some((segment) =>
              segment.hasAttempt.get(requestId, eventId),
            )
          )
            return false;
          eventIds.add(key);
        }
        if (source === "browser" && requestId) {
          const key = event + ":" + requestId;
          if (
            browserIds.has(key) ||
            this.segments.some((segment) =>
              segment.hasBrowserIncident.get(requestId, event),
            )
          )
            return false;
          browserIds.add(key);
        }
        if (!lossKey) return true;
        if (
          lossKeys.has(source + lossKey) ||
          this.segments.some((segment) => segment.hasLoss.get(lossKey, source))
        )
          return false;
        lossKeys.add(source + lossKey);
        return true;
      },
    );
    if (!records.length) return accepted.length;
    const active = this.active;
    // A previous schema may have filled the file before its related-ID
    // indexes could be built. Never append unsearchable rows after a resize.
    if (active?.hasRelatedIndex && active.size < this.maxBytes) {
      try {
        active.append(records);
        this.prune();
        return accepted.length;
      } catch (error) {
        if (error.errcode !== 13) throw error; // SQLITE_FULL
      }
    }
    const fresh = new Segment(
      this.directory,
      (active?.number ?? 0) + 1,
      this.maxBytes,
      receivedAt,
      active,
    );
    try {
      fresh.append(records);
    } catch (error) {
      fresh.remove();
      throw error;
    }
    this.segments.push(fresh);
    this.prune();
    return accepted.length;
  }

  // An anonymous browser report alone cannot establish a relationship.
  // Require a retained HTTP response with the same client attempt UUID,
  // allowing one fresh proxy hop when the gateway replaced the response ID.
  browserAttempts(requestId) {
    const ids = new Set([requestId]);
    for (const segment of this.segments) {
      const upstream = segment.gatewayResponse.get(requestId)?.upstream_id;
      if (isIdentifier(upstream)) ids.add(upstream);
    }
    const attempts = new Set();
    for (const id of ids) {
      for (const segment of this.segments) {
        for (const { attempt } of segment.responseAttempts.all(
          id,
          MAX_RESPONSE_ATTEMPTS + 1,
        )) {
          if (typeof attempt !== "string" || !CONTEXT_ID.test(attempt))
            continue;
          if (attempts.size === MAX_RESPONSE_ATTEMPTS && !attempts.has(attempt))
            return { attempts, truncated: true };
          attempts.add(attempt);
        }
      }
    }
    return { attempts, truncated: false };
  }

  // Private catch-up for the API ledger. Advance past already durable API
  // events too, so one busy segment cannot starve the next non-API event.
  history(checkpoint, observedSince = 0) {
    if (!isHistoryCheckpoint(checkpoint)) throw Error("Invalid checkpoint");
    const [file, row, created] = checkpoint.split(":").map(Number);
    const witness = checkpoint.split(":")[3];
    const previous = this.segments.find((s) => s.number === file);
    // A legacy nonzero position cannot prove the contents of its file.
    // Re-scan once, preserving the original row identities in the ledger.
    const rewind =
      !!file &&
      (!previous ||
        previous.createdAt !== created ||
        !witness ||
        previous.proof(row) !== witness);
    const oldest = this.segments[0];
    const gap =
      rewind ||
      (!file &&
        !!oldest &&
        oldest.number > 1 &&
        (oldest.firstAt === null || oldest.firstAt >= observedSince)) ||
      this.segments.some(
        (segment) =>
          segment.number > file &&
          segment.discontinuity &&
          (segment.firstAt === null || segment.firstAt >= observedSince),
      );
    if (rewind) checkpoint = "0:0:0";
    const records = [];
    const verified = new Map();
    let remaining = 256;
    for (const segment of this.segments) {
      if (!rewind && segment.number < file) continue;
      const after = !rewind && segment.number === file ? row : 0;
      const rows = segment.db
        .prepare(
          "SELECT id,record FROM entries WHERE id>? ORDER BY id ASC LIMIT ?",
        )
        .all(after, remaining);
      for (const row of rows) {
        const id = [segment.number, row.id, segment.createdAt].join(":");
        remaining--;
        const raw = JSON.parse(row.record);
        const item = sanitizeRecord(raw, raw.time);
        if (!item || item.eventId) continue;
        const {
          event,
          source,
          requestId,
          level,
          time,
          code,
          status,
          durationMs,
          upstreamRequestId,
        } = item;
        // A browser incident can arrive before its API outbox row. The private
        // ledger can verify these paired hints again against its own records.
        let browser;
        let parent =
          source === "browser"
            ? undefined
            : (item.context?.parentRequestId ?? upstreamRequestId);
        if (source === "browser") {
          const { responseRequestId, attemptId } = item.context ?? {};
          if (responseRequestId && attemptId) {
            browser = { responseRequestId, attemptId };
            if (!verified.has(responseRequestId))
              verified.set(
                responseRequestId,
                this.browserAttempts(responseRequestId).attempts,
              );
            if (verified.get(responseRequestId).has(attemptId))
              parent = responseRequestId;
          }
        }
        records.push({
          id,
          event,
          source,
          transportId: item.transportId,
          requestId,
          level,
          time: item.occurredAt ?? time,
          code,
          status,
          durationMs,
          parent,
          ...browser,
          ...(source === "mcp" &&
          event === "upstream_response" &&
          item.context?.stage === "api" &&
          status >= 200 &&
          status < 300 &&
          item.context?.response !== "failed"
            ? {
                boardId: item.context.boardId,
                cardId: item.context.cardId,
                mode: item.context.mode,
                commandId: item.commandId,
                ...(isCopy(item.context.tool)
                  ? {
                      tool: item.context.tool,
                      commandConfirmed: item.context.commandConfirmed === true,
                    }
                  : {}),
                runId: item.runId,
              }
            : {}),
          method: item.context?.method,
          disconnected: item.context?.response === "disconnected",
        });
      }
      if (rows.length) {
        const last = rows.at(-1).id;
        checkpoint = [
          segment.number,
          last,
          segment.createdAt,
          segment.proof(last),
        ].join(":");
      }
      if (!remaining) break;
    }
    return { checkpoint, records, gap, more: !remaining };
  }

  list(query) {
    const records = [];
    const browser =
      query.requestId && !query.match && query.owner === undefined
        ? this.browserAttempts(query.requestId)
        : undefined;
    const bounds = receiptBounds(query);
    const file = query.cursor ? Number(query.cursor[1]) : Infinity;
    const row = query.cursor ? Number(query.cursor[2]) : undefined;
    for (const segment of this.segments.toReversed()) {
      if (segment.number > file) continue;
      if (query.match && !segment.hasRelatedIndex) continue;
      if (segment.lastAt === null) continue;
      if (query.requestId === undefined) {
        if (bounds.since > segment.lastAt) break;
        if (bounds.until <= segment.firstAt) continue;
      }
      records.push(
        ...segment.query(
          query,
          bounds,
          segment.number === file ? row : undefined,
          LIMIT + 1 - records.length,
          browser?.attempts,
        ),
      );
      if (records.length > LIMIT) break;
    }
    const more = records.length > LIMIT;
    if (more) records.pop();
    if (query.owner !== undefined) {
      const visible = records.map(
        ({
          id: _id,
          context: _context,
          schema: _schema,
          deliveryId: _deliveryId,
          ...record
        }) => record,
      );
      // MCP sends both the pretty JSON text (escaped in the envelope) and
      // structuredContent. Reserve the longest sealed cursor including "f."
      // and leave 1,000 characters for RPC and request metadata out of 25,000.
      const budget = 24_000;
      while (visible.length > 1) {
        const page = { records: visible, nextCursor: "a".repeat(68) };
        const content = [{ type: "text", text: JSON.stringify(page, null, 2) }];
        const size = JSON.stringify({
          content,
          structuredContent: page,
        }).length;
        if (size <= budget) break;
        visible.length = Math.max(
          1,
          Math.floor((visible.length * budget) / size),
        );
      }
      return {
        ...(more || visible.length < records.length
          ? { nextCursor: records[visible.length - 1].id }
          : {}),
        records: visible,
      };
    }
    // One hop only. Follow explicit MCP/proxy -> API IDs, never timestamps or another
    // session's command. Keep the primary cursor independent of enrichment.
    const linked = [];
    let incompleteLinks = browser?.truncated ?? false;
    if (query.requestId && !query.match) {
      const known = new Set(records.map((r) => r.id));
      const upstream = records
        .filter(
          (r) =>
            ((r.source === "mcp" && r.event !== "mcp_cancel") ||
              r.source === "proxy") &&
            r.requestId === query.requestId &&
            r.upstreamRequestId &&
            r.upstreamRequestId !== query.requestId,
        )
        .reverse()
        .sort((a, b) => Number(b.status >= 400) - Number(a.status >= 400));
      // Shared gateway IDs can occur more than once, even in different files.
      // Prefer a verified attempt match. Never choose between ambiguous rows.
      for (const reference of upstream) {
        const requestId = reference.upstreamRequestId;
        const attemptId =
          reference.source === "mcp" ? reference.context?.attemptId : undefined;
        const candidates = (attemptId) => {
          const rows = [];
          for (const segment of this.segments.toReversed()) {
            rows.push(
              ...segment.query(
                { requestId, upstreamOnly: true, attemptId },
                {},
                undefined,
                2 - rows.length,
              ),
            );
            if (rows.length === 2) break;
          }
          return rows;
        };
        let matching = candidates(attemptId);
        if (!matching.length && attemptId) {
          // A single pre-upgrade record may have no attempt information.
          matching = candidates();
          if (matching[0]?.context?.attemptId) matching = [];
        }
        if (matching.length !== 1) {
          incompleteLinks = true;
          continue;
        }
        const [row] = matching;
        if (!known.has(row.id)) {
          linked.push(row);
          known.add(row.id);
        }
      }
    }
    const files = this.segments.toReversed().map((segment) => ({
      name: segment.name,
      bytes: segment.size,
      createdAt: segment.createdAt,
      firstAt: segment.firstAt,
      lastAt: segment.lastAt,
      active: segment === this.active,
    }));
    const oldestAt = Math.min(
      ...this.segments.map((segment) => segment.firstEventAt ?? Infinity),
    );
    const latestAt = Math.max(
      ...this.segments.map((segment) => segment.lastEventAt ?? -Infinity),
    );
    return {
      records,
      ...(linked.length ? { linked } : {}),
      ...(incompleteLinks ? { incompleteLinks } : {}),
      ...(query.match &&
      this.segments.some((segment) => !segment.hasRelatedIndex)
        ? { unindexed: true }
        : {}),
      ...(query.cursor &&
      !this.segments.some((segment) => segment.number === file)
        ? { cursorExpired: true }
        : {}),
      nextCursor: more ? records.at(-1).id : null,
      transportDropped: this.segments.reduce(
        (totals, segment) => {
          for (const [source, count] of Object.entries(segment.losses)) {
            totals[source] = (totals[source] ?? 0) + count;
          }
          return totals;
        },
        { api: 0, mcp: 0 },
      ),
      storage: {
        files,
        retentionRevision: this.retentionRevision,
        metadataBytes: this.retentionBytes,
        usedBytes: files.reduce(
          (total, file) => total + file.bytes,
          this.retentionBytes,
        ),
        maxBytes: this.maxBytes * this.maxFiles,
        maxFiles: this.maxFiles,
        oldestAt: Number.isFinite(oldestAt) ? oldestAt : null,
        latestAt: Number.isFinite(latestAt) ? latestAt : null,
        rotatedAt: this.active?.number > 1 ? this.active.createdAt : null,
      },
    };
  }
}

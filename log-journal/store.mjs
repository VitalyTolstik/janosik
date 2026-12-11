import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_SEGMENT_BYTES = 100 * 1024 * 1024;
export const DEFAULT_SEGMENT_COUNT = 10;
const PAGE_BYTES = 4096;
const FILE_PATTERN = /^journal-(\d{10})\.sqlite$/;
const LIMIT = 50;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CODE = /^[a-z][a-z0-9_.-]{0,63}$/;
const LOSS_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const LOSS_EVENT = "journal.dropped";
const SOURCES = new Set(["api", "mcp"]);
const LEVELS = new Set(["debug", "info", "warn", "error"]);

function isIdentifier(value) {
  return typeof value === "string" && ID.test(value) && !/^jnk_/i.test(value);
}

function codeField(value) {
  return (
    typeof value === "string" && CODE.test(value) && !value.startsWith("jnk_")
  );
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
  if (codeField(input.code)) record.code = input.code;
  for (const key of ["requestId", "upstreamRequestId", "commandId", "runId"]) {
    if (isIdentifier(input[key])) record[key] = input[key];
  }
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
  const level = params.get("level") || undefined;
  const source = params.get("source") || undefined;
  const sinceValue = params.get("since") || undefined;
  const since = sinceValue === undefined ? undefined : Number(sinceValue);
  const cursorValue = params.get("cursor") || undefined;
  const cursor =
    cursorValue === undefined
      ? undefined
      : /^(\d{1,10}):(\d{1,10})$/.exec(cursorValue);
  if (
    (requestId !== undefined && !isIdentifier(requestId)) ||
    (level !== undefined && !LEVELS.has(level)) ||
    (source !== undefined && !SOURCES.has(source)) ||
    (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) ||
    cursor === null
  )
    return null;
  return { requestId, level, source, since, cursor };
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS metadata (created_at INTEGER NOT NULL);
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
  constructor(directory, number, maxBytes, now) {
    this.number = number;
    this.name = `journal-${String(number).padStart(10, "0")}.sqlite`;
    this.path = join(directory, this.name);
    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
        PRAGMA temp_store=MEMORY; PRAGMA cache_size=-512;
        PRAGMA max_page_count=${Math.floor(maxBytes / PAGE_BYTES)};`);
      this.db.exec(SCHEMA);
      const stored = this.db.prepare("SELECT created_at FROM metadata").get();
      this.createdAt = stored?.created_at ?? now;
      if (!stored) this.db.prepare("INSERT INTO metadata VALUES (?)").run(now);
      this.firstAt =
        this.db.prepare("SELECT time FROM entries ORDER BY id LIMIT 1").get()
          ?.time ?? null;
      this.lastAt =
        this.db
          .prepare("SELECT time FROM entries ORDER BY id DESC LIMIT 1")
          .get()?.time ?? null;
      this.insert = this.db.prepare(
        "INSERT INTO entries(time, level, source, request_id, upstream_id, record) VALUES (?, ?, ?, ?, ?, ?)",
      );
      this.losses = { api: 0, mcp: 0 };
      this.hasLoss = this.db.prepare(
        "SELECT 1 FROM entries WHERE request_id = ?",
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

  append(records) {
    this.db.exec("BEGIN");
    try {
      for (const { lossKey, ...record } of records) {
        this.insert.run(
          record.time,
          record.level,
          record.source,
          lossKey ?? record.requestId ?? null,
          record.upstreamRequestId ?? null,
          JSON.stringify(record),
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    for (const record of records)
      this.losses[record.source] += record.dropped ?? 0;
    this.firstAt ??= records[0].time;
    this.lastAt = records.at(-1).time;
    this.size = statSync(this.path).size;
  }

  query(query, cursorId, limit) {
    const where = [];
    const bindings = [];
    if (cursorId !== undefined) {
      where.push("id < ?");
      bindings.push(cursorId);
    }
    if (query.requestId !== undefined) {
      where.push("(request_id = ? OR upstream_id = ?)");
      bindings.push(query.requestId, query.requestId);
    } else {
      if (query.since !== undefined) {
        const first = this.db
          .prepare(
            "SELECT id FROM entries WHERE time >= ? ORDER BY time, id LIMIT 1",
          )
          .get(query.since);
        if (!first) return [];
        where.push("id >= ?");
        bindings.push(first.id);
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
    const sql = `SELECT id, record FROM entries ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY id DESC LIMIT ?`;
    return this.db
      .prepare(sql)
      .all(...bindings, limit)
      .map((row) => ({
        id: `${this.number}:${row.id}`,
        ...JSON.parse(row.record),
      }));
  }

  remove() {
    this.db.close();
    unlinkSync(this.path);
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
    const files = readdirSync(directory)
      .map((name) => FILE_PATTERN.exec(name))
      .filter(Boolean)
      .map((match) => Number(match[1]))
      .sort((a, b) => a - b);
    this.segments = files.map(
      (number) => new Segment(directory, number, maxBytes, now()),
    );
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

  prune() {
    while (this.segments.length > this.maxFiles) {
      this.segments.shift().remove();
    }
  }

  append(input) {
    const receivedAt = Math.max(this.now(), this.active?.lastAt ?? 0);
    const accepted = input
      .map((item) => sanitizeRecord(item, receivedAt))
      .filter(Boolean);
    const lossKeys = new Set();
    const records = accepted.filter(({ lossKey }) => {
      if (!lossKey) return true;
      if (
        lossKeys.has(lossKey) ||
        this.segments.some((segment) => segment.hasLoss.get(lossKey))
      )
        return false;
      lossKeys.add(lossKey);
      return true;
    });
    if (!records.length) return accepted.length;
    const active = this.active;
    if (active) {
      try {
        active.append(records);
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

  list(query) {
    const records = [];
    const file = query.cursor ? Number(query.cursor[1]) : Infinity;
    const row = query.cursor ? Number(query.cursor[2]) : undefined;
    for (const segment of this.segments.toReversed()) {
      if (segment.number > file) continue;
      if (segment.lastAt === null) continue;
      if (query.requestId === undefined && query.since > segment.lastAt) break;
      records.push(
        ...segment.query(
          query,
          segment.number === file ? row : undefined,
          LIMIT + 1 - records.length,
        ),
      );
      if (records.length > LIMIT) break;
    }
    const more = records.length > LIMIT;
    if (more) records.pop();
    const files = this.segments.toReversed().map((segment) => ({
      name: segment.name,
      bytes: segment.size,
      createdAt: segment.createdAt,
      firstAt: segment.firstAt,
      lastAt: segment.lastAt,
      active: segment === this.active,
    }));
    return {
      records,
      nextCursor: more ? records.at(-1).id : null,
      transportDropped: this.segments.reduce(
        (totals, segment) => ({
          api: totals.api + segment.losses.api,
          mcp: totals.mcp + segment.losses.mcp,
        }),
        { api: 0, mcp: 0 },
      ),
      storage: {
        files,
        usedBytes: files.reduce((total, file) => total + file.bytes, 0),
        maxBytes: this.maxBytes * this.maxFiles,
        maxFiles: this.maxFiles,
        oldestAt:
          this.segments.find((segment) => segment.firstAt !== null)?.firstAt ??
          null,
        latestAt:
          this.segments.findLast((segment) => segment.lastAt !== null)
            ?.lastAt ?? null,
        rotatedAt: this.active?.number > 1 ? this.active.createdAt : null,
      },
    };
  }
}

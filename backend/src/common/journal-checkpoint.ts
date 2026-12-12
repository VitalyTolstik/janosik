import { createHash } from "node:crypto";
import { Logger } from "@nestjs/common";
import {
  JOURNAL_SOURCES,
  supportRequestId,
  type JournalSource,
} from "@janosik/shared";
import { journalCredentials } from "./journal-credentials";
import { JournalLinks } from "./journal-entities";
import { journalObjectId } from "./card-lookup-miss";
import type { PrismaService } from "./prisma/prisma.service";

const cursor = /^\d{1,12}:\d{1,12}:\d{1,15}$/;
const checkpointFormat =
  /^(?:0:0:0|[1-9]\d{0,9}:[1-9]\d{0,9}:\d{1,15}:[\w-]{22})$/;
function code(s: unknown) {
  return typeof s === "string" &&
    /^[a-z][a-z0-9_.-]{0,63}$/.test(s) &&
    !s.includes("jnk_")
    ? s
    : undefined;
}
function number(v: unknown, max: number) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max
    ? v
    : undefined;
}
// Both sides may arrive in either order. The digest stays internal to the
// admin index and is never used for identity or access control.
export function clientPair(request: unknown, attempt: unknown) {
  const id = supportRequestId(request);
  if (
    !id ||
    typeof attempt !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(attempt)
  )
    return null;
  return (
    responseDigest(id) +
    createHash("sha256").update(attempt).digest("hex").slice(0, 32)
  );
}
// Two fixed-width digests let a verified proxy mapping translate just the
// response ID without storing either party's raw client attempt UUID.
export function responseDigest(id: string) {
  return createHash("sha256").update(id).digest("hex").slice(0, 32);
}
export function projectHistory(row: Record<string, unknown>) {
  const time = number(row.time, 8640000000000000);
  const source = JOURNAL_SOURCES.find((s) => s === row.source);
  const level = ["info", "debug", "warn", "error"].find((l) => l === row.level);
  const event = code(row.event);
  if (
    !source ||
    !level ||
    !event ||
    !time ||
    typeof row.id !== "string" ||
    !cursor.test(row.id)
  )
    throw Error("Invalid ledger record");
  const requestId = supportRequestId(row.requestId);
  const parent = supportRequestId(row.parent);
  // An incident UUID belongs to a single browser event. Both receipt time
  // and physical position may change after eviction and a lost response.
  const identity =
    source === "browser" && requestId
      ? ["collector/browser/v2", source, event, requestId]
      : (source === "api" || source === "mcp") &&
          typeof row.transportId === "string" &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.transportId)
        ? ["collector/transport/v2", source, row.transportId, requestId]
        : ["collector/v1", row.id, time, source, event, requestId];
  const attempt = createHash("sha256")
    .update(identity.join("/"))
    .digest("hex")
    .slice(0, 32);
  const method =
    typeof row.method === "string" &&
    /^(?:GET|HEAD|POST|OPTIONS|PUT|PATCH|DELETE|OTHER)$/.test(row.method)
      ? row.method
      : null;
  const status = number(row.status, 599);
  const verified =
    source === "mcp" &&
    event === "upstream_response" &&
    !!status &&
    status >= 200 &&
    status < 300 &&
    level === "info" &&
    !row.disconnected;
  const links = new JournalLinks();
  links.add("service", scopes[source], "scope");
  if (verified) {
    const object = (key: string) =>
      typeof row[key] === "string" ? journalObjectId(row[key]) : undefined;
    const board = object("boardId");
    links.add("board", board, "scope", board);
    links.add("card", object("cardId"), "target", board);
    const copying =
      row.tool === "janosik_duplicate_card" || row.tool === "duplicate_card";
    if (!copying || row.commandConfirmed === true)
      links.addCollectedCommand(row.commandId, board);
    links.add(
      "run",
      object("runId") ??
        (typeof row.runId === "string" && /^[a-f0-9]{16}$/i.test(row.runId)
          ? row.runId
          : undefined),
      "parent",
      board,
    );
  }
  const outcome =
    row.disconnected === true
      ? "unknown"
      : level === "error" ||
          (status && status >= 400) ||
          row.code === "journal_partial" ||
          row.code === "job_partial_failure" ||
          (level === "warn" && (source === "mcp" || source === "browser"))
        ? "failed"
        : level === "warn"
          ? "unknown"
          : verified && row.mode === "preview"
            ? "preview"
            : (verified && row.mode === "read") ||
                method === "GET" ||
                method === "HEAD"
              ? "read"
              : "accepted";
  return {
    attempt,
    links: [...links.refs.values()],
    request: requestId ?? "",
    pair:
      source === "browser"
        ? clientPair(row.responseRequestId, row.attemptId)
        : null,
    parent: parent !== requestId ? parent : undefined,
    time: new Date(time).toISOString(),
    event,
    source,
    method,
    status,
    level,
    outcome,
    code: code(row.code),
    duration: number(row.durationMs, 2147483647),
  };
}
const scopes: Record<JournalSource, string> = {
  api: "journal",
  browser: "browser",
  mcp: "mcp",
  proxy: "proxy",
};

/** Pull only the small index projection, never raw stored records. Checkpoint
 * and rows are committed together. Multiple API replicas can race safely.
 * This reader is itself observed once by the collector. No write-back. */
export class JournalCheckpoint {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private closed = false;
  private readonly read = journalCredentials("READ");
  private readonly logger = new Logger("JournalCheckpoint");
  unavailable = false;
  constructor(
    private db: PrismaService,
    private endpoint?: URL,
  ) {}
  start(delay = 1000) {
    if (!this.endpoint || this.closed) return;
    this.timer = setTimeout(() => {
      let next = 15000;
      this.running = this.advance()
        .then((more) => {
          if (more) next = 50;
          if (this.unavailable)
            this.logger.log({ event: "history_sync_recovered" });
          this.unavailable = false;
        })
        .catch(() => {
          if (!this.unavailable)
            this.logger.warn({ event: "history_sync_unavailable" });
          this.unavailable = true;
        })
        .finally(() => {
          this.running = undefined;
          this.start(next);
        });
    }, delay);
    this.timer.unref();
  }
  async stop() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.running;
  }
  async advance() {
    if (!this.endpoint) return false;
    const { checkpoint, startedAt } =
      await this.db.journalRegistry.findUniqueOrThrow({
        where: { id: 1 },
      });
    const url = new URL("/history", this.endpoint);
    url.searchParams.set("after", checkpoint);
    url.searchParams.set("since", String(startedAt.getTime()));
    const response = await fetch(url, {
      headers: await this.read(),
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("Collector unavailable");
    }
    const page = (await response.json()) as {
      records: Array<Record<string, unknown>>;
      more: boolean;
      checkpoint: string;
      gap: boolean;
    };
    if (
      !Array.isArray(page.records) ||
      page.records.length > 256 ||
      typeof page.checkpoint !== "string" ||
      page.checkpoint.length > 60 ||
      !checkpointFormat.test(page.checkpoint) ||
      typeof page.gap !== "boolean" ||
      typeof page.more !== "boolean"
    )
      throw Error("Invalid ledger page");
    const rows = page.records.map(projectHistory);
    const payload = JSON.stringify(rows);
    await this.db.$executeRaw`
   WITH advanced AS (
      UPDATE "JournalRegistry" SET checkpoint=${page.checkpoint},gap=gap OR ${page.gap === true}
      WHERE id=1 AND checkpoint=${checkpoint} RETURNING id
   ), input AS (
      SELECT x.* FROM advanced CROSS JOIN jsonb_to_recordset(${payload}::jsonb) AS x(
       attempt uuid, request text, parent text, pair text, time timestamptz, event text, source text, method text,
       status int,level text,outcome text,code text,duration int,links jsonb)
   ), added AS (
      INSERT INTO "JournalAttempt"(attempt,"requestId","parentRequestId","clientPair","startedAt",event,source,method,status,level,outcome,code,"durationMs",delivery)
      SELECT attempt,request,parent,pair,time AT TIME ZONE 'UTC',event,source,method,status,level,outcome,code,duration,'sent'
      FROM input i
      -- Older installations keyed browser incidents by the file position.
      WHERE i.source <> 'browser' OR i.request = '' OR NOT EXISTS (
        SELECT 1 FROM "JournalAttempt" a
        WHERE a."requestId" = i.request AND a.source = 'browser' AND a.event = i.event
      )
      ON CONFLICT(attempt) DO NOTHING RETURNING seq,attempt
   )
   INSERT INTO "JournalRelation"(seq,kind,ref,role,"boardId")
     SELECT added.seq,edge.kind,edge.ref,edge.role,COALESCE(edge."boardId",'')
       FROM added JOIN input USING(attempt)
       CROSS JOIN jsonb_to_recordset(input.links) AS edge(kind text,ref text,role text,"boardId" text)
       ON CONFLICT DO NOTHING`;
    return page.more === true && checkpoint !== page.checkpoint;
  }
}

import { createHash } from "node:crypto";
import type { Response } from "express";
import {
  browserSection,
  journalFacts,
  type JournalContext,
} from "@janosik/shared";
import type { LoggedRequest, RequestLogEntry } from "./request-log";
import type { JournalCapture } from "./request-context";
import type { JournalLinks } from "./journal-entities";
import { commandSummary } from "./journal-commands";

function pageNumber(v: unknown) {
  if (typeof v !== "string" || !/^\d{1,6}$/.test(v)) return;
  return Number(v);
}
export function pageFacts(value: unknown): JournalContext {
  if (Array.isArray(value)) return { count: value.length, payload: "metadata" };
  if (value === null || typeof value !== "object") return {};
  const dto = value as Record<string, unknown>;
  const facts: JournalContext = { payload: "metadata" };
  for (const field of [
    "items",
    "records",
    "results",
    "commands",
    "comments",
    "cards",
    "attachments",
    "epics",
  ]) {
    if (Array.isArray(dto[field])) {
      facts.count = dto[field].length;
      break;
    }
  }
  if ("nextCursor" in dto) facts.hasMore = Boolean(dto.nextCursor);
  if (typeof dto.hasMore === "boolean") facts.hasMore = dto.hasMore;
  if (typeof dto.matchesTruncated === "boolean")
    facts.truncated = dto.matchesTruncated;
  if (Array.isArray(dto.cardIds)) facts.count = dto.cardIds.length;
  if (typeof dto.truncated === "boolean") facts.truncated = dto.truncated;
  if (typeof dto.resync === "boolean") facts.resync = dto.resync;
  if (typeof dto.version === "number") facts.revision = dto.version;
  return facts;
}

export function enrichRequest(
  req: LoggedRequest,
  res: Response,
  entry: RequestLogEntry,
  capture: JournalCapture | undefined,
  links: JournalLinks,
) {
  const facts: JournalContext = {};
  const route = entry.context?.route;
  if (
    route &&
    !route.startsWith("admin/observability/") &&
    !route.startsWith("agent-diagnostics/")
  ) {
    const q = req.query;
    if (route.endsWith("/comments"))
      facts.commentKind = q?.kind as JournalContext["commentKind"];
    facts.pageSize = pageNumber(q?.limit) ?? pageNumber(q?.take);
    if (q && Object.keys(q).length > 0) {
      facts.hasCursor = q.cursor !== undefined;
      facts.filtered = [
        "filter",
        "q",
        "search",
        "assigneeId",
        "labelId",
        "columnId",
        "since",
        "state",
        "type",
        "status",
      ].some((field) => q[field] !== undefined);
    }
    if (route.endsWith("/events")) facts.variant = "stream";
    const revision = Number(res.getHeader("X-Board-Seq"));
    if (Number.isSafeInteger(revision) && revision >= 0)
      facts.revision = revision;
    if (route === "boards/:id/ready") {
      facts.timeoutMs = pageNumber(q?.wait) ?? 0;
      facts.held = res.getHeader("X-Ready-Held") === "1";
      if (entry.status === 204) facts.result = "timeout";
    }
    if (route === "boards/:id/commands" && entry.method === "GET")
      facts.resync = res.getHeader("X-Delta-Resync") === "1";
    if (route.endsWith("/summary")) facts.variant = "summary";
    if (route.endsWith("/commands") && entry.method === "GET")
      facts.variant = "delta";
    if (route === "boards/:id" && entry.method === "GET")
      facts.variant = "full";
    if (
      route.startsWith("attachments/") ||
      route.includes("/attachments/") ||
      route.endsWith("/avatar") ||
      route.endsWith("/download")
    ) {
      facts.hasRange = typeof req.headers.range === "string";
      const length = Number(res.getHeader("content-length"));
      if (Number.isSafeInteger(length)) facts.byteCount = length;
      const type = String(res.getHeader("content-type") ?? "").split("/")[0];
      if (type === "image" || type === "video" || type === "audio")
        facts.fileClass = type;
      if (route.endsWith("/thumbnail")) facts.variant = "thumbnail";
      if (route.endsWith("/poster")) facts.variant = "poster";
      if (route.endsWith("/content")) facts.variant = "content";
    }
  }
  const client = journalFacts({
    operationId: req.get("x-operation-id"),
    attemptId: req.get("x-attempt-id"),
    requestType: req.get("x-client-request") as JournalContext["requestType"],
    clientRelease: req.get("x-client-release"),
  });
  // A client UUID is a hint, never a global correlation key. Bind links to
  // verified identity and the credential used by this connection.
  if (client.operationId && entry.actorId) {
    const scope =
      req.auth?.journalOwner ??
      req.agentSession?.id ??
      req.get("authorization");
    if (scope) {
      const fingerprint = createHash("sha256").update(scope).digest("hex");
      links.add(
        "operation",
        [entry.actorType, entry.actorId, fingerprint, client.operationId].join(
          "/",
        ),
        "scope",
        entry.boardId,
      );
    }
  }
  if (!links.refs.size)
    links.add(
      "service",
      entry.context?.stage === "static" ? "static" : "api",
      "scope",
    );
  const section = browserSection(req.get("x-client-section"));
  const batch = capture && commandSummary(capture.steps, entry.status >= 400);
  if (batch) entry.steps = batch.steps;
  const recorded = { ...capture?.facts, ...batch?.facts };
  const projected = journalFacts({ ...facts, ...recorded });
  if (facts.revision !== undefined) projected.revision = facts.revision;
  const empty =
    entry.method === "HEAD" || [204, 205, 304].includes(entry.status);
  const payload = empty
    ? "empty"
    : facts.variant === "stream" || facts.hasRange !== undefined
      ? "stream"
      : (projected.payload ?? "omitted");
  entry.context = {
    ...entry.context,
    ...projected,
    ...client,
    ...(section ? { section } : {}),
    payload,
  };
  for (const key of ["withinLimit", "canRevert"] as const) {
    const b = capture?.facts[key];
    if (typeof b === "boolean") entry.context[key] = b;
  }
  for (const name of [
    "count",
    "current",
    "limit",
    "batchSize",
    "boardVersion",
    "expectedVersion",
    "currentVersion",
    "skipped",
    "retryAfter",
  ] as const) {
    const n = recorded[name];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
      entry.context[name] = n;
  }
}

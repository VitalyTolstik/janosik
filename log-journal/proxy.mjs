import { createHash } from "node:crypto";
const PROXY_ID =
  /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const ROUTES = new Set([
  "api",
  "app",
  "asset",
  "docs",
  "health",
  "site",
  "other",
]);
const METHODS = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);
const CACHE = new Set([
  "hit",
  "miss",
  "bypass",
  "expired",
  "stale",
  "updating",
  "revalidated",
]);

function validId(value) {
  return typeof value === "string" && PROXY_ID.test(value);
}

export function proxyContext(raw) {
  const context = {
    stage: "gateway",
    route: ROUTES.has(raw.route) ? raw.route : "other",
    method: METHODS.has(raw.method) ? raw.method : "OTHER",
    cache: CACHE.has(raw.cache) ? raw.cache : "off",
    response: raw.response === "disconnected" ? "disconnected" : "complete",
  };
  if (raw.proxy === "nginx" || raw.proxy === "caddy") context.proxy = raw.proxy;
  if (
    raw.stage === "outbound" &&
    validId(raw.parentRequestId) &&
    validId(raw.attemptId) &&
    Number.isInteger(raw.attempt) &&
    raw.attempt > 0 &&
    raw.attempt <= 64
  ) {
    context.stage = "outbound";
    context.protocol = "http";
    context.dependency = "api";
    context.attemptId = raw.attemptId;
    context.attempt = raw.attempt;
    context.parentRequestId = raw.parentRequestId;
    if ([10000, 60000, 90000, 3600000].includes(raw.timeoutMs))
      context.timeoutMs = raw.timeoutMs;
    if (raw.response === "failed") context.response = "failed";
    if (["timeout", "no_response", "cancelled"].includes(raw.result))
      context.result = raw.result;
  }
  return context;
}

export function proxyRecord({
  requestId,
  status,
  asset,
  route,
  method,
  cache,
  proxy,
  duration,
  upstreamId,
}) {
  // Caddy records a cancelled request before the first response byte as 0.
  if (proxy === "caddy" && status === 0) status = 499;
  if (
    !validId(requestId) ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  )
    return;
  const context = proxyContext({
    proxy,
    route: asset === true ? "asset" : route,
    method,
    cache: typeof cache === "string" ? cache.toLowerCase() : undefined,
    response: status === 499 ? "disconnected" : "complete",
  });
  const record = {
    source: "proxy",
    event: context.route === "asset" ? "proxy.asset" : "proxy.gateway",
    requestId,
    status,
    level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
    context,
  };
  if (status === 499) record.code = "client_disconnected";
  else if (status === 413) record.code = "payload_too_large";
  else if (status === 504) record.code = "gateway_timeout";
  else if (status === 404 && context.route === "asset")
    record.code = "asset_missing";
  else if (status >= 500) record.code = "gateway_failed";
  if (Number.isFinite(duration) && duration >= 0 && duration < 1e9)
    record.durationMs = Math.round(duration * 1000);
  // A cached response header belongs to the original fetch. Only a fresh
  // upstream response can identify this request's separate inner hop.
  if (
    ["off", "miss", "bypass", "expired"].includes(context.cache) &&
    validId(upstreamId) &&
    upstreamId !== requestId
  )
    record.upstreamRequestId = upstreamId;
  return record;
}

/** Caddy sends JSON directly. nginx wraps the same fields in a syslog frame. */
function decode(packet) {
  if (packet.length > 1024) return;
  let event;
  try {
    const json = packet
      .toString("utf8")
      .replace(
        /^<[0-9]{1,3}>[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d janosik: /,
        "",
      );
    event = JSON.parse(json);
  } catch {
    return;
  }
  return event;
}

function gateway(event) {
  return proxyRecord({
    requestId: event?.request_id,
    upstreamId: event?.upstream_id,
    proxy: event?.proxy ?? "caddy",
    route: event?.route,
    method: event?.method,
    cache: event?.cache,
    status: event?.status,
    duration: event?.duration,
    asset: event?.asset === "1",
  });
}

export function proxyPacket(packet) {
  return gateway(decode(packet));
}

// A re-delivered packet must produce the exact same attempt identities.
function attemptId(requestId, index) {
  const hex = createHash("sha256")
    .update("janosik/proxy/" + requestId + "/" + index)
    .digest("hex");
  return (
    hex.slice(0, 8) +
    "-" +
    hex.slice(8, 12) +
    "-8" +
    hex.slice(13, 16) +
    "-a" +
    hex.slice(17, 20) +
    "-" +
    hex.slice(20, 32)
  );
}

function seconds(value) {
  return typeof value === "string" && /^\d{1,7}(?:\.\d{1,3})?$/.test(value)
    ? Number(value) * 1000
    : undefined;
}

/** nginx has per-attempt timings. Caddy returns the retry count and the last
 * upstream duration. Never distribute a total over retries or treat the
 * gateway's synthetic timeout/connection status as a confirmed HTTP reply. */
export function proxyEvents(packet) {
  const event = decode(packet);
  const parent = gateway(event);
  if (!parent) return [];
  const records = [parent];
  if (["hit", "updating"].includes(parent.context.cache)) return records;
  const attempts = [];
  if (
    parent.context.proxy === "nginx" &&
    typeof event.attempt_time === "string" &&
    event.attempt_time
  ) {
    const times = event.attempt_time.split(/\s*[,:]\s*/);
    const headers = String(event.header_time ?? "").split(/\s*[,:]\s*/);
    const statuses = String(event.attempt_status ?? "").split(/\s*[,:]\s*/);
    if (
      times.length > 64 ||
      times.length !== statuses.length ||
      times.length !== headers.length
    )
      return records;
    for (const [index, value] of times.entries()) {
      if (seconds(value) === undefined) return records;
      attempts.push({
        durationMs: seconds(value),
        headers: seconds(headers[index]),
        status: Number(statuses[index]),
      });
    }
  } else if (
    parent.context.proxy === "caddy" &&
    Number.isInteger(event.retries) &&
    event.retries >= 0 &&
    event.retries < 64
  ) {
    for (let i = 0; i < event.retries; i++) attempts.push({});
    attempts.push({
      durationMs: event.attempt_ms,
      headers: event.header_ms,
      status: event.attempt_status,
    });
  }
  for (const [index, item] of attempts.entries()) {
    const last = index === attempts.length - 1;
    const confirmed =
      Number.isFinite(item.headers) &&
      item.headers >= 0 &&
      Number.isInteger(item.status) &&
      item.status >= 100 &&
      item.status <= 599;
    const cancelled = last && parent.status === 499;
    const timeout =
      !confirmed && (item.status === 504 || (last && parent.status === 504));
    const id = attemptId(parent.requestId, index + 1);
    const context = proxyContext({
      ...parent.context,
      stage: "outbound",
      attemptId: id,
      attempt: index + 1,
      parentRequestId: parent.requestId,
      timeoutMs: Number(event.timeout_ms ?? 90000),
      response: cancelled ? "disconnected" : confirmed ? "complete" : "failed",
      result: cancelled
        ? "cancelled"
        : confirmed
          ? undefined
          : timeout
            ? "timeout"
            : "no_response",
    });
    const record = {
      source: "proxy",
      event: "proxy.upstream",
      requestId: id,
      level: cancelled
        ? "warn"
        : !confirmed || item.status >= 500
          ? "error"
          : item.status >= 400
            ? "warn"
            : "info",
      code: cancelled
        ? "client_disconnected"
        : timeout
          ? "outbound_timeout"
          : confirmed
            ? "outbound_response"
            : "outbound_no_response",
      context,
    };
    if (confirmed) record.status = item.status;
    if (last && confirmed && parent.upstreamRequestId)
      record.upstreamRequestId = parent.upstreamRequestId;
    if (
      Number.isFinite(item.durationMs) &&
      item.durationMs >= 0 &&
      item.durationMs < 1e10
    )
      record.durationMs = Math.round(item.durationMs);
    records.push(record);
  }
  return records;
}

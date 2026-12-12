/** Run inside a proxy's isolated network namespace. Neither port is published. */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { createServer, get } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { proxyPacket, proxyEvents } from "/probe/proxy.mjs";

const variant = process.argv[2];
const packets = [];
const listener = createSocket("udp4");
listener.on("message", (data) => packets.push(data));
await new Promise((resolve) => listener.bind(5514, "127.0.0.1", resolve));

const inner = "cebc911a-7aa0-468c-8130-c4fca5725ac8";
const forwarded = [];
const api = createServer(async (req, res) => {
  const id = req.headers["x-request-id"];
  const path = req.url.split("?")[0];
  forwarded.push(id);
  if (path === "/api/v1/cancel") return;
  if (path === "/api/v1/large") {
    try {
      for await (const chunk of req) void chunk;
    } catch {
      return;
    }
  }
  res.setHeader(
    "x-request-id",
    path === "/api/v1/independent"
      ? inner
      : path === "/api/v1/unsafe"
        ? "private"
        : id,
  );
  res.setHeader("Cache-Control", "public, max-age=600");
  const statuses = {
    "/missing": 404,
    "/app/assets/missing.js": 404,
    "/api/v1/redirect": 302,
    "/api/v1/unchanged": 304,
    "/api/v1/failure": 500,
    "/api/v1/range": 206,
  };
  res.statusCode = req.method === "OPTIONS" ? 204 : (statuses[path] ?? 200);
  res.end("response");
});
await new Promise((resolve) => api.listen(3000, "127.0.0.1", resolve));

const origin = "http://127.0.0.1:8080";
const observed = new Set();
const spoof = "a".repeat(32);
async function check(path, route, status, method = "GET", body) {
  const before = forwarded.length;
  const response = await fetch(origin + path + "?query=private", {
    method,
    body,
    redirect: "manual",
    headers: { "X-Request-Id": spoof, "X-Test": "private" },
  });
  const id = response.headers.get("x-request-id");
  await response.arrayBuffer();
  assert.equal(response.status, status, path);
  assert.ok(
    id && id !== spoof && !observed.has(id),
    path + " response ID: " + id,
  );
  observed.add(id);
  for (let n = 0; packets.length < observed.size && n < 100; n++)
    await sleep(10);
  const records = packets
    .map(proxyPacket)
    .filter((row) => row?.requestId === id);
  assert.equal(records.length, 1, path + " " + packets.map(String).join("\n"));
  const [record] = records;
  assert.equal(record.context.method, method);
  assert.equal(
    record.context.route,
    route,
    path + " " + JSON.stringify(record),
  );
  assert.equal(record.status, status, path);
  assert.equal(record.context.proxy, variant === "caddy" ? "caddy" : "nginx");
  const [, ...attempts] = proxyEvents(packets.at(-1));
  assert.equal(
    attempts.length,
    forwarded.length - before,
    path + " " + packets.at(-1).toString(),
  );
  if (forwarded.length !== before) {
    assert.equal(forwarded.at(-1), id, path);
    const child = attempts.at(-1);
    assert.equal(child.status, status, path);
    assert.equal(child.context.parentRequestId, id);
    assert.equal(child.context.attempt, attempts.length);
    assert.notEqual(child.requestId, id);
    assert.ok(child.durationMs >= 0);
    assert.equal(
      child.context.timeoutMs,
      variant === "static"
        ? 3600000
        : route === "health"
          ? 10000
          : variant === "nginx" && path.startsWith("/app/assets/")
            ? 60000
            : 90000,
    );
  }
  if (record.context.cache === "hit") {
    assert.equal(forwarded.length, before);
    assert.equal(record.upstreamRequestId, undefined);
  }
  return record;
}

try {
  await check("/", "site", 200);
  await check("/app/", "app", 200, "HEAD");
  await check("/docs/", "docs", 200);
  await check("/app/assets/main.js", "asset", 200);
  const repeat = await check("/app/assets/main.js", "asset", 200);
  if (variant === "nginx") assert.equal(repeat.context.cache, "hit");
  await check("/app/assets/icon.png", "asset", 200);
  const missing = await check("/app/assets/missing.js", "asset", 404);
  assert.equal(missing.code, "asset_missing");
  if (variant !== "static") await check("/healthz", "health", 200);
  await check("/api/v1/boards", "api", 200);
  const independent = await check("/api/v1/independent", "api", 200);
  assert.equal(independent.upstreamRequestId, inner, packets.at(-1).toString());
  const unsafe = await check("/api/v1/unsafe", "api", 200);
  assert.equal(unsafe.upstreamRequestId, undefined);
  await check("/api/v1/boards", "api", 204, "OPTIONS");
  await check("/api/v1/range", "api", 206);
  await check("/api/v1/redirect", "api", 302);
  await check("/api/v1/unchanged", "api", 304);
  await check("/missing", "site", 404);
  await check("/api/v1/failure", "api", 500);
  await check(
    "/api/v1/large",
    "api",
    413,
    "POST",
    Buffer.alloc(32 * 1024 * 1024),
  );
  const before = forwarded.length;
  const client = get(origin + "/api/v1/cancel");
  client.on("error", () => {});
  for (let n = 0; forwarded.length === before && n < 100; n++) await sleep(10);
  client.destroy();
  await sleep(150);
  const last = proxyPacket(packets.at(-1));
  assert.equal(last.requestId, forwarded.at(-1), packets.at(-1).toString());
  assert.equal(last.code, "client_disconnected");
  const cancelled = proxyEvents(packets.at(-1)).at(-1);
  assert.equal(cancelled.event, "proxy.upstream");
  assert.equal(cancelled.status, undefined);
  assert.equal(cancelled.context.result, "cancelled");
  assert.equal(packets.length, observed.size + 1);
  assert.doesNotMatch(
    packets.map(String).join("\n"),
    /private|127\.0\.0\.1|\/app\/|\/api\/|X-Test|query=/i,
  );
} finally {
  listener.close();
  api.closeAllConnections();
  api.close();
}

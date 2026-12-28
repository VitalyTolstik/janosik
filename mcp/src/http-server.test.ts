import {
  createServer as createHttpServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import v8 from "node:v8";
import vm from "node:vm";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_TOOLSETS } from "./config.js";
import type { GatewayConfig } from "./http-config.js";
import { createBufferLogger } from "./http-log.js";
import {
  createHttpGateway,
  type HttpGateway,
  type HttpGatewayOptions,
} from "./http-server.js";

const ALPHA = "jnk_alpha_secret";
const BETA = "jnk_beta_secret";
const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "vitest", version: "0.0.0" },
  },
};

interface UpstreamCall {
  method: string;
  path: string;
  authorization: string | undefined;
}

interface Upstream {
  url: string;
  calls: UpstreamCall[];
  ready: boolean;
  boardStatuses: number[];
  readyCalls: number;
  readyDelayMs: number;
  onReadyWorkClose?: () => void;
  authCalls: number;
  throttledOnce: Set<string>;
  close(): Promise<void>;
}

interface RunningGateway {
  gateway: HttpGateway;
  url: string;
  logs: string[];
}

const cleanup: Array<() => Promise<void>> = [];

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function startUpstream(): Promise<Upstream> {
  const state: Upstream = {
    url: "",
    calls: [],
    ready: true,
    boardStatuses: [],
    readyCalls: 0,
    readyDelayMs: 0,
    authCalls: 0,
    throttledOnce: new Set<string>(),
    close: async () => closeServer(server),
  };
  const server = createHttpServer((req: IncomingMessage, res) => {
    const path = new URL(req.url ?? "/", "http://upstream.invalid").pathname;
    const authorization = req.headers.authorization;
    state.calls.push({ method: req.method ?? "GET", path, authorization });
    res.setHeader("x-request-id", "api-" + state.calls.length);
    if (path === "/api/v1/health/ready") {
      state.readyCalls += 1;
      const respond = () =>
        json(res, state.ready ? 200 : 503, {
          status: state.ready ? "ready" : "not_ready",
        });
      if (state.readyDelayMs > 0) {
        setTimeout(respond, state.readyDelayMs);
      } else {
        respond();
      }
      return;
    }
    if (path === "/api/v1/boards/hold/ready" && req.method === "GET") {
      res.once("close", () => state.onReadyWorkClose?.());
      return;
    }
    if (path === "/api/v1/auth/me" && req.method === "GET") {
      state.authCalls += 1;
      const valid = () =>
        json(res, 200, { user: { id: "u1" }, token: { id: "t1" } });
      if (authorization === "Bearer jnk_limited_secret") {
        res.setHeader("Retry-After", "7");
        json(res, 429, { code: "rate_limited" });
        return;
      }
      if (authorization === "Bearer jnk_auth_down_secret") {
        json(res, 503, { code: "unavailable" });
        return;
      }
      if (authorization === "Bearer jnk_retry_secret") {
        if (!state.throttledOnce.has(authorization)) {
          state.throttledOnce.add(authorization);
          res.setHeader("Retry-After", "0");
          json(res, 429, { code: "rate_limited" });
        } else {
          valid();
        }
        return;
      }
      if (
        authorization === "Bearer jnk_slow_auth_secret" ||
        authorization === "Bearer jnk_slow_auth_two_secret"
      ) {
        setTimeout(valid, 100);
        return;
      }
      const known =
        authorization === `Bearer ${ALPHA}` ||
        authorization === `Bearer ${BETA}` ||
        authorization === "Bearer jnk_third_secret" ||
        /^Bearer jnk_load_\d+_secret$/.test(authorization ?? "");
      if (known) {
        valid();
      } else {
        json(res, 401, {
          message: "invalid token",
          code: "unauthorized",
        });
      }
      return;
    }
    if (path === "/api/v1/agent-diagnostics/logs" && req.method === "GET") {
      json(res, 200, { records: [] });
      return;
    }
    if (path === "/api/v1/boards" && req.method === "GET") {
      const status = state.boardStatuses.shift();
      if (status && status >= 400) {
        json(res, status, { message: "private" });
        return;
      }
      const title =
        authorization === `Bearer ${ALPHA}`
          ? "Alpha board"
          : authorization === `Bearer ${BETA}`
            ? "Beta board"
            : "Unknown board";
      json(res, 200, [
        {
          id: title === "Alpha board" ? "b-alpha" : "b-beta",
          title,
          counters: { cards: 1, columns: 1 },
          role: "MEMBER",
        },
      ]);
      return;
    }
    json(res, 404, { message: "not found" });
  });
  const port = await listen(server);
  state.url = `http://127.0.0.1:${port}`;
  return state;
}

function gatewayConfig(
  upstream: Upstream,
  overrides: Partial<GatewayConfig> = {},
): GatewayConfig {
  return {
    base: {
      url: upstream.url,
      token: "",
      appBase: "",
      allowFs: false,
      fsRoot: null,
      toolsets: new Set(DEFAULT_TOOLSETS),
      readOnly: false,
    },
    host: "127.0.0.1",
    port: 0,
    path: "/mcp",
    maxSessions: 20,
    maxSessionsPerToken: 50,
    initRateLimitPerMinute: 600,
    tokenInitRateLimitPerMinute: 10,
    negativeCacheTtlMs: 60_000,
    negativeCacheMaxEntries: 1_000,
    authValidationAttempts: 2,
    authValidationMaxDelayMs: 1_000,
    authValidationMaxInFlight: 64,
    sessionIdleMs: 60_000,
    sessionSweepMs: 0,
    maxBodyBytes: 64 * 1024,
    sessionlessMaxBodyBytes: 4 * 1024,
    maxConcurrentBodyReads: 16,
    maxConcurrentBodyReadsPerToken: 4,
    maxConcurrentInitBodyReads: 32,
    maxConcurrentInitBodyReadsPerIp: 4,
    bodyReadTimeoutMs: 8_000,
    allowedOrigins: new Set(),
    readinessUrl: `${upstream.url}/api/v1/health/ready`,
    readinessCacheMs: 0,
    readinessTimeoutMs: 1_000,
    authValidateUrl: `${upstream.url}/api/v1/auth/me`,
    authValidateTimeoutMs: 1_000,
    sseKeepAliveMs: 60_000,
    trustProxyHops: 0,
    logLevel: "debug",
    shutdownGraceMs: 1_000,
    requestTimeoutMs: 10_000,
    headersTimeoutMs: 5_000,
    ...overrides,
  };
}

async function startGateway(
  upstream: Upstream,
  overrides: Partial<GatewayConfig> = {},
  extra: Pick<HttpGatewayOptions, "createMcpServer"> = {},
): Promise<RunningGateway> {
  const { logger, lines } = createBufferLogger({ level: "debug" });
  const gateway = createHttpGateway({
    config: gatewayConfig(upstream, overrides),
    logger,
    version: "test",
    ...extra,
  });
  const address = await gateway.listen();
  const running = {
    gateway,
    url: `http://127.0.0.1:${address.port}`,
    logs: lines,
  };
  cleanup.push(() => gateway.close("test_cleanup"));
  return running;
}

interface RpcResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | null;
  events: Record<string, unknown>[];
}

/** Parse complete `event: message` blocks from a POST SSE response. */
function parseSse(text: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data === "") continue;
    try {
      events.push(JSON.parse(data) as Record<string, unknown>);
    } catch {
      // A keep-alive or a partial frame is not a JSON-RPC message.
    }
  }
  return events;
}

async function rpc(
  running: RunningGateway,
  token: string | null,
  body: unknown,
  sessionId?: string,
  extraHeaders: Record<string, string> = {},
): Promise<RpcResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extraHeaders,
  };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (sessionId !== undefined) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = "2025-06-18";
  }
  const response = await fetch(`${running.url}/mcp`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  let json: Record<string, unknown> | null = null;
  let events: Record<string, unknown>[] = [];
  if (contentType.includes("text/event-stream")) {
    events = parseSse(text);
    if (events.length === 1) json = events[0]!;
  } else {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
      events = json === null ? [] : [json];
    } catch {
      json = null;
    }
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    json,
    events,
  };
}

async function initializeRaw(
  running: RunningGateway,
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ sessionId: string; response: RpcResult }> {
  const response = await rpc(
    running,
    token,
    INITIALIZE,
    undefined,
    extraHeaders,
  );
  if (response.status !== 200) {
    throw new Error(`initialize failed: ${response.status} ${response.text}`);
  }
  const sessionId = response.headers.get("mcp-session-id");
  if (sessionId === null) throw new Error("initialize returned no session id");
  const initialized = await rpc(
    running,
    token,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    sessionId,
    extraHeaders,
  );
  if (initialized.status !== 202) {
    throw new Error(`initialized notification: ${initialized.status}`);
  }
  return { sessionId, response };
}

async function initialize(
  running: RunningGateway,
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<string> {
  return (await initializeRaw(running, token, extraHeaders)).sessionId;
}

async function deleteSession(
  running: RunningGateway,
  token: string,
  sessionId: string,
): Promise<number> {
  const response = await fetch(`${running.url}/mcp`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${token}`,
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-06-18",
    },
  });
  await response.body?.cancel();
  return response.status;
}

function toolResult(result: RpcResult): Record<string, unknown> {
  const value = (result.json as { result?: Record<string, unknown> } | null)
    ?.result;
  if (value === undefined) {
    throw new Error(`no tool result: ${result.status} ${result.text}`);
  }
  return value;
}

async function listBoards(
  running: RunningGateway,
  token: string,
  sessionId: string,
): Promise<string[]> {
  const result = await rpc(
    running,
    token,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "janosik_list_boards",
        arguments: { response_format: "json" },
      },
    },
    sessionId,
  );
  const payload = toolResult(result) as {
    structuredContent?: { boards?: Array<{ title?: string }> };
    isError?: boolean;
  };
  if (payload.isError) throw new Error(result.text);
  return (payload.structuredContent?.boards ?? []).map(
    (board) => board.title ?? "",
  );
}

function startStalledPost(
  running: RunningGateway,
  token: string,
  sessionId?: string,
  extraHeaders: Record<string, string> = {},
): ClientRequest {
  const url = new URL(`${running.url}/mcp`);
  const request = httpRequest(
    {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": "100",
        ...(sessionId === undefined
          ? {}
          : {
              "mcp-session-id": sessionId,
              "mcp-protocol-version": "2025-06-18",
            }),
        ...extraHeaders,
      },
    },
    (response) => response.resume(),
  );
  request.on("error", () => undefined);
  request.flushHeaders();
  request.write("{");
  return request;
}

interface BodyReadStats {
  session: {
    active: number;
    globalMax: number;
    perTokenMax: number;
  };
  initialize: {
    active: number;
    globalMax: number;
    perIpMax: number;
  };
  timeoutMs: number;
}

async function bodyReadStats(running: RunningGateway): Promise<BodyReadStats> {
  const response = await fetch(`${running.url}/health`);
  const body = (await response.json()) as { bodyReads: BodyReadStats };
  return body.bodyReads;
}

async function waitForBodyReads(
  running: RunningGateway,
  predicate: (stats: BodyReadStats) => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(await bodyReadStats(running))) return;
    await sleep(10);
  }
  throw new Error("body-read stats did not reach the expected state");
}

function chunkedPost(
  running: RunningGateway,
  token: string,
  chunks: string[],
): Promise<{ status: number; body: string }> {
  const url = new URL(`${running.url}/mcp`);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, body }),
        );
      },
    );
    request.on("error", reject);
    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition was not met before the timeout");
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Best-effort GC for the stream-memory smoke; map assertions are primary. */
function forceGc(): void {
  try {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as (() => void) | undefined;
    gc?.();
    v8.setFlagsFromString("--no-expose-gc");
  } catch {
    // Vitest or the Node build may not expose GC; the loose bound still holds.
  }
}

interface TransportMapSizes {
  streams: number;
  requests: number;
  responses: number;
}

/** SDK internals used only to prove a completed POST stream is released. */
function streamMaps(
  running: RunningGateway,
  sessionId: string,
): TransportMapSizes {
  const session = running.gateway.manager.get(sessionId);
  if (session === undefined) {
    return { streams: -1, requests: -1, responses: -1 };
  }
  const transport = session.transport as unknown as {
    _webStandardTransport?: {
      _streamMapping?: Map<string, unknown>;
      _requestToStreamMapping?: Map<unknown, unknown>;
      _requestResponseMap?: Map<unknown, unknown>;
    };
  };
  const web = transport._webStandardTransport;
  return {
    streams: web?._streamMapping?.size ?? -1,
    requests: web?._requestToStreamMapping?.size ?? -1,
    responses: web?._requestResponseMap?.size ?? -1,
  };
}

function expectStreamMapsEmpty(running: RunningGateway, sessionId: string) {
  expect(streamMaps(running, sessionId)).toEqual({
    streams: 0,
    requests: 0,
    responses: 0,
  });
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  needle: string,
  timeoutMs: number,
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (!buffer.includes(needle)) {
    if (Date.now() > deadline) {
      throw new Error(`SSE did not contain ${JSON.stringify(needle)}`);
    }
    const next = await Promise.race([
      reader.read(),
      sleep(Math.max(1, deadline - Date.now())).then(() => null),
    ]);
    if (next === null) continue;
    if (next.done) break;
    buffer += decoder.decode(next.value, { stream: true });
  }
  return buffer;
}

async function waitForStreamEnd(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        sleep(Math.max(1, deadline - Date.now())).then(() => null),
      ]);
      if (next === null) continue;
      if (next.done) return true;
    }
  } catch {
    return true;
  }
  return false;
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

describe("MCP Streamable HTTP gateway", () => {
  it("prevents caching streamed diagnostics without allowing transformations", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const base = gatewayConfig(upstream).base;
    const running = await startGateway(upstream, {
      base: { ...base, toolsets: new Set([...base.toolsets, "account"]) },
    });
    const sessionId = await initialize(running, ALPHA);
    const result = await rpc(
      running,
      ALPHA,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "janosik_find_own_logs",
          arguments: { requestId: "test-code", response_format: "json" },
        },
      },
      sessionId,
    );
    expect(result.status).toBe(200);
    expect(toolResult(result).structuredContent).toEqual({ records: [] });
    expect(result.headers.get("content-type")).toContain("text/event-stream");
    const policy = result.headers.get("cache-control")?.split(/,\s*/u);
    expect(policy).toContain("no-store");
    expect(policy).toContain("no-transform");
  });

  it("handshakes, lists tools and reports health/readiness", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);
    const { sessionId, response: init } = await initializeRaw(running, ALPHA);
    expect(init.headers.get("content-type")).toContain("text/event-stream");
    expect(init.events).toHaveLength(1);
    const instructions =
      (init.json as { result?: { instructions?: string } } | null)?.result
        ?.instructions ?? "";
    expect(instructions).toContain("Authorization: Bearer");
    expect(instructions).not.toContain("JANOSIK_TOKEN");

    const tools = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 10, method: "tools/list" },
      sessionId,
    );
    const names = (
      toolResult(tools) as { tools?: Array<{ name?: string }> }
    ).tools?.map((tool) => tool.name);
    expect(names).toContain("janosik_list_boards");
    expect(names?.length).toBeGreaterThan(50);
    expect(running.gateway.manager.stats().sessions).toBe(1);

    const health = await fetch(`${running.url}/health`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as Record<string, unknown>;
    expect(healthBody).toMatchObject({ status: "ok", version: "test" });

    const ready = await fetch(`${running.url}/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({
      status: "ready",
      upstream: "ready",
    });

    upstream.ready = false;
    const notReady = await fetch(`${running.url}/ready`);
    expect(notReady.status).toBe(503);
    expect(notReady.headers.get("retry-after")).toBe("5");
    expect(await notReady.json()).toMatchObject({
      status: "not_ready",
      upstream: "unavailable",
    });
  });

  it("separates gateway, SDK, readiness and all API attempts by support code", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);
    const rows = (headers: Headers) =>
      running.logs
        .map((line) => JSON.parse(line))
        .filter((row) => row.requestId === headers.get("x-request-id"));
    for (const [ready, level, code] of [
      [true, "info", undefined],
      [false, "error", "dependency_unavailable"],
      [true, "info", "dependency_recovered"],
    ] as const) {
      upstream.ready = ready;
      const response = await fetch(running.url + "/ready");
      await response.json();
      const events = rows(response.headers);
      expect(events).toMatchObject([
        {
          event: "upstream_response",
          level,
          status: response.status,
          context: { stage: "readiness" },
        },
        {
          event: "mcp_ready",
          level,
          status: response.status,
          context: { stage: "gateway" },
        },
      ]);
      expect(events[1].code).toBe(code);
    }
    const missing = await fetch(running.url + "/private");
    await missing.json();
    expect(rows(missing.headers)).toMatchObject([
      { level: "warn", status: 404, code: "not_found" },
    ]);

    const token = "jnk_retry_secret";
    const { sessionId, response } = await initializeRaw(running, token);
    expect(
      rows(response.headers).filter((row) => row.event === "upstream_response"),
    ).toMatchObject([
      {
        status: 429,
        level: "warn",
        context: { stage: "authentication", attempt: 1 },
      },
      {
        status: 200,
        level: "info",
        context: { stage: "authentication", attempt: 2 },
      },
    ]);
    const call = (
      id: number,
      name: string,
      args: Record<string, unknown> = {},
    ) =>
      rpc(
        running,
        token,
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        },
        sessionId,
      );
    for (const [name, args, code] of [
      [
        "janosik_get_board",
        { boardId: "private", cursor: "private" },
        "invalid_cursor",
      ],
      [
        "janosik_plan_changes",
        {
          boardId: "private",
          previewId: "cb66860a-ff19-4186-8ca1-39fc16871b8b",
          section: "commands",
        },
        "preview_unavailable",
      ],
      ["private_unknown_tool", {}, "unknown_tool"],
    ] as const) {
      const local = await call(4, name, args);
      expect(rows(local.headers)).toMatchObject([
        { event: "mcp_call", context: { transport: "http", stage: "message" } },
        { code, level: "warn", context: { stage: "sdk", current: 0 } },
        { event: "http_request", status: 200 },
      ]);
    }
    upstream.boardStatuses.push(404, 500, 429, 200);
    for (const [status, level] of [
      [404, "warn"],
      [500, "error"],
      [429, "warn"],
    ] as const) {
      const result = await call(status, "janosik_list_boards");
      expect(toolResult(result)._meta).toMatchObject({
        "janosik/requestId": result.headers.get("x-request-id"),
      });
      const events = rows(result.headers);
      expect(events[1]).toMatchObject({
        status,
        level,
        event: "upstream_response",
        upstreamRequestId: expect.stringMatching(/^api-/),
        context: { stage: "api", tool: "janosik_list_boards", attempt: 1 },
      });
      if (status === 429) {
        expect(events[2]).toMatchObject({
          level: "info",
          status: 200,
          context: { attempt: 2 },
        });
        expect(events[3]).toMatchObject({
          code: "tool_completed",
          context: { stage: "sdk", current: 2 },
        });
      }
      expect(events.at(-1)).toMatchObject({
        event: "http_request",
        status: 200,
        level: "info",
      });
    }
    expect(running.logs.join("")).not.toContain("private");
    expect(running.logs.join("")).not.toContain(sessionId);
  });

  it("works with the official Streamable HTTP client", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);
    const transport = new StreamableHTTPClientTransport(
      new URL(`${running.url}/mcp`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${ALPHA}` },
        },
      },
    );
    const client = new Client({
      name: "streamable-http-test",
      version: "0.0.0",
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain("janosik_list_boards");
      const result = await client.callTool({
        name: "janosik_list_boards",
        arguments: { response_format: "json" },
      });
      const payload = result.structuredContent as {
        boards?: Array<{ title?: string }>;
      };
      expect(payload.boards?.map((board) => board.title)).toEqual([
        "Alpha board",
      ]);
    } finally {
      await client.close();
    }
  });

  it("streams large results without retaining completed POST streams", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const createBigServer = () => {
      const server = new McpServer({ name: "big-result", version: "0.0.0" });
      server.registerTool(
        "big_result",
        {
          title: "Big result",
          description: "Returns a one-megabyte text block for the stream test.",
          inputSchema: {},
        },
        async () => ({
          content: [{ type: "text", text: "x".repeat(1024 * 1024) }],
        }),
      );
      return server;
    };
    const running = await startGateway(
      upstream,
      {},
      { createMcpServer: createBigServer },
    );
    const sessionId = await initialize(running, ALPHA);
    const callBig = async (id: number) => {
      const result = await rpc(
        running,
        ALPHA,
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "big_result", arguments: {} },
        },
        sessionId,
      );
      const payload = toolResult(result) as {
        content?: Array<{ text?: string }>;
      };
      expect(payload.content?.[0]?.text?.length).toBe(1024 * 1024);
      expectStreamMapsEmpty(running, sessionId);
    };

    await callBig(100);
    forceGc();
    const before = process.memoryUsage().heapUsed;
    for (let index = 1; index <= 20; index += 1) await callBig(100 + index);
    forceGc();
    const after = process.memoryUsage().heapUsed;
    const deltaMb = (after - before) / (1024 * 1024);
    console.info(
      `[stream-smoke] 20 MiB of SSE results: heap +${deltaMb.toFixed(1)} MB`,
    );
    expectStreamMapsEmpty(running, sessionId);
    // The empty maps are the deterministic leak check; with best-effort GC
    // the retained heap should stay well below the 20 MiB result volume.
    expect(deltaMb).toBeLessThan(32);
  });

  it("keeps GET SSE alive, stops an idle sweep and closes on DELETE", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      sessionIdleMs: 75,
      sessionSweepMs: 10,
      sseKeepAliveMs: 30,
    });
    const sessionId = await initialize(running, ALPHA);
    const headers = {
      authorization: `Bearer ${ALPHA}`,
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-06-18",
      accept: "text/event-stream",
    };
    const response = await fetch(`${running.url}/mcp`, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    await readUntil(reader, ": keepalive", 2_000);

    // An open stream is an active request and must outlive the idle window.
    await sleep(200);
    expect(running.gateway.manager.stats().sessions).toBe(1);
    expect(running.gateway.manager.activeRequestCount()).toBe(1);

    expect(await deleteSession(running, ALPHA, sessionId)).toBe(200);
    expect(await waitForStreamEnd(reader, 2_000)).toBe(true);
    await waitFor(() => running.gateway.manager.stats().sessions === 0);

    // A client that just disappears is cleaned up by the idle sweeper.
    const second = await initialize(running, ALPHA);
    const secondResponse = await fetch(`${running.url}/mcp`, {
      headers: { ...headers, "mcp-session-id": second },
    });
    const secondReader = secondResponse.body!.getReader();
    await readUntil(secondReader, ": keepalive", 2_000);
    await secondReader.cancel();
    await waitFor(() => running.gateway.manager.stats().sessions === 0);
  });

  it("bounds retained 12 MiB bodies for one token during slow calls", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const createSlowServer = () => {
      const server = new McpServer({ name: "slow-body", version: "0.0.0" });
      server.registerTool(
        "slow_body",
        {
          title: "Slow body",
          description: "Holds the parsed body while finishing.",
          inputSchema: {},
        },
        async () => {
          await sleep(1_000);
          return { content: [{ type: "text", text: "slow done" }] };
        },
      );
      return server;
    };
    const running = await startGateway(
      upstream,
      {
        maxBodyBytes: 16 * 1024 * 1024,
        maxConcurrentBodyReads: 8,
        maxConcurrentBodyReadsPerToken: 4,
        bodyReadTimeoutMs: 8_000,
      },
      { createMcpServer: createSlowServer },
    );
    const sessionId = await initialize(running, ALPHA);
    const payload = "x".repeat(12 * 1024 * 1024);
    forceGc();
    const before = process.memoryUsage().heapUsed;
    const calls = Array.from({ length: 8 }, (_, index) =>
      rpc(
        running,
        ALPHA,
        {
          jsonrpc: "2.0",
          id: 200 + index,
          method: "tools/call",
          params: { name: "slow_body", arguments: { payload } },
        },
        sessionId,
      ),
    );
    await waitForBodyReads(
      running,
      (stats) => stats.session.active === 4,
      2_000,
    );
    expect((await bodyReadStats(running)).session.globalMax).toBe(8);
    const results = await Promise.all(calls);
    const statuses = results.map((result) => result.status).sort();
    expect(statuses.filter((status) => status === 200)).toHaveLength(4);
    expect(statuses.filter((status) => status === 503)).toHaveLength(4);
    forceGc();
    const deltaMb = (process.memoryUsage().heapUsed - before) / (1024 * 1024);
    console.info(
      `[retained-bodies] 8 × 12 MiB, cap 4: heap +${deltaMb.toFixed(1)} MB`,
    );
    expect(deltaMb).toBeLessThan(200);
    const recovered = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 210, method: "tools/list" },
      sessionId,
    );
    expect(recovered.status).toBe(200);
  });

  it("holds slots across aborted slow-handler waves until they finish", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    let starts = 0;
    const createSlowServer = () => {
      const server = new McpServer({ name: "slow-abort", version: "0.0.0" });
      server.registerTool(
        "slow_abort",
        {
          title: "Slow abort",
          description: "Keeps running after its HTTP client disconnects.",
          inputSchema: {},
        },
        async () => {
          starts += 1;
          await sleep(1_500);
          return { content: [{ type: "text", text: "finished" }] };
        },
      );
      return server;
    };
    const running = await startGateway(
      upstream,
      {
        maxBodyBytes: 8 * 1024 * 1024,
        maxConcurrentBodyReads: 12,
        maxConcurrentBodyReadsPerToken: 12,
        bodyReadTimeoutMs: 8_000,
      },
      { createMcpServer: createSlowServer },
    );
    const sessionId = await initialize(running, ALPHA);
    const payload = "x".repeat(4 * 1024 * 1024);
    const startCall = (index: number, signal: AbortSignal) =>
      fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ALPHA}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 300 + index,
          method: "tools/call",
          params: { name: "slow_abort", arguments: { payload } },
        }),
        signal,
      });

    for (let wave = 1; wave <= 3; wave += 1) {
      const controllers = Array.from(
        { length: 4 },
        () => new AbortController(),
      );
      const calls = controllers.map((controller, index) =>
        startCall(wave * 10 + index, controller.signal),
      );
      await waitForBodyReads(
        running,
        (stats) => stats.session.active === wave * 4,
        3_000,
      );
      await waitFor(() => starts >= wave * 4, 3_000);
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(calls);
      await sleep(30);
      expect((await bodyReadStats(running)).session.active).toBe(wave * 4);
    }
    await waitForBodyReads(
      running,
      (stats) => stats.session.active === 0,
      3_000,
    );
    const recovered = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 330, method: "tools/list" },
      sessionId,
    );
    expect(recovered.status).toBe(200);
    const disconnected = running.logs
      .map((line) => JSON.parse(line))
      .filter(
        (row) =>
          row.event === "http_request" && row.code === "client_disconnected",
      );
    expect(disconnected).toHaveLength(12);
    expect(new Set(disconnected.map((row) => row.requestId)).size).toBe(12);
    for (const row of disconnected) {
      expect(row).toMatchObject({
        level: "warn",
        context: { stage: "gateway", response: "disconnected" },
      });
      // This test uses the SDK's SSE transport, which writes the status first.
      expect(row.status).toBe(200);
    }
    const completed = running.logs
      .map((line) => JSON.parse(line))
      .filter(
        (row) =>
          row.event === "tool.slow_abort" && row.code === "tool_completed",
      );
    expect(new Set(completed.map((row) => row.requestId))).toEqual(
      new Set(disconnected.map((row) => row.requestId)),
    );
  });

  it("reserves the session body gate from a cross-IP initialize flood", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      trustProxyHops: 1,
      maxConcurrentBodyReads: 2,
      maxConcurrentBodyReadsPerToken: 1,
      maxConcurrentInitBodyReads: 2,
      maxConcurrentInitBodyReadsPerIp: 1,
      bodyReadTimeoutMs: 300,
    });
    const sessionId = await initialize(running, ALPHA);
    // Distinct forwarded client IPs: if XFF were ignored both would map to
    // the same per-IP slot and this test would not reach active=2.
    const stalledA = startStalledPost(running, ALPHA, undefined, {
      "x-forwarded-for": "1.2.3.4",
    });
    const stalledB = startStalledPost(running, ALPHA, undefined, {
      "x-forwarded-for": "5.6.7.8",
    });
    await waitForBodyReads(running, (stats) => stats.initialize.active === 2);

    const busy = await rpc(running, ALPHA, INITIALIZE, undefined, {
      "x-forwarded-for": "9.9.9.9",
    });
    expect(busy.status).toBe(503);
    expect(busy.json).toMatchObject({ error: "body_busy" });

    // The separate session gate still serves authenticated tool calls.
    const tool = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 39, method: "tools/list" },
      sessionId,
    );
    expect(tool.status).toBe(200);

    await waitForBodyReads(
      running,
      (stats) => stats.initialize.active === 0,
      2_000,
    );
    const recovered = await rpc(running, ALPHA, INITIALIZE, undefined, {
      "x-forwarded-for": "9.9.9.9",
    });
    expect(recovered.status).toBe(200);
    stalledA.destroy();
    stalledB.destroy();
  });

  it("isolates stalled session bodies per key and releases timed-out slots", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      maxConcurrentBodyReads: 2,
      maxConcurrentBodyReadsPerToken: 1,
      bodyReadTimeoutMs: 200,
    });
    const alphaSession = await initialize(running, ALPHA);
    const betaSession = await initialize(running, BETA);
    const stalled = startStalledPost(running, ALPHA, alphaSession);
    await waitForBodyReads(running, (stats) => stats.session.active >= 1);
    expect((await bodyReadStats(running)).session.perTokenMax).toBe(1);

    const busy = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 40, method: "tools/list" },
      alphaSession,
    );
    expect(busy.status).toBe(503);
    expect(busy.json).toMatchObject({ error: "body_busy" });

    // Another tenant and a sessionless initialize are not globally denied.
    const beta = await rpc(
      running,
      BETA,
      { jsonrpc: "2.0", id: 41, method: "tools/list" },
      betaSession,
    );
    expect(beta.status).toBe(200);
    const initializeWhileStalled = await rpc(running, ALPHA, INITIALIZE);
    expect(initializeWhileStalled.status).toBe(200);

    // The stalled read hits the explicit deadline and frees the per-key slot.
    await waitForBodyReads(
      running,
      (stats) => stats.session.active === 0,
      2_000,
    );
    expect(running.logs.join("")).toContain("body_read_timeout");
    expect(running.logs.join("")).not.toContain('"status":408');
    const recovered = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 42, method: "tools/list" },
      alphaSession,
    );
    expect(recovered.status).toBe(200);
    stalled.destroy();
  });

  it("takes the per-IP body slot before charging initialize buckets", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      maxConcurrentBodyReadsPerToken: 1,
      maxConcurrentInitBodyReads: 1,
      maxConcurrentInitBodyReadsPerIp: 1,
      initRateLimitPerMinute: 2,
      bodyReadTimeoutMs: 250,
    });
    const stalled = startStalledPost(running, ALPHA);
    await waitForBodyReads(running, (stats) => stats.initialize.active >= 1);

    const busy = await rpc(running, ALPHA, INITIALIZE);
    expect(busy.status).toBe(503);
    expect(busy.json).toMatchObject({ error: "body_busy" });

    // The body_busy retry did not spend the remaining init budget.
    await waitForBodyReads(
      running,
      (stats) => stats.initialize.active === 0,
      2_000,
    );
    const recovered = await rpc(running, ALPHA, INITIALIZE);
    expect(recovered.status).toBe(200);
    stalled.destroy();
  });

  it("releases a body slot when the client aborts", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      maxConcurrentBodyReadsPerToken: 1,
      bodyReadTimeoutMs: 8_000,
    });
    const sessionId = await initialize(running, ALPHA);
    const stalled = startStalledPost(running, ALPHA, sessionId);
    await waitForBodyReads(running, (stats) => stats.session.active >= 1);
    stalled.destroy();
    await waitForBodyReads(running, (stats) => stats.session.active === 0);
    expect(running.logs.join("")).toContain("body_read_aborted");
    expect(running.logs.join("")).not.toContain("request_failed");
    const recovered = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 43, method: "tools/list" },
      sessionId,
    );
    expect(recovered.status).toBe(200);
  });

  it("releases the Streamable HTTP slot on cancellation of a ready wait", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    let upstreamClosed = false;
    upstream.onReadyWorkClose = () => {
      upstreamClosed = true;
    };
    const running = await startGateway(upstream, {
      maxConcurrentBodyReadsPerToken: 1,
      maxConcurrentBodyReads: 1,
    });
    const sessionId = await initialize(running, ALPHA);
    const pending = rpc(
      running,
      ALPHA,
      {
        jsonrpc: "2.0",
        id: 44,
        method: "tools/call",
        params: {
          name: "janosik_wait_for_work",
          arguments: { boardId: "hold", timeoutMs: 30_000 },
        },
      },
      sessionId,
    );
    await vi.waitFor(() =>
      expect(
        upstream.calls.some(
          (call) => call.path === "/api/v1/boards/hold/ready",
        ),
      ).toBe(true),
    );
    const busy = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 45, method: "tools/list" },
      sessionId,
    );
    expect(busy.status).toBe(503);
    expect(busy.json).toMatchObject({ error: "body_busy" });
    const cancellation = await rpc(
      running,
      ALPHA,
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 44, reason: "Test cancelled the wait" },
      },
      sessionId,
    );
    expect(cancellation.status).toBe(202);
    await vi.waitFor(() => expect(upstreamClosed).toBe(true));
    const cancelled = await pending;
    expect(cancelled.events).toEqual([]);
    const logged = running.logs.map((line) => JSON.parse(line));
    expect(logged).toContainEqual(
      expect.objectContaining({
        requestId: cancellation.headers.get("x-request-id"),
        event: "mcp_cancel",
        upstreamRequestId: cancelled.headers.get("x-request-id"),
      }),
    );
    expect(logged).toContainEqual(
      expect.objectContaining({
        requestId: cancelled.headers.get("x-request-id"),
        event: "tool.janosik_wait_for_work",
        code: "tool_cancelled",
      }),
    );
    expect(running.logs.join("")).not.toContain("Test cancelled the wait");
    await waitForBodyReads(running, (stats) => stats.session.active === 0);
  });

  it("drains an active slow tool call before closing", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const createSlowServer = () => {
      const server = new McpServer({ name: "slow-tool", version: "0.0.0" });
      server.registerTool(
        "slow_result",
        {
          title: "Slow result",
          description: "Finishes after the gateway starts draining.",
          inputSchema: {},
        },
        async () => {
          started();
          await sleep(150);
          return { content: [{ type: "text", text: "drained" }] };
        },
      );
      return server;
    };
    const running = await startGateway(
      upstream,
      {
        shutdownGraceMs: 1_000,
        allowedOrigins: new Set(["https://allowed.example"]),
      },
      { createMcpServer: createSlowServer },
    );
    const sessionId = await initialize(running, ALPHA);
    const callPromise = rpc(
      running,
      ALPHA,
      {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "slow_result", arguments: {} },
      },
      sessionId,
    );
    await startedPromise;
    const closePromise = running.gateway.close("test");
    await sleep(25);
    const unknownPath = await fetch(`${running.url}/not-mcp`);
    expect(unknownPath.status).toBe(404);
    const evilOrigin = await rpc(running, ALPHA, INITIALIZE, undefined, {
      origin: "https://evil.example",
    });
    expect(evilOrigin.status).toBe(403);
    const duringDrain = await rpc(running, ALPHA, INITIALIZE, undefined, {
      origin: "https://allowed.example",
    });
    expect(duringDrain.status).toBe(503);
    expect(duringDrain.headers.get("retry-after")).toBe("1");
    expect(duringDrain.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.example",
    );
    expect(duringDrain.json).toMatchObject({ error: "shutting_down" });
    const duringDrainSession = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 31, method: "tools/list" },
      sessionId,
    );
    expect(duringDrainSession.status).toBe(503);
    expect(duringDrainSession.headers.get("retry-after")).toBe("1");
    const call = await callPromise;
    expect(call.status).toBe(200);
    const payload = toolResult(call) as { content?: Array<{ text?: string }> };
    expect(payload.content?.[0]?.text).toBe("drained");
    await closePromise;
    expect(running.gateway.manager.stats()).toMatchObject({
      sessions: 0,
      pending: 0,
    });
  });

  it("closes an open GET SSE stream during drain", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      shutdownGraceMs: 100,
      sseKeepAliveMs: 30,
    });
    const sessionId = await initialize(running, ALPHA);
    const response = await fetch(`${running.url}/mcp`, {
      headers: {
        authorization: `Bearer ${ALPHA}`,
        "mcp-session-id": sessionId,
        "mcp-protocol-version": "2025-06-18",
        accept: "text/event-stream",
      },
    });
    const reader = response.body!.getReader();
    await readUntil(reader, ": keepalive", 2_000);
    const closePromise = running.gateway.close("test");
    expect(await waitForStreamEnd(reader, 2_000)).toBe(true);
    await closePromise;
    expect(running.gateway.manager.stats().sessions).toBe(0);
  });

  it("passes each session's token through and isolates A from B", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);
    const alphaSession = await initialize(running, ALPHA);
    const betaSession = await initialize(running, BETA);

    expect(await listBoards(running, ALPHA, alphaSession)).toEqual([
      "Alpha board",
    ]);
    expect(await listBoards(running, BETA, betaSession)).toEqual([
      "Beta board",
    ]);
    const boardCalls = () =>
      upstream.calls.filter((call) => call.path === "/api/v1/boards");
    expect(boardCalls().map((call) => call.authorization)).toEqual([
      `Bearer ${ALPHA}`,
      `Bearer ${BETA}`,
    ]);

    // B's key on A's session must not reach the API or leak A's data.
    const stolen = await rpc(
      running,
      BETA,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "janosik_list_boards",
          arguments: { response_format: "json" },
        },
      },
      alphaSession,
    );
    expect(stolen.status).toBe(403);
    expect(stolen.json).toMatchObject({ error: "token_mismatch" });
    expect(boardCalls()).toHaveLength(2);

    // A's key on B's session is refused the same way.
    const reverse = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      betaSession,
    );
    expect(reverse.status).toBe(403);

    // A mismatch on DELETE must not terminate A's session.
    expect(await deleteSession(running, BETA, alphaSession)).toBe(403);
    expect(await listBoards(running, ALPHA, alphaSession)).toEqual([
      "Alpha board",
    ]);

    const logs = running.logs.join("");
    expect(logs).not.toContain(ALPHA);
    expect(logs).not.toContain(BETA);
    expect(logs).not.toContain("Bearer ");
    expect(logs).toContain("session_token_mismatch");
  });

  it("rejects missing and malformed auth without logging the secret", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);

    const missing = await rpc(running, null, INITIALIZE);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain("Bearer");
    expect(missing.json).toMatchObject({ error: "unauthorized" });

    const malformed = await rpc(running, null, INITIALIZE, undefined, {
      authorization: "Basic jnk_never_log_this",
    });
    expect(malformed.status).toBe(401);
    expect(running.gateway.manager.stats().sessions).toBe(0);

    const logs = running.logs.join("");
    expect(logs).not.toContain("jnk_never_log_this");
    expect(logs).toContain("auth_failed");
  });

  it("validates a key with the API before registering a session", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);

    const beforeCache = upstream.authCalls;
    const fabricated = await rpc(running, "jnk_fabricated_secret", INITIALIZE);
    expect(fabricated.status).toBe(401);
    expect(fabricated.json).toMatchObject({ error: "unauthorized" });
    expect(running.gateway.manager.stats()).toMatchObject({
      sessions: 0,
      pending: 0,
    });
    expect(running.logs.join("")).toContain("auth_validation_failed");
    expect(running.logs.join("")).not.toContain("jnk_fabricated_secret");

    // The bounded negative cache stops a repeated bad key reaching the API.
    const repeated = await rpc(running, "jnk_fabricated_secret", INITIALIZE);
    expect(repeated.status).toBe(401);
    expect(upstream.authCalls - beforeCache).toBe(1);
    expect(running.logs.join("")).toContain("auth_validation_cached");

    const beforeLimited = upstream.authCalls;
    const limited = await rpc(running, "jnk_limited_secret", INITIALIZE);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    expect(limited.json).toMatchObject({ error: "rate_limited" });
    // 7 s is above AUTH_RETRY_MAX_DELAY_MS (1 s): do not sleep/retry.
    expect(upstream.authCalls - beforeLimited).toBe(1);
    expect(running.gateway.manager.stats()).toMatchObject({
      sessions: 0,
      pending: 0,
    });

    const down = await rpc(running, "jnk_auth_down_secret", INITIALIZE);
    expect(down.status).toBe(503);
    expect(down.headers.get("retry-after")).toBe("5");
    expect(down.json).toMatchObject({ error: "auth_unavailable" });
    expect(running.gateway.manager.stats()).toMatchObject({
      sessions: 0,
      pending: 0,
    });

    const retried = await initialize(running, "jnk_retry_secret");
    expect(retried).toBeTruthy();

    const valid = await initialize(running, ALPHA);
    expect(valid).toBeTruthy();
  });

  it("floods are stopped locally before more API validation calls", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      initRateLimitPerMinute: 2,
    });
    const before = upstream.authCalls;
    const responses = [];
    for (const suffix of ["one", "two", "three"]) {
      responses.push(
        await rpc(running, `jnk_fabricated_${suffix}`, INITIALIZE),
      );
    }
    expect(responses.map((response) => response.status)).toEqual([
      401, 401, 429,
    ]);
    expect(responses[2]?.json).toMatchObject({
      error: "initialize_rate_limited",
    });
    expect(Number(responses[2]?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(upstream.authCalls - before).toBe(2);
    expect(running.gateway.manager.stats().sessions).toBe(0);
  });

  it("rejects an unauthenticated oversized body before admission", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      sessionlessMaxBodyBytes: 1_024,
      initRateLimitPerMinute: 1,
    });
    const before = upstream.authCalls;
    const unauthenticated = await rpc(running, null, "x".repeat(2_000));
    expect(unauthenticated.status).toBe(401);
    expect(upstream.authCalls).toBe(before);
    // The anonymous attempt did not consume the initialize bucket.
    const valid = await initialize(running, ALPHA);
    expect(valid).toBeTruthy();
  });

  it("rejects an oversized sessionless body before buffering it", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      sessionlessMaxBodyBytes: 64,
      initRateLimitPerMinute: 1,
    });
    const before = upstream.authCalls;
    const oversized = await rpc(running, ALPHA, "x".repeat(1_000));
    expect(oversized.status).toBe(413);
    expect(oversized.json).toMatchObject({ error: "payload_too_large" });
    expect(upstream.authCalls).toBe(before);
    // The oversized attempt consumed the initialize bucket.
    const after = await rpc(running, ALPHA, INITIALIZE);
    expect(after.status).toBe(429);
    expect(after.headers.get("retry-after")).toBeTruthy();
  });

  it("caps a chunked sessionless body with no Content-Length", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      sessionlessMaxBodyBytes: 64,
      initRateLimitPerMinute: 1,
    });
    const before = upstream.authCalls;
    const response = await chunkedPost(running, ALPHA, [
      "x".repeat(100),
      "y".repeat(100),
    ]);
    expect(response.status).toBe(413);
    expect(response.body).toContain("payload_too_large");
    expect(upstream.authCalls).toBe(before);
    const followUp = await rpc(running, ALPHA, INITIALIZE);
    expect(followUp.status).toBe(429);
    expect(followUp.json).toMatchObject({ error: "initialize_rate_limited" });
  });

  it("allows a session-bound body between INIT_MAX and MAX", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      sessionlessMaxBodyBytes: 1_024,
      maxBodyBytes: 4_096,
    });
    const sessionId = await initialize(running, ALPHA);
    const body =
      JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/list" }) +
      " ".repeat(2_000);
    const result = await rpc(running, ALPHA, body, sessionId);
    expect(result.status).toBe(200);
    expect(toolResult(result)).toHaveProperty("tools");
  });

  it("rejects a session-bound body over MAX with 413", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      sessionlessMaxBodyBytes: 1_024,
      maxBodyBytes: 1_024,
    });
    const sessionId = await initialize(running, ALPHA);
    const body =
      JSON.stringify({ jsonrpc: "2.0", id: 78, method: "tools/list" }) +
      " ".repeat(2_000);
    const result = await rpc(running, ALPHA, body, sessionId);
    expect(result.status).toBe(413);
    expect(result.json).toMatchObject({ error: "payload_too_large" });
  });

  it("rejects JSON-RPC batches explicitly", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);
    const sessionId = await initialize(running, ALPHA);
    const batch = [
      { jsonrpc: "2.0", id: 90, method: "tools/list" },
      { jsonrpc: "2.0", id: 91, method: "tools/list" },
    ];
    const rejected = await rpc(running, ALPHA, batch, sessionId);
    expect(rejected.status).toBe(400);
    expect(rejected.json).toMatchObject({ error: "batch_not_supported" });
    const recovered = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 92, method: "tools/list" },
      sessionId,
    );
    expect(recovered.status).toBe(200);
  });

  it("consumes the initialize bucket even for malformed sessionless bodies", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      initRateLimitPerMinute: 1,
    });
    const before = upstream.authCalls;
    const malformed = await rpc(running, ALPHA, "{");
    expect(malformed.status).toBe(400);
    expect(malformed.json).toMatchObject({ error: "invalid_json" });
    expect(upstream.authCalls).toBe(before);
    const after = await rpc(running, ALPHA, INITIALIZE);
    expect(after.status).toBe(429);
  });

  it("uses trusted XFF hops instead of the spoofable left edge", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      trustProxyHops: 2,
      initRateLimitPerMinute: 1,
    });
    const first = await rpc(
      running,
      "jnk_fabricated_alpha",
      INITIALIZE,
      undefined,
      { "x-forwarded-for": "1.2.3.4, 10.0.0.1" },
    );
    expect(first.status).toBe(401);
    const spoofed = await rpc(
      running,
      "jnk_fabricated_beta",
      INITIALIZE,
      undefined,
      { "x-forwarded-for": "9.9.9.9, 1.2.3.4, 10.0.0.1" },
    );
    expect(spoofed.status).toBe(429);
    expect(spoofed.json).toMatchObject({ error: "initialize_rate_limited" });
  });

  it("rate-limits initialize per token fingerprint as well as per IP", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      tokenInitRateLimitPerMinute: 1,
    });
    const first = await initialize(running, ALPHA);
    expect(first).toBeTruthy();
    const before = upstream.authCalls;
    const second = await rpc(running, ALPHA, INITIALIZE);
    expect(second.status).toBe(429);
    expect(second.json).toMatchObject({ error: "initialize_rate_limited" });
    expect(upstream.authCalls).toBe(before);
  });

  it("single-flights concurrent auth validation for one key", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);
    const before = upstream.authCalls;
    const [a, b] = await Promise.all([
      rpc(running, "jnk_slow_auth_secret", INITIALIZE),
      rpc(running, "jnk_slow_auth_secret", INITIALIZE),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(upstream.authCalls - before).toBe(1);
    expect(running.gateway.manager.stats().sessions).toBe(2);
  });

  it("bounds distinct auth validations in flight", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      authValidationMaxInFlight: 1,
    });
    const before = upstream.authCalls;
    const first = rpc(running, "jnk_slow_auth_secret", INITIALIZE);
    await waitFor(() => upstream.authCalls > before);
    const busy = await rpc(running, "jnk_slow_auth_two_secret", INITIALIZE);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("1");
    expect(busy.json).toMatchObject({ error: "auth_busy" });
    const completed = await first;
    expect(completed.status).toBe(200);
  });

  it("keeps one valid key from exhausting the global session pool", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      maxSessions: 4,
      maxSessionsPerToken: 2,
    });
    await initialize(running, ALPHA);
    await initialize(running, ALPHA);
    const capped = await rpc(running, ALPHA, INITIALIZE);
    expect(capped.status).toBe(503);
    expect(capped.json).toMatchObject({ error: "session_limit" });
    expect(capped.headers.get("retry-after")).toBe("5");
    const other = await initialize(running, BETA);
    expect(other).toBeTruthy();
    expect(running.gateway.manager.stats().sessions).toBe(3);
  });

  it("single-flights concurrent readiness probes", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream);
    upstream.readyCalls = 0;
    upstream.readyDelayMs = 100;
    const [a, b] = await Promise.all([
      fetch(`${running.url}/ready`),
      fetch(`${running.url}/ready`),
    ]);
    await a.body?.cancel();
    await b.body?.cancel();
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(upstream.readyCalls).toBe(1);
  });

  it("enforces session limits, deletes explicitly and drains cleanly", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, { maxSessions: 2 });
    const first = await initialize(running, ALPHA);
    const second = await initialize(running, BETA);

    const third = await rpc(running, "jnk_third_secret", INITIALIZE);
    expect(third.status).toBe(503);
    expect(third.json).toMatchObject({ error: "session_limit" });
    expect(third.headers.get("retry-after")).toBe("5");

    expect(await deleteSession(running, ALPHA, first)).toBe(200);
    await waitFor(() => running.gateway.manager.stats().sessions === 1);
    const replacement = await initialize(running, "jnk_third_secret");
    expect(replacement).toBeTruthy();

    expect(await deleteSession(running, BETA, second)).toBe(200);
    await running.gateway.close("test");
    expect(running.gateway.manager.stats().sessions).toBe(0);
    expect(running.gateway.address()).toBeNull();
  });

  it("expires idle sessions and returns 404 for their old id", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      sessionIdleMs: 75,
      sessionSweepMs: 10,
    });
    const sessionId = await initialize(running, ALPHA);
    expect(running.gateway.manager.stats().sessions).toBe(1);
    await waitFor(() => running.gateway.manager.stats().sessions === 0);
    const expired = await rpc(
      running,
      ALPHA,
      { jsonrpc: "2.0", id: 20, method: "tools/list" },
      sessionId,
    );
    expect(expired.status).toBe(404);
    expect(expired.json).toMatchObject({ error: "session_not_found" });
  });

  it("rejects disallowed origins and oversized bodies", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      maxBodyBytes: 1_000,
      sessionlessMaxBodyBytes: 1_000,
      allowedOrigins: new Set(["https://allowed.example"]),
    });

    const evil = await rpc(running, ALPHA, INITIALIZE, undefined, {
      origin: "https://evil.example",
    });
    expect(evil.status).toBe(403);
    expect(evil.json).toMatchObject({ error: "origin_not_allowed" });

    const preflight = await fetch(`${running.url}/mcp`, {
      method: "OPTIONS",
      headers: {
        origin: "https://allowed.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, mcp-session-id",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.example",
    );
    expect(preflight.headers.get("access-control-allow-headers")).toContain(
      "Authorization",
    );

    const allowed = await rpc(running, ALPHA, INITIALIZE, undefined, {
      origin: "https://allowed.example",
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.example",
    );

    const huge = await rpc(running, ALPHA, {
      ...INITIALIZE,
      padding: "x".repeat(2_000),
    });
    expect(huge.status).toBe(413);
    expect(huge.json).toMatchObject({ error: "payload_too_large" });
  });

  it("keeps 100 and then 500 sessions in one process", async () => {
    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const running = await startGateway(upstream, {
      maxSessions: 600,
      maxConcurrentInitBodyReads: 64,
      maxConcurrentInitBodyReadsPerIp: 64,
      sessionIdleMs: 600_000,
      sessionSweepMs: 0,
    });
    const before = process.memoryUsage();
    const sessions: Array<{ token: string; id: string }> = [];
    let tokenIndex = 0;

    async function addSessions(total: number): Promise<void> {
      for (let offset = 0; offset < total; offset += 20) {
        const batch = Math.min(20, total - offset);
        const opened = await Promise.all(
          Array.from({ length: batch }, () => {
            const token = `jnk_load_${tokenIndex}_secret`;
            tokenIndex += 1;
            return initialize(running, token).then((id) => ({ token, id }));
          }),
        );
        sessions.push(...opened);
      }
    }

    await addSessions(100);
    expect(running.gateway.manager.stats().sessions).toBe(100);
    await addSessions(400);
    expect(running.gateway.manager.stats().sessions).toBe(500);

    // A tool call at the cap still uses that session's own key.
    const last = sessions[499]!;
    expect(await listBoards(running, last.token, last.id)).toEqual([
      "Unknown board",
    ]);

    const after = process.memoryUsage();
    const heapDeltaMb = (after.heapUsed - before.heapUsed) / (1024 * 1024);
    const rssMb = after.rss / (1024 * 1024);
    // Evidence for the DoD: 500 sessions share one process and a bounded
    // heap, instead of 500 × 100 MB stdio processes. The number includes the
    // Vitest worker and the mock upstream, so treat it as an upper bound.
    console.info(
      `[http-sessions] 500 sessions: heap +${heapDeltaMb.toFixed(1)} MB, ` +
        `RSS ${rssMb.toFixed(1)} MB`,
    );
    expect(heapDeltaMb).toBeLessThan(750);
    expect(rssMb).toBeLessThan(1_536);

    await running.gateway.close("test");
    expect(running.gateway.manager.stats()).toMatchObject({
      sessions: 0,
      pending: 0,
    });
  }, 120_000);
});

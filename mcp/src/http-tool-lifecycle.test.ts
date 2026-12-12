import { createHmac, randomUUID } from "node:crypto";

import {
  JOURNAL_SESSION_HEADER,
  type JournalContext,
  type OwnJournalResult,
} from "@janosik/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { collector } from "../../scripts/ci/journal-contract";
import { CHARACTER_LIMIT } from "./constants.js";
import { JanosikClient } from "./client.js";
import { TOOLSETS } from "./config.js";
import { errorResult, textOnly } from "./format.js";
import { createBufferLogger, type LogFields } from "./http-log.js";
import {
  installToolTracking,
  ToolTracker,
  toolRequestContext,
} from "./http-tool-lifecycle.js";
import { createServer } from "./server.js";
import { defineTool, READ } from "./tools/helpers.js";

const token = "jnk_test";
const config = {
  token,
  toolsets: new Set(TOOLSETS),
  url: "http://api.test",
  appBase: "",
  readOnly: false,
  allowFs: false,
  fsRoot: null,
};

function capture() {
  const events: (LogFields & {
    event: string;
    level: string;
    context?: JournalContext;
  })[] = [];
  const { logger, lines } = createBufferLogger({
    onEntry(level, event, fields) {
      events.push({ level, event, ...fields });
    },
  });
  return { logger, events, lines };
}

const clients: Client[] = [];
async function connect(server: McpServer) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  clients.push(client);
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

it("tracks the SDK result for every registered tool, local rejections and unavailable groups", async () => {
  const { logger, events, lines } = capture();
  const fetch = vi.fn(() => Response.json({}, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  const client = await connect(createServer(config, { logger }));
  const { tools } = await client.listTools();
  expect(tools).toHaveLength(94);
  for (const { name, inputSchema } of tools) {
    // Invalid values exercise the SDK validation boundary without writes.
    const args = Object.fromEntries(
      Object.keys(inputSchema.properties ?? {}).map((key) => [key, null]),
    );
    const result = await client.callTool({ name, arguments: args });
    expect(events.at(-1), name).toMatchObject({
      event: "tool." + name,
      requestId: result._meta?.["janosik/localRequestId"],
      context: { transport: "stdio", stage: "sdk", tool: name },
    });
  }
  expect(fetch).not.toHaveBeenCalled();
  const restricted = await connect(
    createServer(
      { ...config, readOnly: true, toolsets: new Set(["boards"]) },
      { logger },
    ),
  );
  for (const name of [
    "janosik_create_board",
    "janosik_whoami",
    "unregistered_private",
  ]) {
    await restricted.callTool({ name, arguments: { path: "private" } });
    expect(events.at(-1)).toMatchObject({
      event: "tool.unknown",
      code: "unknown_tool",
    });
  }
  expect(lines.join("")).not.toContain("private");
});

it("retains local cursor and preview errors from real SDK handlers before any API call", async () => {
  const { logger, events, lines } = capture();
  const client = await connect(createServer(config, { logger }));
  const boardId = randomUUID();
  await client.callTool({
    name: "janosik_get_board",
    arguments: { boardId, cursor: "private" },
  });
  expect(events.at(-1)).toMatchObject({
    code: "invalid_cursor",
    context: { mode: "read", current: 0 },
  });
  await client.callTool({
    name: "janosik_plan_changes",
    arguments: { boardId, previewId: randomUUID(), section: "commands" },
  });
  expect(events.at(-1)).toMatchObject({
    code: "preview_unavailable",
    context: { mode: "preview", current: 0 },
  });
  expect(lines.join("")).not.toContain("private");
  expect(lines.join("")).not.toContain(boardId);
});

it("records known tool failures and rejects unrecognized codes without logging their content", async () => {
  const { logger, events, lines } = capture();
  const server = new McpServer({ name: "test", version: "1" });
  defineTool(
    server,
    "janosik_test",
    {
      title: "Test",
      description: "Test",
      annotations: READ,
      inputSchema: { code: z.string() },
    },
    async ({ code }) =>
      errorResult("private path", { code, message: "private message" }),
  );
  installToolTracking(server, logger);
  const client = await connect(server);
  for (const code of [
    "board_changed",
    "ambiguous_epic_key",
    "invalid_cursor",
    "preview_unavailable",
    "filesystem_error",
    "agent_session_closed",
    "agent_paused",
    "approval_mismatch",
    "payload_too_large",
    "private_code",
  ]) {
    await client.callTool({ name: "janosik_test", arguments: { code } });
    expect(events.at(-1)?.code).toBe(
      code === "private_code" ? "tool_rejected" : code,
    );
  }
  expect(lines.join("")).not.toContain("private");
});

it("keeps every API response and network retry separate, including unlabelled failures", async () => {
  const { logger, events, lines } = capture();
  const api = new JanosikClient(config.url, token);
  const server = new McpServer({ name: "test", version: "1" });
  const boardId = randomUUID(),
    cardId = randomUUID();
  const path = "/boards/" + boardId + "/cards/" + cardId;
  let index = 0;
  vi.stubGlobal("fetch", async () => {
    const n = ++index;
    if (n === 1) throw new TypeError("fetch failed: private");
    const status = n === 3 ? 404 : n === 4 ? 429 : n === 5 ? 500 : 200;
    return Response.json(
      { message: "private" },
      {
        status,
        headers: { "x-request-id": n === 3 ? "jnk_private" : "api-" + n },
      },
    );
  });
  defineTool(
    server,
    "janosik_test",
    {
      title: "Test",
      description: "Test",
      annotations: READ,
      inputSchema: {},
    },
    async () => {
      for (let i = 0; i < 12; i++)
        await api
          .request(path, { rateLimitRetry: false })
          .catch(() => undefined);
      return textOnly("private result");
    },
  );
  installToolTracking(server, logger, () => api.diagnosticScope());
  const client = await connect(server);
  const result = await client.callTool({ name: "janosik_test" });
  const calls = events.filter((row) => row.event === "upstream_response");
  expect(calls).toHaveLength(13);
  expect(calls[0]).toMatchObject({
    level: "error",
    code: "network_error",
    context: { attempt: 1 },
  });
  expect(calls[1]).toMatchObject({
    level: "info",
    status: 200,
    context: { attempt: 2, boardId, cardId },
  });
  expect(calls[2]).toMatchObject({ level: "warn", status: 404 });
  expect(calls[2].upstreamRequestId).toBeUndefined();
  expect(calls[2].context?.boardId).toBeUndefined();
  expect(calls[3]).toMatchObject({
    level: "warn",
    status: 429,
    code: "rate_limited",
  });
  expect(calls[4]).toMatchObject({ level: "error", status: 500 });
  expect(events.at(-1)).toMatchObject({
    code: "tool_completed",
    context: { current: 13 },
  });
  expect(result._meta?.["janosik/requestId"]).toBe("api-13");
  expect(
    events.every(
      (row) => row.requestId === result._meta?.["janosik/localRequestId"],
    ),
  ).toBe(true);
  expect(lines.join("")).not.toContain("private");
});

it("isolates restarts and concurrent connections sharing a key, even with an older collector", async () => {
  const { logger, events, lines } = capture();
  const boardId = randomUUID();
  let starts = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const request = new URL(url);
    if (request.pathname.endsWith("/agent-sessions")) {
      const session = {
        id: randomUUID(),
        boardId,
        status: "active",
        startedAt: 1,
        lastHeartbeatAt: 1,
      };
      return Response.json(session, {
        headers: { "x-request-id": "previous-" + ++starts },
      });
    }
    const proof = new Headers(init.headers).get(JOURNAL_SESSION_HEADER)!;
    const owner = createHmac("sha256", token).update(proof).digest("hex");
    const requestId = request.searchParams.get("requestId");
    const records = events
      .filter((row) => row.journalOwner === owner)
      .map((row) => ({
        source: "mcp",
        time: 1,
        event: row.event,
        requestId: row.requestId,
        level: row.level,
        status: row.status,
        upstreamRequestId:
          row.event === "tool.janosik_start_session"
            ? "previous-stale"
            : row.upstreamRequestId,
      }))
      .filter(
        (row) =>
          row.requestId === requestId || row.upstreamRequestId === requestId,
      );
    return Response.json({ records });
  });
  const clients = await Promise.all(
    [0, 1].map(() => connect(createServer(config, { logger }))),
  );
  const start = async (client: Client) => {
    const result = await client.callTool({
      name: "janosik_start_session",
      arguments: { boardId },
    });
    expect(result._meta?.["janosik/requestId"]).toBeUndefined();
    return result._meta?.["janosik/localRequestId"] as string;
  };
  const [old, other] = await Promise.all(clients.map(start));
  const current = await start(clients[0]);
  const lookup = (requestId: string) =>
    clients[0].callTool({
      name: "janosik_find_own_logs",
      arguments: { requestId },
    });
  for (const id of [old, other, "previous-stale"]) {
    expect((await lookup(id)).structuredContent).toEqual({ records: [] });
  }
  const found = await lookup(current);
  expect(found.structuredContent).toMatchObject({
    records: [{ requestId: current, event: "tool.janosik_start_session" }],
  });
  expect(JSON.stringify(found)).not.toContain("previous-");
  const startsLogged = events.filter(
    (row) => row.event === "tool.janosik_start_session",
  );
  expect(startsLogged).toHaveLength(3);
  expect(startsLogged.every((row) => row.upstreamRequestId === undefined)).toBe(
    true,
  );
  expect(new Set(startsLogged.map((row) => row.journalOwner)).size).toBe(3);
  for (const row of startsLogged)
    expect(lines.join("")).not.toContain(row.journalOwner);
});

it("checks the concrete response owner when multiple scopes participate", async () => {
  const api = new JanosikClient(config.url, token);
  const tracker = new ToolTracker();
  const first = api.diagnosticScope();
  vi.stubGlobal("fetch", async () =>
    Response.json({ id: "session" }, { headers: { "x-request-id": "api" } }),
  );
  await api.startSession("board");
  await toolRequestContext.run(tracker, async () => {
    await api.request("/boards/unscoped");
    await api.request("/boards/board");
  });
  expect(tracker.owner).toBeUndefined();
  expect(tracker.upstreamRequestId).toBeUndefined();
  tracker.setTerminalScope(first);
  expect(tracker.upstreamRequestId).toBeUndefined();
  tracker.setTerminalScope(api.diagnosticScope());
  expect(tracker.upstreamRequestId).toBe("api");
});

it.each(["http", "stdio"] as const)(
  "keeps %s write retries separate under one tool after a truncated response",
  async (transport) => {
    const { logger, events, lines } = capture();
    const tracker = new ToolTracker(randomUUID(), logger, transport);
    const api = new JanosikClient(config.url, token);
    const attempts: string[] = [];
    const sent: Headers[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      attempts.push(String(init.body));
      sent.push(new Headers(init.headers));
      if (attempts.length === 1) {
        const broken = new Response("lost", {
          status: 200,
          headers: { "x-request-id": "first" },
        });
        vi.spyOn(broken, "text").mockRejectedValue(
          new TypeError("fetch failed"),
        );
        return broken;
      }
      return Response.json(
        { seq: 1, versions: { board: 1 } },
        { headers: { "x-request-id": "retry" } },
      );
    });
    await toolRequestContext.run(tracker, () =>
      api.command(
        "board",
        { type: "RENAME_BOARD", title: "private-title" },
        { commandId: "private-command" },
      ),
    );
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toBe(attempts[1]);
    const calls = events.filter((row) => row.event === "upstream_response");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      level: "error",
      status: 200,
      commandId: expect.stringMatching(/^cmd:[0-9a-f]{40}$/),
      upstreamRequestId: "first",
      context: {
        attempt: 1,
        result: "interrupted",
        response: "failed",
        protocol: "http",
        dependency: "api",
      },
    });
    expect(calls[1]).toMatchObject({
      level: "info",
      status: 200,
      upstreamRequestId: "retry",
      context: { attempt: 2, response: "complete" },
    });
    expect(calls[1].commandId).toBe(calls[0].commandId);
    expect(calls[0].context?.operationId).toBe(tracker.operationId);
    expect(calls[1].context?.operationId).toBe(tracker.operationId);
    expect(calls[1].context?.parentAttemptId).toBe(tracker.attemptId);
    expect(calls[0].context?.attemptId).not.toBe(calls[1].context?.attemptId);
    for (const [index, headers] of sent.entries()) {
      expect(headers.get("x-operation-id")).toBe(tracker.operationId);
      expect(headers.get("x-attempt-id")).toBe(calls[index].context?.attemptId);
    }
    expect(calls[0].context?.timeoutMs).toBeGreaterThan(0);
    expect(lines.join("")).not.toMatch(/private-command|private-title/);
  },
);

it.each(["board", "attachment", "refusal"] as const)(
  "tracks interrupted %s bodies after confirmed headers",
  async (kind) => {
    const { logger, events, lines } = capture();
    const tracker = new ToolTracker(randomUUID(), logger);
    const api = new JanosikClient(config.url, token);
    const status = kind === "refusal" ? 403 : 200;
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("private-stream-error"));
            },
          }),
          { status, headers: { "x-request-id": "confirmed" } },
        ),
    );
    const result = toolRequestContext.run(tracker, () =>
      kind === "attachment"
        ? api.downloadAttachment("id")
        : api.getBoardWithSeq("board"),
    );
    if (kind === "refusal")
      await expect(result).rejects.toMatchObject({ status: 403 });
    else await expect(result).rejects.toThrow("private-stream-error");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: "upstream_response",
      status,
      level: "error",
      code: "network_error",
      upstreamRequestId: "confirmed",
      context: { response: "failed", result: "interrupted" },
    });
    expect(lines.join("")).not.toContain("private-stream-error");
  },
);

it("delivers all wide owner pages through the SDK in both formats within the wire budget", async () => {
  const sink = await collector();
  const nativeFetch = globalThis.fetch;
  try {
    const owner = "a".repeat(64);
    const requestId = "r".repeat(128);
    const rows = Array.from({ length: 71 }, (_, i) => ({
      owner,
      requestId,
      source: "mcp",
      event: "upstream_response",
      level: "warn",
      status: 429,
      code: "rate_limited",
      durationMs: 111111,
      commandId: randomUUID(),
      runId: randomUUID(),
      release: "d".repeat(40),
      upstreamRequestId: String(i).padStart(128, "u"),
      context: { stage: "api", method: "GET", ignored: 'untrusted "quote"\n' },
    }));
    for (let i = 0; i < rows.length; i += 20) {
      const batch = rows.slice(i, i + 20);
      const response = await nativeFetch(sink.url + "/records", {
        method: "POST",
        headers: sink.headers("mcp"),
        body: JSON.stringify(batch),
      });
      expect(await response.json()).toEqual({ accepted: batch.length });
    }
    // Only the API guard and cursor sealing are stubbed here. Use the
    // production SQLite collector, API client, tool and SDK result metadata.
    const positions = new Map<string, string>();
    vi.stubGlobal("fetch", async (input: string) => {
      const { searchParams } = new URL(input);
      const token = searchParams.get("cursor");
      const cursor = token && positions.get(token);
      if (token && !cursor) return Response.json({}, { status: 400 });
      const query = new URLSearchParams({
        owner,
        requestId: searchParams.get("requestId")!,
        ...(cursor ? { cursor } : {}),
      });
      const response = await nativeFetch(sink.url + "/records?" + query, {
        headers: sink.headers("read"),
      });
      const page = (await response.json()) as OwnJournalResult;
      if (page.nextCursor) {
        const opaque = String(positions.size).padStart(66, "x");
        positions.set(opaque, page.nextCursor);
        page.nextCursor = opaque;
      }
      return Response.json(page, {
        headers: { "x-request-id": "a".repeat(128) },
      });
    });
    const client = await connect(
      createServer(config, { logger: capture().logger }),
    );
    for (const response_format of ["json", "markdown"]) {
      let cursor: string | undefined;
      const seen: (string | undefined)[] = [];
      do {
        const result = await client.callTool({
          name: "janosik_find_own_logs",
          arguments: {
            requestId,
            response_format,
            ...(cursor ? { cursor } : {}),
          },
        });
        expect(result.isError).toBeFalsy();
        const wire = JSON.stringify({ jsonrpc: "2.0", id: 12, result });
        expect(wire.length).toBeLessThan(CHARACTER_LIMIT);
        expect(wire).not.toContain("untrusted");
        const page = result.structuredContent as unknown as OwnJournalResult;
        const text = (result.content as { text: string }[])[0].text;
        if (response_format === "json") expect(JSON.parse(text)).toEqual(page);
        else if (page.nextCursor)
          expect(text).toContain("nextCursor: " + page.nextCursor);
        expect(page.records.length).toBeGreaterThan(0);
        seen.push(...page.records.map((r) => r.upstreamRequestId));
        expect(seen.length).toBeLessThanOrEqual(rows.length);
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(
        rows
          .slice()
          .reverse()
          .map((r) => r.upstreamRequestId),
      );
    }
  } finally {
    await sink.stop();
  }
});

it("links a duplication only when the API confirms the exact command", async () => {
  const { logger, events } = capture();
  const tracker = new ToolTracker(randomUUID(), logger);
  tracker.toolName = "janosik_duplicate_card";
  const api = new JanosikClient(config.url, token);
  const first = randomUUID();
  const retry = randomUUID();
  const key = randomUUID();
  for (const [commandId, confirmed] of [
    [first, first],
    [retry, ""],
    [retry, first],
  ] as const) {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { seq: 1, versions: { "card:copy": 1 } },
        { headers: confirmed ? { "X-Journal-Command": confirmed } : {} },
      ),
    );
    await toolRequestContext.run(tracker, () =>
      api.command(
        "board",
        { type: "DUPLICATE_CARD", cardId: "source", newCardId: "copy" },
        { commandId, idempotencyKey: key },
      ),
    );
  }
  const calls = events.filter((row) => row.event === "upstream_response");
  expect(calls.map((row) => row.commandId)).toEqual([
    first,
    undefined,
    undefined,
  ]);
  expect(calls[0]).toMatchObject({ context: { commandConfirmed: true } });
  expect(calls[1].context).not.toHaveProperty("commandConfirmed");
});

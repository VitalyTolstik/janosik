/** Test-only SDK peer for the isolated Rust integration test. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { catalog, listTools, withReference } from "./mcp-reference.js";

// Report only fixed stages. SDK errors and assertion diffs can contain inputs.
let stage = "test credentials";

async function credentials() {
  const lines = createInterface({ input: process.stdin, terminal: false });
  for await (const line of lines) {
    const data: Record<string, unknown> = JSON.parse(line);
    const { url, token, boardId, columnId } = data;
    assert(
      typeof url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url),
    );
    assert(typeof token === "string" && /^jnk_[A-Za-z0-9_-]{43}$/.test(token));
    assert(typeof boardId === "string" && typeof columnId === "string");
    return { endpoint: new URL(url), token, boardId, columnId };
  }
  throw new Error("Missing test credentials");
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  error = false,
) {
  const result = CallToolResultSchema.parse(
    await client.callTool(
      { name: "janosik_" + name, arguments: args },
      undefined,
      { timeout: 10_000 },
    ),
  );
  assert.equal(result.isError === true, error);
  assert(result.structuredContent);
  assert.equal(result.content.length, 1);
  const [block] = result.content;
  assert(block.type === "text" && block.text.length > 0);
  if (args.response_format === "json" && !error) {
    assert.deepEqual(JSON.parse(block.text), result.structuredContent);
  }
  return { text: block.text, payload: result.structuredContent };
}

async function compareReads(
  client: Client,
  reference: Client,
  boardId: string,
) {
  for (const args of [{}, { response_format: "json" }]) {
    stage = "list_boards " + (args.response_format ?? "markdown");
    const expected = await call(reference, "list_boards", args);
    const actual = await call(client, "list_boards", args);
    assert.deepEqual(actual, expected);
    const boards = actual.payload.boards;
    assert(
      Array.isArray(boards) && boards.length === 1 && boards[0].id === boardId,
    );
  }
  stage = "get_card missing";
  const missing = { boardId, cardId: "missing-card" };
  const expected = await call(reference, "get_card", missing, true);
  assert.equal(expected.payload.code, "not_found");
  assert.deepEqual(await call(client, "get_card", missing, true), expected);
}

async function checkWrites(client: Client, boardId: string, columnId: string) {
  stage = "create_card";
  const title = "MCP · проверка";
  const { payload: created } = await call(client, "create_card", {
    boardId,
    columnId,
    title,
  });
  const cardId = created.resourceId;
  assert(
    created.ok === true && typeof cardId === "string" && cardId.length > 0,
  );
  assert(typeof created.seq === "number");

  const readBack = async (expected: string) => {
    stage = "get_card " + stage;
    const { payload } = await call(client, "get_card", {
      boardId,
      cardId,
      response_format: "json",
    });
    assert.equal(payload.columnId, columnId);
    const card = payload.card;
    assert(card && typeof card === "object" && "id" in card && "title" in card);
    assert.equal(card.id, cardId);
    assert.equal(card.title, expected);
  };
  await readBack(title);

  stage = "update_card";
  const next = title + " ✓";
  const { payload: updated } = await call(client, "update_card", {
    boardId,
    cardId,
    title: next,
  });
  assert(
    updated.ok === true &&
      typeof updated.seq === "number" &&
      updated.seq > created.seq,
  );
  await readBack(next);

  stage = "add_comment";
  const text = "Checked the updated card through MCP.";
  const { payload: added } = await call(client, "add_comment", {
    cardId,
    text,
  });
  assert(added.ok === true && typeof added.resourceId === "string");
  stage = "list_comments";
  const { payload } = await call(client, "list_comments", {
    cardId,
    response_format: "json",
  });
  const comments = payload.comments;
  assert(Array.isArray(comments) && comments.length === 1);
  assert.equal(comments[0].id, added.resourceId);
  assert.equal(comments[0].text, text);
  return { cardId, commentId: added.resourceId };
}

async function checkAgents(client: Client, boardId: string, cardId: string) {
  const tool = async (
    name: string,
    args: Record<string, unknown> = {},
    denied = false,
  ) => {
    stage = name;
    return (await call(client, name, { boardId, ...args }, denied)).payload;
  };
  const start = { name: "SDK worker", idempotencyKey: "sdk-start-0001" };
  const { resourceId: sessionId } = await tool("start_session", start);
  assert(typeof sessionId === "string");
  assert.equal((await tool("start_session", start)).resourceId, sessionId);
  const heartbeat = await tool("heartbeat", {
    sessionId,
    currentCardId: cardId,
  });
  assert.equal(heartbeat.resourceId, sessionId);
  const open = await tool("list_agent_sessions", {
    activeOnly: true,
    response_format: "json",
  });
  assert(Array.isArray(open.sessions) && open.sessions[0].id === sessionId);
  const detail = await tool("get_agent_session", {
    sessionId,
    response_format: "json",
  });
  assert.equal(detail.cardPath, open.sessions[0].cardPath);
  assert.equal(
    (await tool("reattach_session", { sessionId })).resourceId,
    sessionId,
  );
  const claim = await tool("claim_card", { cardId, leaseMs: 1 });
  assert.equal(claim.ok, true);
  const held = await tool("get_card", { cardId, response_format: "json" });
  assert.equal(
    (held.card as Record<string, unknown>).claimedBySessionId,
    sessionId,
  );
  assert.equal((await tool("release_card", { cardId })).ok, true);

  const action = { type: "UPDATE_CARD", cardId, title: "SDK planned update" };
  const commands = [{ commandId: "sdk-update-0001", action }];
  const preview = await tool("plan_changes", {
    commands,
    response_format: "json",
  });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.canApply, true);
  assert(typeof preview.planHash === "string");
  assert.deepEqual(
    (preview.plan as Record<string, unknown>).commands,
    commands,
  );
  const { approvalId } = await tool("request_approval", {
    kind: "custom",
    cardId,
    plan: preview.plan,
  });
  assert(typeof approvalId === "string");
  const listed = await tool("list_approvals", { status: "pending", cardId });
  assert(
    Array.isArray(listed.approvals) && listed.approvals[0].id === approvalId,
  );
  const pending = await tool("get_approval", { approvalId });
  assert.equal(
    (pending.approval as Record<string, unknown>).planHash,
    preview.planHash,
  );
  await tool("cancel_approval", { approvalId });
  const decision = await tool("wait_for_decision", {
    approvalId,
    timeoutSeconds: 1,
  });
  assert.equal(decision.waited, true);
  assert.equal(
    (decision.approval as Record<string, unknown>).status,
    "cancelled",
  );
  const plan = {
    commands,
    planHash: preview.planHash,
    clientRunId: "sdk-run-0001",
  };
  const changed = await tool(
    "apply_plan",
    {
      ...plan,
      commands: [
        {
          ...commands[0],
          action: { ...action, title: "Changed after preview" },
        },
      ],
    },
    true,
  );
  assert.equal(changed.code, "approval_mismatch");
  const { runId } = await tool("apply_plan", plan);
  assert(typeof runId === "string");
  const page = await tool("list_runs", { agentSessionId: sessionId, limit: 1 });
  assert(Array.isArray(page.runs) && page.runs[0].id === runId);
  const run = await tool("get_run", { runId, response_format: "json" });
  assert.deepEqual(run.preimages, {});
  assert.equal((run.run as Record<string, unknown>).agentSessionId, sessionId);
  const revert = await tool("preview_run_revert", { runId });
  assert.equal(revert.canRevert, true);
  assert.equal(revert.diff, undefined);
  assert.equal((await tool("end_session", { sessionId })).ok, true);
  await tool("reattach_session", { sessionId }, true);
  const staleStart = await tool("start_session", start, true);
  assert.equal(staleStart.code, "agent_session_closed");
  assert.equal(
    (await tool("list_agent_sessions", { activeOnly: true })).count,
    0,
  );
}

async function check() {
  const { endpoint, token, boardId, columnId } = await credentials();
  const authorization = "Bearer " + token;
  let eventStreamOpened = false;
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization }, redirect: "error" },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === "GET") {
        eventStreamOpened =
          response.ok &&
          response.headers
            .get("content-type")
            ?.startsWith("text/event-stream") === true;
      }
      return response;
    },
  });
  const client = new Client({ name: "desktop-integration", version: "1" });
  try {
    stage = "initialize";
    await client.connect(transport, { timeout: 10_000 });
    const { sessionId, protocolVersion } = transport;
    assert(
      sessionId && protocolVersion && client.getServerCapabilities()?.tools,
    );
    stage = "ping";
    await client.ping({ timeout: 10_000 });
    stage = "tools/list";
    assert.deepEqual(
      await listTools(client),
      JSON.parse(await readFile(catalog, "utf8")),
    );

    await withReference(endpoint.origin, token, (reference) =>
      compareReads(client, reference, boardId),
    );
    const { cardId, commentId } = await checkWrites(client, boardId, columnId);
    stage = "whoami";
    const { payload: identity } = await call(client, "whoami", {});
    assert.deepEqual(
      (identity.token as Record<string, unknown>).boardId,
      boardId,
    );
    assert(!JSON.stringify(identity).includes(token));
    await withReference(endpoint.origin, token, async (reference) => {
      const reads: [string, Record<string, unknown>][] = [
        ["get_board", { boardId, limit: 5, detail: "summary" }],
        ["get_board", { boardId, limit: 5, detail: "full" }],
        ["list_attachments", { cardId }],
        ["list_comments", { cardId }],
        ["list_comment_revisions", { cardId, commentId }],
        ["list_comment_revisions", { commentId }],
        ["card_activity", { cardId, limit: 1 }],
        ["board_activity", { boardId, limit: 1 }],
      ];
      for (const [name, params] of reads) {
        stage = name + " reference";
        const args = { ...params, response_format: "json" };
        const expected = await call(reference, name, args);
        stage = name + " desktop";
        const actual = await call(client, name, args);
        stage = name + " parity";
        assert.deepEqual(actual.payload, expected.payload);
        if (name === "get_board" && params.detail === "summary") {
          // The server's standalone label tool depends on an unbounded
          // legacy route. Its paged board exposes the same labels.
          stage = "list_labels";
          const labels = await call(client, "list_labels", { boardId });
          assert.deepEqual(
            labels.payload.labels,
            (expected.payload.board as Record<string, unknown>).labels,
          );
        }
      }
    });

    await checkAgents(client, boardId, cardId);
    stage = "session event stream";
    assert(eventStreamOpened);
    stage = "terminate session";
    await transport.terminateSession();
    assert.equal(transport.sessionId, undefined);
    // The SDK accepts DELETE 405. A subsequent ping must prove the session is gone.
    const stale = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization,
        "MCP-Session-Id": sessionId,
        "MCP-Protocol-Version": protocolVersion,
        "Content-Type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 100 }),
    });
    await stale.body?.cancel();
    assert.equal(stale.status, 404);
  } finally {
    await client.close();
  }
}

try {
  await check();
  console.log("Desktop MCP SDK checks passed.");
} catch {
  console.error("Desktop MCP SDK check failed at %s.", stage);
  process.exitCode = 1;
}

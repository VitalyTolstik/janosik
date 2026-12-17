import { afterEach, describe, expect, it, vi } from "vitest";

import { JOURNAL_SESSION_HEADER, type Board } from "@janosik/shared";

import { JanosikClient, apiPath } from "./client.js";
import { createBufferLogger } from "./http-log.js";
import { ToolTracker, toolRequestContext } from "./http-tool-lifecycle.js";
import {
  ApiError,
  NoChangeError,
  RATE_LIMIT_MAX_ATTEMPTS,
  describeError,
} from "./errors.js";

interface Call {
  url: string;
  init: RequestInit;
}

function stubFetch(responder: (call: Call) => Response): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return Promise.resolve(responder(call));
  });
  return { calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("session attribution for resource routes", () => {
  it("resolves each resource's board without borrowing another board's session", async () => {
    const { calls } = stubFetch(({ url, init }) => {
      if (url.endsWith("/agent-sessions"))
        return json({ id: url.includes("/b1/") ? "s1" : "s2" }, 201);
      if (url.endsWith("/board-context"))
        return json({ boardId: url.includes("/c2/") ? "b2" : "b1" });
      return json(
        { id: "created", status: "ok" },
        init.method === "POST" ? 201 : 200,
      );
    });
    const client = new JanosikClient("http://api.test", "t");
    await client.startSession("b1");
    await client.startSession("b2");
    await client.addComment("c2", "hello");
    await client.deleteComment("comment1");
    await client.uploadAttachment(
      "c2",
      "a.txt",
      "text/plain",
      Buffer.from("a"),
    );
    await client.deleteAttachment("attachment1");
    const writes = calls.filter(
      (call) =>
        /\/(cards|comments|attachments)\//.test(call.url) &&
        call.init.method !== "GET",
    );
    expect(
      writes.map(
        (call) =>
          (call.init.headers as Record<string, string>)["X-Agent-Session"],
      ),
    ).toEqual(["s2", "s1", "s2", "s1"]);
  });

  it("does not write if board context cannot be resolved while a session is active", async () => {
    const { calls } = stubFetch(({ url }) =>
      url.endsWith("/agent-sessions")
        ? json({ id: "s1" }, 201)
        : json({ message: "not found" }, 404),
    );
    const client = new JanosikClient("http://api.test", "t");
    await client.startSession("b1");
    await expect(client.deleteComment("unknown")).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(calls.some((call) => call.init.method === "DELETE")).toBe(false);
  });
});

describe("ready/work endpoints", () => {
  it("sends the long-poll query and treats 204 as a timeout", async () => {
    const { calls } = stubFetch(() => new Response(null, { status: 204 }));
    const client = new JanosikClient("http://api.test", "jnk_token");

    await expect(
      client.getBoardReady("b1", { limit: 5, waitMs: 25_000, since: 7 }),
    ).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "http://api.test/api/v1/boards/b1/ready?limit=5&wait=25000&since=7",
    );
  });

  it("reads the cross-board ready snapshot in one request", async () => {
    const { calls } = stubFetch(() =>
      json({ boards: [], limit: 10, cards: [] }),
    );
    const client = new JanosikClient("http://api.test", "jnk_token");

    await client.listReadyWork(10);

    expect(calls[0]!.url).toBe("http://api.test/api/v1/boards/ready?limit=10");
  });
});

describe("JanosikClient.command", () => {
  it("posts a stamped action with auth and an idempotency key", async () => {
    const { calls } = stubFetch(() =>
      json({ seq: 7, versions: { "board:b1": 1 } }),
    );
    const client = new JanosikClient("http://api.test", "jnk_token");

    const response = await client.command("b1", {
      type: "RENAME_BOARD",
      title: "X",
    });

    expect(response.seq).toBe(7);
    const call = calls[0]!;
    expect(call.url).toBe("http://api.test/api/v1/boards/b1/commands");
    expect(call.init.method).toBe("POST");
    const headers = call.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer jnk_token");

    const body = JSON.parse(String(call.init.body));
    expect(body.commandId).toMatch(/^mcp-/);
    expect(body.action).toMatchObject({
      boardId: "b1",
      type: "RENAME_BOARD",
      title: "X",
    });
    expect(typeof body.action.at).toBe("number");
  });

  it("passes ifMatch through when requested", async () => {
    const { calls } = stubFetch(() =>
      json({ seq: 1, versions: { "board:b1": 1 } }),
    );
    const client = new JanosikClient("http://api.test", "t");
    await client.command(
      "b1",
      { type: "DELETE_CARD", cardId: "c1" },
      { ifMatch: 5 },
    );
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.ifMatch).toBe(5);
  });
});

describe("JanosikClient REST idempotency", () => {
  it("forwards Idempotency-Key on import, share, comment and upload", async () => {
    const { calls } = stubFetch(({ url }) =>
      url.includes("/boards/import")
        ? json([{ id: "b-import" }], 201)
        : url.includes("/shares")
          ? json({ id: "s1", token: "t" }, 201)
          : url.includes("/comments")
            ? json({ id: "c1" }, 201)
            : json({ id: "a1" }, 201),
    );
    const client = new JanosikClient("http://api.test", "t");

    await client.importBoards(
      { app: "janosik", schemaVersion: 3, exportedAt: 0, boards: [] },
      "import-key-1",
    );
    await client.createShare("b1", { mode: "live" }, undefined, "share-key-1");
    await client.addComment("c1", "hi", undefined, "comment-key-1");
    await client.uploadAttachment(
      "c1",
      "probe.txt",
      "text/plain",
      Buffer.from("hello"),
      "upload-key-1",
    );

    const headers = calls.map(
      (call) =>
        (call.init.headers as Record<string, string>)["Idempotency-Key"],
    );
    expect(headers).toEqual([
      "import-key-1",
      "share-key-1",
      "comment-key-1",
      "upload-key-1",
    ]);
  });
});

describe("JanosikClient REST idempotency defaults (M17)", () => {
  it("generates a key for every write and reuses it on a transient retry", async () => {
    let attempts = 0;
    const { calls } = stubFetch(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("fetch failed");
      return json({ id: "b1", title: "Created" }, 201);
    });
    const client = new JanosikClient("http://api.test", "t");

    await client.createBoard("Created");

    expect(attempts).toBe(2);
    const headers = calls.map(
      (call) =>
        (call.init.headers as Record<string, string>)["Idempotency-Key"],
    );
    expect(headers[0]).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(headers[1]).toBe(headers[0]);
  });

  it("reuses the key after a 504 gateway timeout", async () => {
    let attempts = 0;
    const { calls } = stubFetch(() => {
      attempts += 1;
      return attempts === 1
        ? json({ message: "gateway timeout" }, 504)
        : json({ id: "b1", title: "Created" }, 201);
    });
    const client = new JanosikClient("http://api.test", "t");

    await client.createBoard("Created");

    expect(attempts).toBe(2);
    const headers = calls.map(
      (call) =>
        (call.init.headers as Record<string, string>)["Idempotency-Key"],
    );
    expect(headers[1]).toBe(headers[0]);
  });

  it("generates independent default keys for import, share, comment and upload", async () => {
    const { calls } = stubFetch(({ url }) =>
      url.includes("/boards/import")
        ? json([{ id: "b-import" }], 201)
        : url.includes("/shares")
          ? json({ id: "s1", token: "t" }, 201)
          : url.includes("/comments")
            ? json({ id: "c1" }, 201)
            : json({ id: "a1" }, 201),
    );
    const client = new JanosikClient("http://api.test", "t");
    await client.importBoards({
      app: "janosik",
      schemaVersion: 3,
      exportedAt: 0,
      boards: [],
    });
    await client.createShare("b1", { mode: "live" });
    await client.addComment("c1", "hi");
    await client.uploadAttachment(
      "c1",
      "probe.txt",
      "text/plain",
      Buffer.from("hello"),
    );
    const keys = calls.map(
      (call) =>
        (call.init.headers as Record<string, string>)["Idempotency-Key"],
    );
    for (const key of keys) expect(key).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("JanosikClient.commandBatch", () => {
  it("posts every command in one request and returns the batch run and ordered results", async () => {
    const { calls } = stubFetch(() =>
      json({
        runId: "batch-run",
        results: [
          { seq: 1, versions: { "board:b1": 1 } },
          { seq: 2, versions: { "card:c1": 1 } },
        ],
      }),
    );
    const client = new JanosikClient("http://api.test", "jnk_token");

    const { runId, results } = await client.commandBatch("b1", [
      {
        action: {
          type: "ADD_CARD",
          newCardId: "c1",
          columnId: "col",
          title: "T",
        },
        commandId: "c1",
        ifMatch: 5,
      },
      { action: { type: "SET_CARD_PRIORITY", cardId: "c1", priority: "high" } },
    ]);

    expect(runId).toBe("batch-run");
    expect(results.map((r) => r.seq)).toEqual([1, 2]);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("http://api.test/api/v1/boards/b1/commands/batch");
    const body = JSON.parse(String(call.init.body));
    expect(body.commands).toHaveLength(2);
    expect(body.commands[0]).toMatchObject({ commandId: "c1", ifMatch: 5 });
    expect(body.commands[0].action).toMatchObject({
      boardId: "b1",
      type: "ADD_CARD",
      newCardId: "c1",
    });
    expect(typeof body.commands[0].action.at).toBe("number");
    // A command without a pinned key still gets a fresh idempotency key.
    expect(body.commands[1].commandId).toMatch(/^mcp-/);
  });

  it("retries a network failure with the same commandIds", async () => {
    let attempt = 0;
    const bodies: string[] = [];
    vi.stubGlobal("fetch", (_input: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      attempt += 1;
      if (attempt === 1) return Promise.reject(new TypeError("fetch failed"));
      return Promise.resolve(
        json({ results: [{ seq: 1, versions: { "board:b1": 1 } }] }),
      );
    });
    const client = new JanosikClient("http://api.test", "t");
    await client.commandBatch("b1", [
      { action: { type: "RENAME_BOARD", title: "X" } },
    ]);
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[0]!).commands[0].commandId).toBe(
      JSON.parse(bodies[1]!).commands[0].commandId,
    );
  });
});

describe("JanosikClient.command outcomes", () => {
  it("treats an empty versions map as a no-op error", async () => {
    stubFetch(() => json({ seq: 2, versions: {} }));
    const client = new JanosikClient("http://api.test", "t");
    const sent = client.command("b1", { type: "DELETE_CARD", cardId: "x" });
    await expect(sent).rejects.toBeInstanceOf(NoChangeError);
    await expect(
      client.command(
        "b1",
        { type: "DELETE_CARD", cardId: "x" },
        { allowNoChange: true },
      ),
    ).resolves.toMatchObject({ seq: 2 });
  });

  it("retries a network failure with the same commandId", async () => {
    let attempt = 0;
    const bodies: string[] = [];
    vi.stubGlobal("fetch", (_input: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      attempt += 1;
      if (attempt === 1) return Promise.reject(new TypeError("fetch failed"));
      return Promise.resolve(json({ seq: 3, versions: { "board:b1": 1 } }));
    });
    const client = new JanosikClient("http://api.test", "t");
    await client.command("b1", { type: "DELETE_CARD", cardId: "x" });
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[0]!).commandId).toBe(
      JSON.parse(bodies[1]!).commandId,
    );
  });

  it("retries full-read backpressure (503 board_read_busy) as transient", async () => {
    let attempt = 0;
    vi.stubGlobal("fetch", () => {
      attempt += 1;
      return Promise.resolve(
        attempt === 1
          ? json({ code: "board_read_busy", retryable: true }, 503)
          : json({
              id: "b1",
              title: "Board",
              columns: [],
              cards: {},
              labels: [],
            }),
      );
    });
    const client = new JanosikClient("http://api.test", "t");
    await client.getBoard("b1");
    expect(attempt).toBe(2);
  });

  it("retries a busy board (503 board_write_timeout)", async () => {
    let attempt = 0;
    vi.stubGlobal("fetch", () => {
      attempt += 1;
      return Promise.resolve(
        attempt === 1
          ? json({ code: "board_write_timeout" }, 503)
          : json({ seq: 4, versions: { "board:b1": 1 } }),
      );
    });
    const client = new JanosikClient("http://api.test", "t");
    await client.command("b1", { type: "DELETE_CARD", cardId: "x" });
    expect(attempt).toBe(2);
  });

  it("does not let an action override the stamped board id", async () => {
    const { calls } = stubFetch(() =>
      json({ seq: 1, versions: { "board:b1": 1 } }),
    );
    const client = new JanosikClient("http://api.test", "t");
    await client.command("b1", {
      type: "DELETE_CARD",
      cardId: "x",
      boardId: "other",
    } as never);
    expect(JSON.parse(String(calls[0]!.init.body)).action.boardId).toBe("b1");
  });
});

describe("rate-limit retries (TASK-200.3)", () => {
  function rateLimited(status = 429, retryAfter = "0"): Response {
    return new Response(
      JSON.stringify({
        code: "rate_limited",
        message: "slow down",
        retryable: true,
        retryAfter: Number(retryAfter),
      }),
      {
        status,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": retryAfter,
        },
      },
    );
  }

  it("does not resend a policy refusal when the quota response body is truncated", async () => {
    const send = vi.fn(
      async () =>
        new Response("{", {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "9",
            "X-Janosik-Quota": "1",
          },
        }),
    );
    vi.stubGlobal("fetch", send);
    const client = new JanosikClient("http://api.test", "t");
    await expect(
      client.command("b1", { type: "DELETE_CARD", cardId: "c1" }),
    ).rejects.toMatchObject({
      status: 429,
      body: { code: "rate_limited", retryAfter: 9, retryable: true },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stops a large quota error stream and keeps its retry policy", async () => {
    const chunk = new Uint8Array(32 * 1024);
    const pull = vi.fn(
      (controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.enqueue(chunk);
      },
    );
    const cancel = vi.fn();
    const send = vi.fn(
      async () =>
        new Response(
          new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
          {
            status: 429,
            headers: { "Retry-After": "9", "X-Janosik-Quota": "1" },
          },
        ),
    );
    vi.stubGlobal("fetch", send);
    const client = new JanosikClient("http://api.test", "t");
    await expect(
      client.command("b1", { type: "DELETE_CARD", cardId: "c1" }),
    ).rejects.toMatchObject({
      status: 429,
      body: { code: "rate_limited", retryAfter: 9, retryable: true },
    });
    expect(pull).toHaveBeenCalledTimes(3);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries a 429 with the same commandId instead of failing the tool", async () => {
    let attempts = 0;
    const bodies: string[] = [];
    vi.stubGlobal("fetch", (_input: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      attempts += 1;
      return Promise.resolve(
        attempts === 1
          ? rateLimited()
          : json({ seq: 5, versions: { "board:b1": 1 } }),
      );
    });
    const client = new JanosikClient("http://api.test", "t");

    await expect(
      client.command("b1", { type: "DELETE_CARD", cardId: "c1" }),
    ).resolves.toMatchObject({ seq: 5 });
    expect(attempts).toBe(2);
    expect(JSON.parse(bodies[0]!).commandId).toBe(
      JSON.parse(bodies[1]!).commandId,
    );
  });

  it("retries the server's queued 503 rate_limited with the same body and commandId", async () => {
    let attempts = 0;
    const bodies: string[] = [];
    vi.stubGlobal("fetch", (_input: string, init?: RequestInit) => {
      attempts += 1;
      bodies.push(String(init?.body));
      return Promise.resolve(
        attempts === 1
          ? rateLimited(503)
          : json({ seq: 6, versions: { "board:b1": 1 } }),
      );
    });
    const client = new JanosikClient("http://api.test", "t");
    await expect(
      client.command(
        "b1",
        { type: "DELETE_CARD", cardId: "c1" },
        { commandId: "cmd-queued-503" },
      ),
    ).resolves.toMatchObject({ seq: 6 });
    expect(attempts).toBe(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[1]!).commandId).toBe("cmd-queued-503");
  });

  it("keeps the Idempotency-Key and body on a rate-limited keyed write", async () => {
    let attempts = 0;
    const bodies: string[] = [];
    const keys: Array<string | undefined> = [];
    vi.stubGlobal("fetch", (_input: string, init?: RequestInit) => {
      attempts += 1;
      bodies.push(String(init?.body));
      keys.push(
        (init?.headers as Record<string, string> | undefined)?.[
          "Idempotency-Key"
        ],
      );
      return Promise.resolve(
        attempts === 1
          ? rateLimited(429, "0")
          : json({ id: "b1", title: "Created" }, 201),
      );
    });
    const client = new JanosikClient("http://api.test", "t");
    await client.createBoard("Created", "idem-rate-limit");

    expect(attempts).toBe(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(keys[1]).toBe("idem-rate-limit");
    expect(keys[1]).toBe(keys[0]);
  });

  it("stops after a bounded number of 429 attempts", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", () => {
      attempts += 1;
      return Promise.resolve(rateLimited());
    });
    const client = new JanosikClient("http://api.test", "t");
    await expect(
      client.command("b1", { type: "DELETE_CARD", cardId: "c1" }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(attempts).toBe(RATE_LIMIT_MAX_ATTEMPTS);
  });

  it("retries a throttled read with the same request", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", () => {
      attempts += 1;
      return Promise.resolve(
        attempts === 1
          ? rateLimited()
          : json({ id: "b1", columns: [], cards: {}, labels: [] }),
      );
    });
    const client = new JanosikClient("http://api.test", "t");
    await expect(client.getBoard("b1")).resolves.toMatchObject({ id: "b1" });
    expect(attempts).toBe(2);
  });
});

describe("targeted card intents (TASK-200.7)", () => {
  const intentResponse = {
    seq: 9,
    versions: { "board:b1": 2, "card:c1": 4 },
    card: { id: "c1", title: "Card", labelIds: [], createdAt: 1, updatedAt: 2 },
    columnId: "col1",
    results: [],
  };

  it("reads one card context without the board aggregate", async () => {
    const { calls } = stubFetch(() =>
      json({
        boardId: "b1",
        card: { id: "c1", title: "Card", labelIds: [] },
        columnId: "col1",
        cardIndex: 2,
        columns: [{ id: "col1", title: "Todo" }],
        doneColumnIds: [],
        seq: 8,
        versions: { "board:b1": 2, "card:c1": 4 },
      }),
    );
    const client = new JanosikClient("http://api.test", "jnk_token");

    await client.getCardContext("b1", "c1");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "http://api.test/api/v1/boards/b1/cards/c1/context",
    );
    expect(calls[0]!.init.method).toBe("GET");
  });

  it("claims, moves and patches only the named card", async () => {
    const { calls } = stubFetch(() => json(intentResponse));
    const client = new JanosikClient("http://api.test", "jnk_token");

    await client.claimCard("b1", "c1", {
      commandId: "claim-1",
      ifMatchVersions: { "card:c1": 4 },
    });
    await client.moveCard("b1", "c1", {
      commandId: "move-1",
      toColumnId: "col2",
      ifMatchVersions: { "card:c1": 4 },
    });
    await client.patchCard("b1", "c1", {
      commandId: "patch-1",
      description: "text",
      ifMatchVersions: { "card:c1": 4 },
    });

    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["POST", "http://api.test/api/v1/boards/b1/cards/c1/claim"],
      ["POST", "http://api.test/api/v1/boards/b1/cards/c1/move"],
      ["PATCH", "http://api.test/api/v1/boards/b1/cards/c1"],
    ]);
    for (const call of calls) {
      const body = JSON.parse(String(call.init.body));
      expect(body.ifMatch).toBeUndefined();
      expect(body.ifMatchVersions).toEqual({ "card:c1": 4 });
    }
    expect(calls.some((call) => call.url.endsWith("/boards/b1"))).toBe(false);
  });

  it("reports a targeted no-op as NoChangeError", async () => {
    stubFetch(() =>
      json({
        ...intentResponse,
        versions: {},
        results: [{ seq: 9, versions: {} }],
      }),
    );
    const client = new JanosikClient("http://api.test", "t");
    await expect(
      client.moveCard("b1", "c1", {
        toColumnId: "col1",
        ifMatchVersions: { "card:c1": 4 },
      }),
    ).rejects.toBeInstanceOf(NoChangeError);
  });

  it("replays a targeted write after a network failure with the same command id", async () => {
    let attempt = 0;
    const bodies: string[] = [];
    vi.stubGlobal("fetch", (_input: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      attempt += 1;
      if (attempt === 1) return Promise.reject(new TypeError("fetch failed"));
      return Promise.resolve(json(intentResponse));
    });
    const client = new JanosikClient("http://api.test", "t");

    await client.moveCard("b1", "c1", {
      commandId: "move-retry",
      ifMatchVersions: { "card:c1": 4 },
    });

    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[1]!).commandId).toBe("move-retry");
  });
});

describe("JanosikClient.commandOnFreshBoard", () => {
  const board = {
    id: "b1",
    columns: [],
    cards: {},
    labels: [],
  } as unknown as Board;
  const boardResponse = (seq: number): Response =>
    new Response(JSON.stringify(board), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Board-Seq": String(seq),
      },
    });

  it("reuses a prefetched snapshot instead of re-reading the board", async () => {
    const { calls } = stubFetch((call) =>
      call.init.method === "POST"
        ? json({ seq: 9, versions: { "board:b1": 1 } })
        : boardResponse(8),
    );
    const client = new JanosikClient("http://api.test", "t");
    const result = await client.commandOnFreshBoard(
      "b1",
      () => ({ action: { type: "DELETE_CARD", cardId: "c1" }, result: "ok" }),
      3,
      undefined,
      { board, seq: 8 },
    );
    expect(result).toEqual({
      result: "ok",
      response: { seq: 9, versions: { "board:b1": 1 } },
    });
    // Exactly one request — the write. The prefetched snapshot is reused, so
    // a move that already read the board costs one GET fewer (TASK-154).
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body)).ifMatch).toBe(8);
  });

  it("re-reads once and retries on a version conflict", async () => {
    let gets = 0;
    let posts = 0;
    stubFetch((call) => {
      if (call.init.method === "POST") {
        posts += 1;
        return posts === 1
          ? json({ conflict: "version" }, 409)
          : json({ seq: 11, versions: { "board:b1": 1 }, runId: "retry-run" });
      }
      gets += 1;
      return boardResponse(10 + gets);
    });
    const client = new JanosikClient("http://api.test", "t");
    const result = await client.commandOnFreshBoard(
      "b1",
      () => ({ action: { type: "DELETE_CARD", cardId: "c1" }, result: "ok" }),
      3,
      undefined,
      { board, seq: 10 },
    );
    expect(result).toEqual({
      result: "ok",
      response: { seq: 11, versions: { "board:b1": 1 }, runId: "retry-run" },
    });
    expect(posts).toBe(2);
    expect(gets).toBe(1); // the conflict forced one fresh read
  });
});

describe("apiPath", () => {
  it("percent-encodes every interpolated segment", () => {
    expect(apiPath`/comments/${"../boards/b1?"}`).toBe(
      "/comments/..%2Fboards%2Fb1%3F",
    );
  });
});

describe("describeError", () => {
  it("explains a timeout", () => {
    const timeout = new DOMException("aborted", "TimeoutError");
    expect(describeError(timeout)).toMatch(/did not answer in time/);
  });
});

describe("JanosikClient.request", () => {
  it("rejects missing and malformed board sequence headers", async () => {
    const client = new JanosikClient("http://api.test", "t");
    for (const header of [null, "", "1.5", "-1", "9007199254740992"]) {
      stubFetch(
        () =>
          new Response("{}", {
            status: 200,
            headers: header === null ? {} : { "x-board-seq": header },
          }),
      );
      await expect(client.getBoardWithSeq("b1")).rejects.toThrow(/X-Board-Seq/);
    }
    stubFetch(() => new Response("{}", { headers: { "x-board-seq": "0" } }));
    await expect(client.getBoardWithSeq("b1")).resolves.toMatchObject({
      seq: 0,
    });
  });

  it("builds a cursor query", async () => {
    const { calls } = stubFetch(() => json({ items: [], nextCursor: null }));
    const client = new JanosikClient("http://api.test", "t");
    await client.listComments("c1", "abc");
    expect(calls[0]!.url).toBe(
      "http://api.test/api/v1/cards/c1/comments?cursor=abc",
    );
  });

  it("passes the page limit through", async () => {
    const { calls } = stubFetch(() => json({ items: [], nextCursor: null }));
    const client = new JanosikClient("http://api.test", "t");
    await client.listComments("c1", "abc", 50);
    expect(calls[0]!.url).toBe(
      "http://api.test/api/v1/cards/c1/comments?cursor=abc&limit=50",
    );
  });

  it("throws ApiError with the parsed body on non-2xx", async () => {
    stubFetch(() => json({ conflict: "wip" }, 409));
    const client = new JanosikClient("http://api.test", "t");
    await expect(
      client.command("b1", {
        type: "ADD_CARD",
        newCardId: "c",
        columnId: "col",
        title: "T",
      }),
    ).rejects.toBeInstanceOf(ApiError);
  });
});

describe("JanosikClient.downloadAttachment", () => {
  it("reads the UTF-8 filename from Content-Disposition", async () => {
    stubFetch(
      () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition":
              "attachment; filename*=UTF-8''report%20final.pdf",
          },
        }),
    );
    const client = new JanosikClient("http://api.test", "t");
    const file = await client.downloadAttachment("a1");
    expect(file.fileName).toBe("report final.pdf");
    expect(file.contentType).toBe("application/pdf");
    expect(file.bytes.length).toBe(3);
  });
});

it("keeps diagnostic lookup isolated across boards, sessions, and a refused start", async () => {
  let session = 0;
  let boardProof = "";
  let deniedProof = "";
  const { calls } = stubFetch(({ url, init }) => {
    const headers = init.headers as Record<string, string>;
    const proof = headers[JOURNAL_SESSION_HEADER];
    const path = new URL(url).pathname;
    if (path.endsWith("/denied/agent-sessions")) {
      deniedProof = proof;
      return json({ code: "forbidden" }, 403);
    }
    if (path.endsWith("/agent-sessions") && init.method === "POST") {
      session += 1;
      return json({ id: `session-${session}` });
    }
    if (path.endsWith("/boards/board")) {
      boardProof = proof;
      return json({ id: "board" });
    }
    const code = new URL(url).searchParams.get("requestId");
    const allowed =
      code === "denied-code" ? proof === deniedProof : proof === boardProof;
    return json({
      records: allowed
        ? [{ event: "boards.get", status: code === "denied-code" ? 403 : 200 }]
        : [],
    });
  });
  const key = "jnk_token";
  const client = new JanosikClient("http://api.test", key);
  const signal = new AbortController().signal;
  const found = { records: [{ event: "boards.get", status: 200 }] };
  const empty = { records: [] };
  await client.startSession("board");
  await client.request("/boards/board");
  await expect(client.findOwnLogs("test-code", signal)).resolves.toEqual(found);
  await client.startSession("second");
  await expect(client.findOwnLogs("test-code", signal)).resolves.toEqual(empty);
  await expect(
    client.findOwnLogs("test-code", signal, "board"),
  ).resolves.toEqual(found);
  await expect(client.startSession("denied")).rejects.toMatchObject({
    status: 403,
  });
  await expect(client.findOwnLogs("denied-code", signal)).resolves.toEqual({
    records: [{ event: "boards.get", status: 403 }],
  });
  await client.startSession("board");
  await expect(
    client.findOwnLogs("test-code", signal, "board"),
  ).resolves.toEqual(empty);
  const otherClient = new JanosikClient("http://api.test", key);
  await expect(otherClient.findOwnLogs("test-code", signal)).resolves.toEqual(
    empty,
  );
  expect(calls.every((call) => call.init.redirect === "error")).toBe(true);
});

it("retains the first accepted proof when two reattach calls adopt the same session", async () => {
  const waiters: Array<() => void> = [];
  vi.stubGlobal(
    "fetch",
    () =>
      new Promise<Response>((resolve) => {
        waiters.push(() =>
          resolve(
            json({
              id: "s1",
              boardId: "board",
              endedAt: null,
              status: "active",
              paused: false,
            }),
          ),
        );
      }),
  );
  const client = new JanosikClient("http://api.test", "jnk_token");
  const first = client.reattachSession("board", "s1");
  const next = client.reattachSession("board", "s1");
  waiters[0]();
  await first;
  const proof = client.diagnosticScope().proof;
  waiters[1]();
  await next;
  expect(client.diagnosticScope().proof).toBe(proof);
});

it("attributes resource reads to their board when another board is selected", async () => {
  let timeout = false;
  let contextAttempts = 0;
  const request = stubFetch(({ url }) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/agent-sessions"))
      return json({ id: path.includes("/alpha/") ? "s1" : "s2" });
    if (path.endsWith("/board-context")) {
      if (++contextAttempts === 1)
        throw new DOMException("Test context timeout", "TimeoutError");
      return json({ boardId: "alpha" });
    }
    if (path.endsWith("/content")) return new Response("file");
    if (timeout) throw new DOMException("Test timeout", "TimeoutError");
    return json({ comments: [] });
  });
  const client = new JanosikClient("http://api.test", "jnk_token");
  const connection = client.diagnosticScope().proof;
  await client.startSession("alpha");
  const alphaScope = client.diagnosticScope();
  const alpha = alphaScope.proof;
  await client.startSession("beta");
  const beta = client.diagnosticScope().proof;

  const upstreams: string[] = [];
  const { logger, lines } = createBufferLogger({
    onEntry(_level, _event, { journalOwner }) {
      if (typeof journalOwner === "string") upstreams.push(journalOwner);
    },
  });
  const tracker = new ToolTracker("resource", logger);
  tracker.defaultScope = client.diagnosticScope();
  await toolRequestContext.run(tracker, async () => {
    await client.listComments("card");
    await client.downloadAttachment("attachment");
  });
  // The selected board differs from the resource board. Nested board-context
  // requests appear only in the admin log and never mix the tool's owner.
  expect(contextAttempts).toBe(3);
  expect(lines).toHaveLength(5);
  expect(upstreams).toHaveLength(2);
  expect(upstreams[0]).toBe(upstreams[1]);
  expect(tracker.owner).toBe(upstreams[0]);
  expect(tracker.owner).toBe(alphaScope.owner);
  expect(tracker.owner).not.toBe(tracker.defaultScope.owner);
  for (const [suffix, expected] of [
    ["/cards/card/board-context", connection],
    ["/attachments/attachment/board-context", connection],
    ["/cards/card/comments", alpha],
    ["/attachments/attachment/content", alpha],
  ] as const) {
    const call = request.calls.find(({ url }) => url.endsWith(suffix));
    expect(
      (call?.init.headers as Record<string, string>)[JOURNAL_SESSION_HEADER],
    ).toBe(expected);
    expect(expected).not.toBe(beta);
  }

  timeout = true;
  const failed = new ToolTracker();
  failed.defaultScope = client.diagnosticScope();
  await expect(
    toolRequestContext.run(failed, () => client.listComments("card")),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  expect(failed.owner).toBe(alphaScope.owner);
});

it("keeps cursor continuation on the refused-start proof and filters every page", async () => {
  let deniedProof = "";
  const cursor = "a".repeat(66);
  const rejected = { event: "session.start", status: 403 };
  const { calls } = stubFetch(({ url, init }) => {
    const proof = (init.headers as Record<string, string>)[
      JOURNAL_SESSION_HEADER
    ];
    const request = new URL(url);
    if (request.pathname.endsWith("/denied/agent-sessions")) {
      deniedProof = proof;
      return json({ code: "forbidden" }, 403);
    }
    if (request.pathname.endsWith("/agent-sessions")) return json({ id: "s1" });
    if (proof !== deniedProof) return json({ records: [] });
    const continued = request.searchParams.get("cursor") === cursor;
    return json({
      records: [
        { event: "sensitive.success", status: 200 },
        ...(continued ? [rejected] : []),
      ],
      ...(continued ? {} : { nextCursor: cursor }),
    });
  });
  const client = new JanosikClient("http://api.test", "jnk_token");
  const signal = new AbortController().signal;
  await expect(client.startSession("denied")).rejects.toMatchObject({
    status: 403,
  });
  await client.startSession("board");
  const continuation = "f." + cursor;
  await expect(client.findOwnLogs("denied-code", signal)).resolves.toEqual({
    records: [],
    nextCursor: continuation,
  });
  const before = calls.length;
  await expect(
    client.findOwnLogs("denied-code", signal, "board", continuation),
  ).resolves.toEqual({ records: [] });
  expect(calls).toHaveLength(before);
  await expect(
    client.findOwnLogs("denied-code", signal, undefined, continuation),
  ).resolves.toEqual({
    records: [rejected],
  });
  expect(calls).toHaveLength(before + 1);
});

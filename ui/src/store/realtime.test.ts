import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BoardSseEvent,
  CommandSseEvent,
  PresenceSseEvent,
} from "@janosik/shared";
import { ApiError, api } from "@/api/client";
import {
  BoardRealtime,
  createClientId,
  createRealtimeBridge,
  parseBlock,
  parseEventStream,
  pingPresence,
  touchedEntityIds,
  type RealtimeHost,
} from "@/store/realtime";

/**
 * The realtime transport (TASK-30): SSE parsing, the resume-from-seq
 * reconnect and the fatal-answer stop. The provider-level behaviour (what a
 * foreign command does to the board) is covered in BoardContext.server.
 */

const COMMAND: CommandSseEvent = {
  type: "command",
  seq: 1,
  action: { type: "RENAME_BOARD", title: "New", at: 1 },
  actorId: "user-1",
  touches: [],
};

function frame(event: BoardSseEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function drain(stream: ReadableStream<Uint8Array>) {
  const events: BoardSseEvent[] = [];
  for await (const event of parseEventStream(stream)) events.push(event);
  return events;
}

describe("parseEventStream", () => {
  it("parses frames split mid-JSON and mid-separator", async () => {
    const json = JSON.stringify(COMMAND);
    const events = await drain(
      streamOf([
        `data: ${json.slice(0, 12)}`,
        `${json.slice(12)}\n`,
        `\ndata: ${JSON.stringify({ ...COMMAND, seq: 2 })}\n\n`,
      ]),
    );
    expect(
      events.map((event) => (event.type === "command" ? event.seq : 0)),
    ).toEqual([1, 2]);
  });

  it("ignores comments, keep-alive pings and malformed frames", async () => {
    const events = await drain(
      streamOf([
        ": keep-alive\n\n",
        "data: ping\n\n",
        "data: {not json}\n\n",
        frame(COMMAND),
      ]),
    );
    expect(events).toEqual([COMMAND]);
  });

  it("splits frames on CRLF separators (A10)", async () => {
    const events = await drain(
      streamOf([
        `data: ${JSON.stringify({ ...COMMAND, seq: 1 })}\r\n\r\n`,
        `data: ${JSON.stringify({ ...COMMAND, seq: 2 })}\r\n\r\n`,
      ]),
    );
    expect(
      events.map((event) => (event.type === "command" ? event.seq : 0)),
    ).toEqual([1, 2]);
  });

  it("joins multi-line data and tolerates CRLF", async () => {
    expect(parseBlock('data: {"a":\r\ndata: 1}')).toEqual({ a: 1 });
    expect(parseBlock("data: {not json}")).toBeNull();
    expect(parseBlock(`data: ${JSON.stringify(COMMAND)}`)).toEqual(COMMAND);
    expect(parseBlock("data: ping")).toBeNull();
    expect(parseBlock("event: message")).toBeNull();
  });

  it("aborts on an oversized frame instead of buffering forever", async () => {
    await expect(
      drain(streamOf([`data: ${"x".repeat(1_000_100)}`])),
    ).rejects.toThrow();
  });
});

describe("touchedEntityIds", () => {
  it("strips known touch prefixes down to plain ids", () => {
    expect(
      touchedEntityIds([
        "board:b-1",
        "card:c-1",
        "column:col-1",
        "label:l-1",
        "checklist:ck-1",
        "checklistItem:ck-1-item-2",
      ]),
    ).toEqual(["b-1", "c-1", "col-1", "l-1", "ck-1", "ck-1-item-2"]);
  });

  it("skips unknown prefixes and unlabelled entries", () => {
    expect(touchedEntityIds(["future:thing", "nonsense", ""])).toEqual([]);
  });
});

describe("BoardRealtime", () => {
  it("resumes each connection from the last applied seq", async () => {
    const opens: number[] = [];
    const applied: number[] = [];
    let since = 0;
    let call = 0;
    const realtime = new BoardRealtime({
      open: (_boardId, from) => {
        opens.push(from);
        call += 1;
        return Promise.resolve(
          streamOf([
            frame({ ...COMMAND, seq: call }),
            frame({ ...COMMAND, seq: call + 10 }),
          ]),
        );
      },
      onEvent: (event) => {
        if (event.type !== "command" || event.seq <= since) return;
        since = event.seq;
        applied.push(event.seq);
      },
      getSince: () => since,
      retryDelayMs: () => 0,
    });

    realtime.watch("b-1");
    // First connection: seq 1 + 11 (the stream then ends); second resumes
    // from 11 and delivers 12; third from 12 …
    await vi.waitFor(() => expect(applied.length).toBeGreaterThanOrEqual(4));
    expect(applied.slice(0, 2)).toEqual([1, 11]);
    expect(opens.slice(0, 3)).toEqual([0, 11, 12]);
    realtime.stop();
  });

  it("does not reconnect after a fatal answer", async () => {
    const failure = new ApiError(403, { requestId: "request-403" });
    const open = vi.fn().mockRejectedValue(failure);
    const onFatal = vi.fn();
    const realtime = new BoardRealtime({
      open,
      onEvent: () => undefined,
      getSince: () => 0,
      retryDelayMs: () => 0,
      onFatal,
    });

    realtime.watch("b-1");
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(open).toHaveBeenCalledTimes(1);
    expect(onFatal).toHaveBeenCalledWith("b-1", 403, failure);
    realtime.stop();
  });

  it("wakeNow skips the backoff wait", async () => {
    const open = vi.fn().mockRejectedValue(new ApiError(0, null));
    const realtime = new BoardRealtime({
      open,
      onEvent: () => undefined,
      getSince: () => 0,
      retryDelayMs: () => 60_000,
    });

    realtime.watch("b-1");
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    realtime.wakeNow();
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    realtime.stop();
  });

  it("reconnect() reopens without the backoff (TASK-145)", async () => {
    const opens: string[] = [];
    const realtime = new BoardRealtime({
      open: (boardId) => {
        opens.push(boardId);
        return Promise.resolve(streamOf([]));
      },
      onEvent: () => undefined,
      getSince: () => 0,
      retryDelayMs: () => 60_000,
    });

    realtime.watch("b-1");
    await vi.waitFor(() => expect(opens.length).toBe(1));
    // The stream ended; the loop is now in its 60 s backoff.
    await new Promise((resolve) => setTimeout(resolve, 10));
    realtime.reconnect();
    await vi.waitFor(() => expect(opens.length).toBe(2), { timeout: 1_000 });
    realtime.stop();
  });

  it("aborts a half-open stream and reconnects (TASK-151, C12)", async () => {
    const signals: AbortSignal[] = [];
    const open = vi.fn(
      (_boardId: string, _since: number, signal: AbortSignal) => {
        signals.push(signal);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            // No frames arrive and the connection never reports an error —
            // exactly the half-open state a fetch reader hangs in.
            signal.addEventListener("abort", () =>
              controller.error(new Error("aborted")),
            );
          },
        });
        return Promise.resolve(stream);
      },
    );
    const realtime = new BoardRealtime({
      open,
      onEvent: () => undefined,
      getSince: () => 0,
      retryDelayMs: () => 0,
      stallMs: 20,
    });

    realtime.watch("b-1");
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(signals[0].aborted).toBe(true), {
      timeout: 1_000,
    });
    await vi.waitFor(() => expect(signals.length).toBeGreaterThan(1), {
      timeout: 1_000,
    });
    realtime.stop();
  });

  it("reports connect/disconnect around each stream", async () => {
    const events: string[] = [];
    const realtime = new BoardRealtime({
      open: () => Promise.resolve(streamOf([frame(COMMAND)])),
      onEvent: () => undefined,
      getSince: () => 0,
      retryDelayMs: () => 60_000,
      onConnected: (boardId) => events.push(`up:${boardId}`),
      onDisconnected: (boardId) => events.push(`down:${boardId}`),
    });

    realtime.watch("b-1");
    await vi.waitFor(() => expect(events).toEqual(["up:b-1", "down:b-1"]));
    realtime.stop();
  });

  it("switching boards abandons the old board's stream", async () => {
    const opened: string[] = [];
    const realtime = new BoardRealtime({
      open: (boardId) => {
        opened.push(boardId);
        return Promise.resolve(streamOf([frame(COMMAND)]));
      },
      onEvent: () => undefined,
      getSince: () => 0,
      retryDelayMs: () => 10_000,
    });

    realtime.watch("b-1");
    await vi.waitFor(() => expect(opened).toEqual(["b-1"]));
    realtime.watch("b-2");
    await vi.waitFor(() => expect(opened).toEqual(["b-1", "b-2"]));
    realtime.stop();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(opened).toEqual(["b-1", "b-2"]);
  });

  it("reconnect() is immediate while the stream is still live", async () => {
    const opens: string[] = [];
    const realtime = new BoardRealtime({
      open: (boardId, _since, signal) => {
        opens.push(boardId);
        // A stream that stays open until aborted — the loop is inside
        // `for await`, not in its backoff.
        return Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(controller) {
              signal.addEventListener("abort", () =>
                controller.error(new Error("aborted")),
              );
            },
          }),
        );
      },
      onEvent: () => undefined,
      getSince: () => 0,
      retryDelayMs: () => 60_000,
    });

    realtime.watch("b-1");
    await vi.waitFor(() => expect(opens.length).toBe(1));
    realtime.reconnect();
    // Would take 60 s without the skip-backoff path.
    await vi.waitFor(() => expect(opens.length).toBe(2), { timeout: 1_000 });
    realtime.stop();
  });

  it("mints a new client id on 409 client_id_taken instead of going fatal", async () => {
    let calls = 0;
    const onClientIdTaken = vi.fn();
    const onFatal = vi.fn();
    const realtime = new BoardRealtime({
      open: (_boardId, _since, signal) => {
        calls += 1;
        if (calls === 1) {
          return Promise.reject(new ApiError(409, { code: "client_id_taken" }));
        }
        return Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(controller) {
              signal.addEventListener("abort", () =>
                controller.error(new Error("aborted")),
              );
            },
          }),
        );
      },
      onEvent: () => undefined,
      getSince: () => 0,
      retryDelayMs: () => 0,
      onClientIdTaken,
      onFatal,
    });

    realtime.watch("b-1");
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    expect(onClientIdTaken).toHaveBeenCalledTimes(1);
    expect(onFatal).not.toHaveBeenCalled();
    realtime.stop();
  });
});

describe("presence bridge", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const PRESENCE: PresenceSseEvent = {
    type: "presence",
    op: "sync",
    users: [
      { id: "u-2", displayName: "Boris", avatarColor: null, avatarPath: null },
    ],
  };
  const FOREIGN: CommandSseEvent = {
    type: "command",
    seq: 1,
    action: {
      type: "UPDATE_CARD",
      cardId: "c-1",
      title: "Edited",
      at: 1,
      boardId: "b-1",
    },
    actorId: "u-2",
    touches: ["board:b-1", "card:c-1"],
  };

  function host(): RealtimeHost {
    return {
      getActiveBoardId: () => "b-1",
      getBaseline: () => 0,
      setBaseline: vi.fn(),
      apply: vi.fn(),
      applyIssueKeys: vi.fn(),
      markForeign: vi.fn(),
      applyPresence: vi.fn(),
      flagForeign: vi.fn(),
      isBusy: () => false,
      getUserId: () => "me",
      onMembershipChange: vi.fn(),
      onAccessRevoked: vi.fn(),
      onActivity: vi.fn(),
      onApproval: vi.fn(),
      onAgent: vi.fn(),
      isOwnCommand: () => false,
      refetch: vi.fn(async () => "applied" as const),
      getSyncedAt: () => undefined,
      markSynced: vi.fn(),
    };
  }

  /** TASK-103: a fatal SSE 401 drops the app to login. */
  it("reports a fatal stream 401 through api.onAuthLost", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    const lost = vi.fn();
    api.onAuthLost = lost;
    api.setAccessToken("stale");

    const bridge = createRealtimeBridge(host());
    bridge.watch("b-1");

    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
    bridge.dispose();
    api.onAuthLost = null;
    api.clearAccessToken();
  });

  it("routes rosters, flags foreign changes and heartbeats the tab", async () => {
    const pings: { clientId: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/presence")) {
          pings.push(JSON.parse(String(init?.body)) as { clientId: string });
          return new Response(null, { status: 204 });
        }
        return new Response(streamOf([frame(PRESENCE), frame(FOREIGN)]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );

    const bridgeHost = host();
    const bridge = createRealtimeBridge(bridgeHost);
    bridge.watch("b-1");

    await vi.waitFor(() =>
      expect(bridgeHost.applyPresence).toHaveBeenCalledWith("b-1", PRESENCE),
    );
    expect(bridgeHost.apply).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "UPDATE_CARD",
        boardId: "b-1",
        actorId: "u-2",
      }),
    );
    expect(bridgeHost.markForeign).toHaveBeenCalledWith("b-1", ["b-1", "c-1"]);
    expect(bridgeHost.flagForeign).toHaveBeenCalledWith("b-1", "u-2", [
      "b-1",
      "c-1",
    ]);
    expect(bridgeHost.setBaseline).toHaveBeenCalledWith("b-1", 1);

    // The connect handshake starts the heartbeat with a stable client id.
    await vi.waitFor(() => expect(pings.length).toBeGreaterThan(0));
    expect(pings[0].clientId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

    bridge.dispose();
  });

  it("forwards membership changes and drops only the removed user's board", async () => {
    const revoked = (userId: string): string =>
      `data: ${JSON.stringify({ type: "membership", boardId: "b-1", userId, change: "removed" })}\n\n`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/presence")) {
          return new Response(null, { status: 204 });
        }
        // An open stream: the frames land once, the connection stays.
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(revoked("u-2")));
            controller.enqueue(encoder.encode(revoked("me")));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );

    const bridgeHost = host();
    const bridge = createRealtimeBridge(bridgeHost);
    bridge.watch("b-1");

    await vi.waitFor(() =>
      expect(bridgeHost.onMembershipChange).toHaveBeenCalledWith(
        "b-1",
        "me",
        "removed",
      ),
    );
    // Someone else's removal is a directory change, not ours to act on —
    // and the stream stops after our own frame instead of reconnecting.
    expect(bridgeHost.onMembershipChange).toHaveBeenCalledWith(
      "b-1",
      "u-2",
      "removed",
    );
    expect(bridgeHost.onMembershipChange).toHaveBeenCalledTimes(2);
    expect(bridgeHost.onAccessRevoked).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("hands activity frames to the listeners, outside the seq machinery", async () => {
    const activity: BoardSseEvent = {
      type: "activity",
      id: "act-1",
      boardId: "b-1",
      cardId: "c-1",
      actorId: "u-2",
      at: 5,
      kind: "comment_added",
      detail: "cm-1",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/presence")) {
          return new Response(null, { status: 204 });
        }
        return new Response(streamOf([frame(activity)]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );

    const bridgeHost = host();
    const bridge = createRealtimeBridge(bridgeHost);
    bridge.watch("b-1");

    await vi.waitFor(() =>
      expect(bridgeHost.onActivity).toHaveBeenCalledWith(activity),
    );
    // Activity is not a command: no reducer apply, no baseline movement.
    expect(bridgeHost.apply).not.toHaveBeenCalled();
    expect(bridgeHost.setBaseline).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("forwards approval and agent frames without touching the command seq", async () => {
    const approval: BoardSseEvent = {
      type: "approval",
      approvalId: "a-1",
      status: "approved",
      cardId: "c-1",
      at: 5,
    };
    const agent: BoardSseEvent = {
      type: "agent",
      op: "paused",
      scope: "board",
      at: 6,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/presence")) {
          return new Response(null, { status: 204 });
        }
        return new Response(streamOf([frame(approval), frame(agent)]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );

    const bridgeHost = host();
    const bridge = createRealtimeBridge(bridgeHost);
    bridge.watch("b-1");

    await vi.waitFor(() =>
      expect(bridgeHost.onApproval).toHaveBeenCalledWith("b-1", approval),
    );
    expect(bridgeHost.onAgent).toHaveBeenCalledWith("b-1", agent);
    expect(bridgeHost.apply).not.toHaveBeenCalled();
    expect(bridgeHost.setBaseline).not.toHaveBeenCalled();
    bridge.dispose();
  });
});

describe("createRealtimeBridge own-echo and resync (U-1, U-7)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function command(
    seq: number,
    commandId: string | undefined,
    actorId = "me",
  ): CommandSseEvent {
    return {
      type: "command",
      seq,
      action: {
        type: "RENAME_BOARD",
        title: `t${seq}`,
        at: seq,
        boardId: "b-1",
      },
      actorId,
      ...(commandId === undefined ? {} : { commandId }),
      touches: ["board:b-1"],
    };
  }

  function serve(events: BoardSseEvent[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/presence")) {
          return new Response(null, { status: 204 });
        }
        const encoder = new TextEncoder();
        // Stays open: the frames land once, no reconnect replays them.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const event of events) {
              controller.enqueue(encoder.encode(frame(event)));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );
  }

  function makeHost(sent: string[] = []) {
    const baseline = new Map<string, number>();
    const host: RealtimeHost = {
      getActiveBoardId: () => "b-1",
      getBaseline: (id) => baseline.get(id) ?? 0,
      setBaseline: (id, seq) =>
        baseline.set(id, Math.max(baseline.get(id) ?? 0, seq)),
      apply: vi.fn(),
      applyIssueKeys: vi.fn(),
      markForeign: vi.fn(),
      applyPresence: vi.fn(),
      flagForeign: vi.fn(),
      isBusy: () => false,
      getUserId: () => "me",
      onMembershipChange: vi.fn(),
      onAccessRevoked: vi.fn(),
      onActivity: vi.fn(),
      onApproval: vi.fn(),
      onAgent: vi.fn(),
      isOwnCommand: (_board, id) => sent.includes(id),
      refetch: vi.fn(async () => {
        baseline.set("b-1", 10);
        return "applied" as const;
      }),
      getSyncedAt: () => undefined,
      markSynced: vi.fn(),
    };
    return { host, baseline };
  }

  it("tells own echoes from same-actor commands by commandId", async () => {
    serve([command(1, "agent-key"), command(2, "mine")]);
    const { host, baseline } = makeHost(["mine"]);
    const bridge = createRealtimeBridge(host);
    bridge.watch("b-1");

    await vi.waitFor(() => expect(baseline.get("b-1")).toBe(2));
    // The agent on the user's own key is applied; our echo is not.
    expect(host.apply).toHaveBeenCalledTimes(1);
    expect(host.apply).toHaveBeenCalledWith(
      expect.objectContaining({ title: "t1", actorId: "me" }),
    );
    bridge.dispose();
  });

  it("fills server-assigned issue keys after applying a foreign command", async () => {
    serve([
      {
        ...command(1, "agent-key"),
        issueKeys: { "c-1": "JC-001" },
      },
    ]);
    const { host, baseline } = makeHost();
    const bridge = createRealtimeBridge(host);
    bridge.watch("b-1");

    await vi.waitFor(() => expect(baseline.get("b-1")).toBe(1));
    expect(host.applyIssueKeys).toHaveBeenCalledWith("b-1", {
      "c-1": "JC-001",
    });
    bridge.dispose();
  });

  it("re-reads the board instead of applying a foreign event ordered before our settled command", async () => {
    serve([command(3, "agent-key")]);
    const { host } = makeHost(["mine"]);
    const bridge = createRealtimeBridge(host);
    // Our own command was acknowledged as seq 5 before its stream caught up.
    bridge.settled("b-1", 5);
    bridge.watch("b-1");

    await vi.waitFor(() => expect(host.refetch).toHaveBeenCalledWith("b-1"));
    // Covered by the snapshot (seq 10): never applied out of order.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.apply).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("refetches the active board on a resync frame", async () => {
    serve([{ type: "resync" }]);
    const { host } = makeHost();
    const bridge = createRealtimeBridge(host);
    bridge.watch("b-1");
    await vi.waitFor(() => expect(host.refetch).toHaveBeenCalledWith("b-1"));
    bridge.dispose();
  });

  it("falls back to the actor/seq heuristic when the server sends no commandId", async () => {
    serve([command(4, undefined)]);
    const { host, baseline } = makeHost();
    const bridge = createRealtimeBridge(host);
    bridge.settled("b-1", 4);
    bridge.watch("b-1");
    await vi.waitFor(() => expect(baseline.get("b-1")).toBe(4));
    expect(host.apply).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("reads a long-idle board as a snapshot before opening its stream (U-9)", async () => {
    serve([]);
    const { host } = makeHost();
    host.getSyncedAt = () => Date.now() - 60 * 60_000;
    const bridge = createRealtimeBridge(host);
    bridge.watch("b-1");
    await vi.waitFor(() =>
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining("/boards/b-1/events?since=10"),
        expect.anything(),
      ),
    );
    expect(host.refetch).toHaveBeenCalledTimes(1);
    bridge.dispose();
  });
});

describe("pingPresence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    api.clearAccessToken();
  });

  it("posts the client id and retries once through a refresh on 401", async () => {
    const calls: { method: string; url: string; auth: string | undefined }[] =
      [];
    let presenceCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          method: init?.method ?? "GET",
          url,
          auth: (init?.headers as Record<string, string> | undefined)
            ?.Authorization,
        });
        if (url.endsWith("/auth/refresh")) {
          return new Response(
            JSON.stringify({
              user: { id: "u-1", email: "a@b.c", displayName: "A" },
              accessToken: "token-1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        presenceCalls += 1;
        return new Response(null, { status: presenceCalls === 1 ? 401 : 204 });
      }),
    );
    api.clearAccessToken();

    await pingPresence("b-1", "client-12345678");
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST", "POST"]);
    expect(calls[0].url).toBe("/api/v1/boards/b-1/presence");
    expect(calls[1].url).toBe("/api/v1/auth/refresh");
    // The retry carries the refreshed token.
    expect(calls[2].auth).toBe("Bearer token-1");
  });
});

describe("createClientId", () => {
  it("mints url-safe ids", () => {
    const id = createClientId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(createClientId()).not.toBe(id);
  });
});

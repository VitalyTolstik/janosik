import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { api } from "@/api/client";
import { bindSession } from "@/desktop/transport";
import { createRealtimeBridge, type RealtimeHost } from "./realtime";

vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
});
vi.mock("@/utils/client-transport", () => import("@/desktop/transport"));

afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const session = { port: 3848, accessToken: "a".repeat(43) } as const;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function feed(headers: Record<string, string> = {}) {
  let reader!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      reader = controller;
    },
    cancel,
  });
  return {
    response: new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "X-Board-Seq": "7",
        "X-Janosik-Aggregate-Revision": "123",
        ...headers,
      },
    }),
    cancel,
    send: (event: unknown) =>
      reader.enqueue(
        new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"),
      ),
    end: () => reader.close(),
  };
}

function command(seq: number, boardId = "b") {
  return {
    type: "command",
    actorId: "owner",
    actorType: "agent",
    commandId: "agent-" + seq,
    action: { type: "RENAME_BOARD", boardId, title: "title " + seq, at: seq },
    seq,
    touches: ["board:" + boardId],
  };
}

function setup() {
  vi.useFakeTimers();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  const state = { board: "b", busy: false, seq: 7 };
  const host = {
    getActiveBoardId: () => state.board,
    getBaseline: () => state.seq,
    setBaseline: (_id, seq) => {
      state.seq = seq;
    },
    getUserId: () => "owner",
    apply: vi.fn(),
    applyIssueKeys: vi.fn(),
    applyPresence: vi.fn(),
    onMembershipChange: vi.fn(),
    onAccessRevoked: vi.fn(),
    onConnectionStatus: vi.fn(),
    markForeign: vi.fn(),
    flagForeign: vi.fn(),
    isBusy: () => state.busy,
    isOwnCommand: (_id, key) => key === "own",
    getSyncedAt: () => undefined,
    markSynced: vi.fn(),
    refetch: vi.fn<RealtimeHost["refetch"]>().mockResolvedValue("applied"),
    onActivity: vi.fn(),
    onReconnect: vi.fn(),
    onStreamOpen: vi.fn(),
  } satisfies RealtimeHost;
  const bridge = createRealtimeBridge(host);
  onTestFinished(() => {
    bridge.dispose();
    close();
  });
  return { bridge, host, request, state, close };
}

it("uses the bound offline stream without presence, membership or duplicate actor echoes", async () => {
  const { request, bridge, host, state } = setup();
  const stream = feed();
  request.mockResolvedValueOnce(stream.response);
  bridge.watch("b");
  bridge.watch("b");
  await tick();
  expect(host.onStreamOpen).toHaveBeenCalledWith("b", 7, 123);
  const [url, init] = request.mock.calls[0];
  expect(url).toMatch(
    /^http:\/\/127\.0\.0\.1:3848\/api\/v1\/boards\/b\/events\?since=7&client=[\w-]+&presence=0$/,
  );
  expect(init?.credentials).toBe("omit");
  expect(new Headers(init?.headers).get("Authorization")).toBe(
    "Bearer " + session.accessToken,
  );
  stream.send({ type: "presence", op: "sync", users: [] });
  stream.send({
    type: "membership",
    boardId: "b",
    change: "removed",
    userId: "owner",
  });
  stream.send({ type: "activity", boardId: "other" });
  stream.send(command(9, "other"));
  stream.send(command(11));
  stream.send(command(11));
  stream.send({ ...command(13), commandId: "own" });
  stream.send({ ...command(16), touches: [] });
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(45_000);
  expect(request).toHaveBeenCalledOnce();
  expect(host.apply).toHaveBeenCalledOnce();
  expect(host.apply).toHaveBeenCalledWith(
    expect.objectContaining({ title: "title 11" }),
  );
  expect(host.onMembershipChange).not.toHaveBeenCalled();
  expect(host.applyPresence).not.toHaveBeenCalled();
  expect(host.onActivity).not.toHaveBeenCalled();
  expect(host.refetch).not.toHaveBeenCalled();
  expect(state.seq).toBe(16);
  bridge.dispose();
  expect(init?.signal?.aborted).toBe(true);
  expect(stream.cancel).toHaveBeenCalledOnce();
});

it("resumes at the applied cursor and discards overlapping replay only after the snapshot", async () => {
  const { request, bridge, host, state } = setup();
  const first = feed();
  const second = feed();
  request
    .mockResolvedValueOnce(first.response)
    .mockResolvedValueOnce(second.response);
  const read = deferred<"applied">();
  host.refetch.mockReturnValue(read.promise);
  bridge.watch("b");
  first.send(command(11));
  first.end();
  await tick(1_000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(String(request.mock.calls[1][0])).toContain("?since=11&");
  second.send(command(15));
  second.send(command(22));
  second.send(command(22));
  await tick();
  expect(host.apply).toHaveBeenCalledOnce();
  expect(host.refetch).toHaveBeenCalledOnce();
  expect(host.onStreamOpen).toHaveBeenCalledOnce();
  expect(host.onReconnect).toHaveBeenCalledOnce();
  state.seq = 15;
  read.resolve("applied");
  await tick();
  expect(host.apply).toHaveBeenCalledTimes(2);
  expect(host.apply).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "title 22" }),
  );
  expect(state.seq).toBe(22);
});

it("waits for pending writes and a successful snapshot before retrying an invalid cursor", async () => {
  const { request, bridge, host, state } = setup();
  const initial = feed({ "X-Delta-Resync": "1" });
  const recovered = feed({
    "X-Board-Seq": "55",
    "X-Janosik-Aggregate-Revision": "201",
  });
  request
    .mockResolvedValueOnce(initial.response)
    .mockResolvedValueOnce(recovered.response);
  state.busy = true;
  host.refetch
    .mockResolvedValueOnce("failed")
    .mockImplementationOnce(async () => {
      state.seq = 54;
      return "applied";
    });
  bridge.watch("b");
  initial.send({ type: "resync" });
  await tick(5_000);
  expect(initial.cancel).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  expect(host.refetch).not.toHaveBeenCalled();
  expect(host.onStreamOpen).not.toHaveBeenCalled();
  state.busy = false;
  bridge.settled("b", 41);
  await tick();
  expect(request).toHaveBeenCalledOnce();
  await tick(1_000);
  expect(host.refetch).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(2);
  expect(String(request.mock.calls[1][0])).toContain("?since=54&");
  expect(host.onStreamOpen).toHaveBeenCalledWith("b", 55, 201);
  expect(host.onReconnect).toHaveBeenCalledOnce();
});

it("abandons a late response when switching away and back to the same board", async () => {
  const { request, bridge, host, state } = setup();
  const delayed = deferred<Response>();
  const old = feed();
  const fresh = feed({ "X-Board-Seq": "9007199254740992" });
  request
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(feed().response)
    .mockResolvedValueOnce(fresh.response);
  bridge.watch("b");
  state.board = "other";
  bridge.watch(state.board);
  state.board = "b";
  bridge.watch(state.board);
  delayed.resolve(old.response);
  fresh.send(command(24));
  await tick(5_000);
  expect(old.cancel).toHaveBeenCalledOnce();
  expect(host.onStreamOpen).not.toHaveBeenCalled();
  expect(host.apply).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(3);
});

it("stops on an invalid loopback bearer without a browser session refresh", async () => {
  const { request, bridge } = setup();
  const refresh = vi.spyOn(api, "refreshSession");
  request.mockResolvedValue(new Response(null, { status: 401 }));
  bridge.watch("b");
  await tick(60_000);
  expect(request).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
});

it("cancels the reader when the local session ends even if fetch ignores abort", async () => {
  const { request, bridge, close } = setup();
  const stream = feed();
  request.mockResolvedValueOnce(stream.response);
  bridge.watch("b");
  await tick();
  close();
  await tick(120_000);
  expect(stream.cancel).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

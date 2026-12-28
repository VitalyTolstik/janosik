import { afterEach, describe, expect, it, vi } from "vitest";

import type { BoardAction, CommandResponse } from "@janosik/shared";
import { ApiClient, ApiError } from "@/api/client";
import { LocalTransport } from "@/utils/transport-readiness";
import {
  SENT_IDS_PER_BOARD,
  ServerSync,
  classify,
  textEntityKey,
} from "@/store/server-sync";

function renameColumn(commandId: string): BoardAction {
  return {
    type: "RENAME_COLUMN",
    columnId: "col-1",
    title: "X",
    at: 1,
    commandId,
  };
}

function moveCard(commandId: string): BoardAction {
  return {
    type: "MOVE_CARD",
    cardId: "c-1",
    fromColumnId: "col-1",
    fromIndex: 0,
    toColumnId: "col-2",
    toIndex: 0,
    at: 2,
    commandId,
  };
}

function quietEdit(commandId: string, title: string): BoardAction {
  return {
    type: "UPDATE_CARD",
    cardId: "c-1",
    title,
    quiet: true,
    at: 3,
    commandId,
  };
}

const okResponse = (): CommandResponse => ({ seq: 1, versions: {} });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ServerSync", () => {
  it("preserves storage-pressure refusals without retrying the command", async () => {
    const send = vi
      .fn()
      .mockRejectedValue(new ApiError(409, { code: "storage_pressure" }));
    const sync = new ServerSync({ send });
    await expect(sync.enqueue("b-1", renameColumn("test"))).resolves.toEqual({
      ok: false,
      failure: { kind: "storage_pressure" },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("reports quota details without resending a retryable 429", async () => {
    const quota = {
      version: 1,
      metric: "writes",
      unit: "changes/person/min",
      scope: "account",
      used: 30,
      limit: 30,
      remaining: 0,
    };
    const error = new ApiError(429, {
      code: "quota_exceeded",
      retryable: true,
      details: { quota: { ...quota, extra: "private" } },
    });
    expect(error.quota).toEqual(quota);
    const send = vi.fn().mockRejectedValue(error);
    const sync = new ServerSync({ send });
    await expect(sync.enqueue("b-1", renameColumn("cd-1"))).resolves.toEqual({
      ok: false,
      failure: { kind: "rejected", status: 429, quota },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(classify(new ApiError(429, { retryable: true }))).toEqual({
      kind: "busy",
    });
  });

  it("does not resend after a quota refusal with an unreadable body", async () => {
    const fetchImpl = vi.fn(async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new Error("truncated"));
        },
      });
      return new Response(body, {
        status: 429,
        headers: { "X-Janosik-Quota": "1" },
      });
    });
    const client = new ApiClient({ fetchImpl });
    const sync = new ServerSync({
      send: (id, request) => client.sendCommand(id, request),
    });
    await expect(sync.enqueue("b-1", renameColumn("cd-1"))).resolves.toEqual({
      ok: false,
      failure: { kind: "rejected", status: 429 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("treats a retryable 409 as busy, not as a rejected command", () => {
    expect(
      classify(
        new ApiError(409, {
          code: "card_keys_backfilling",
          retryable: true,
        }),
      ),
    ).toEqual({ kind: "busy" });
    expect(
      classify(new ApiError(409, { code: "id_conflict", retryable: false })),
    ).toMatchObject({ kind: "rejected", status: 409 });
  });

  it("sends commands of one board strictly in dispatch order", async () => {
    const sent: string[] = [];
    const control: { release: (() => void) | null } = { release: null };
    const sync = new ServerSync({
      send: async (_boardId, request) => {
        sent.push(request.action.type);
        if (sent.length === 1) {
          await new Promise<void>((resolve) => {
            control.release = resolve;
          });
        }
        return okResponse();
      },
    });

    const first = sync.enqueue("b-1", renameColumn("cd-1"));
    const second = sync.enqueue("b-1", moveCard("cd-2"));
    await vi.waitFor(() => expect(sent).toEqual(["RENAME_COLUMN"]));

    control.release?.();
    const [one, two] = await Promise.all([first, second]);
    expect(one.ok).toBe(true);
    expect(two.ok).toBe(true);
    expect(sent).toEqual(["RENAME_COLUMN", "MOVE_CARD"]);
  });

  it.each(["lost", "pending"])(
    "settles a pagehide batch when the head's original response is %s",
    async (original) => {
      let rejectHead!: (error: ApiError) => void;
      const send = vi.fn(
        () =>
          new Promise<CommandResponse>((_, reject) => {
            rejectHead = reject;
          }),
      );
      const sendOnPageHide = vi.fn().mockResolvedValue({
        results: [
          { seq: 1, versions: {} },
          { seq: 2, versions: {} },
        ],
      });
      const sync = new ServerSync({ send, sendOnPageHide });
      const head = sync.enqueue("b-1", renameColumn("first"));
      const tail = sync.enqueue("b-1", moveCard("second"), { "card:c-1": 1 });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());

      sync.flushOnPageHide();
      sync.flushOnPageHide();
      expect(sendOnPageHide).toHaveBeenCalledExactlyOnceWith("b-1", [
        { commandId: "first", action: renameColumn("first") },
        {
          commandId: "second",
          action: moveCard("second"),
          ifMatchVersions: { "card:c-1": 1 },
        },
      ]);
      expect(sync.wasSent("b-1", "second")).toBe(true);
      if (original === "lost") rejectHead(new ApiError(0, null));
      await expect(Promise.all([head, tail])).resolves.toEqual([
        { ok: true, seq: 1, versions: {} },
        { ok: true, seq: 2, versions: {} },
      ]);
      expect(send).toHaveBeenCalledOnce();
      expect(sync.hasPending).toBe(false);
      if (original === "pending") rejectHead(new ApiError(0, null));
    },
  );

  it("resumes the ordinary FIFO if the pagehide batch is refused", async () => {
    let releaseHead!: (response: CommandResponse) => void;
    const send = vi
      .fn()
      .mockResolvedValue(okResponse())
      .mockImplementationOnce(
        () =>
          new Promise<CommandResponse>((resolve) => {
            releaseHead = resolve;
          }),
      );
    const sendOnPageHide = vi.fn().mockRejectedValue(new ApiError(409, null));
    const sync = new ServerSync({ send, sendOnPageHide });
    const head = sync.enqueue("b-1", renameColumn("first"));
    const tail = sync.enqueue("b-1", moveCard("second"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());

    sync.flushOnPageHide();
    expect(sendOnPageHide).toHaveBeenCalledOnce();
    releaseHead(okResponse());
    await expect(Promise.all([head, tail])).resolves.toEqual([
      { ok: true, ...okResponse() },
      { ok: true, ...okResponse() },
    ]);
    expect(send.mock.calls.map(([, request]) => request.commandId)).toEqual([
      "first",
      "second",
    ]);
  });

  it("does not hand off commands across an unresolved prerequisite", async () => {
    const send = vi.fn().mockResolvedValue(okResponse());
    const sendOnPageHide = vi.fn();
    const shouldSend = vi.fn(() => false);
    const sync = new ServerSync({ send, sendOnPageHide });
    const dependent = sync.enqueue(
      "b-1",
      renameColumn("dependent"),
      undefined,
      shouldSend,
    );
    const tail = sync.enqueue("b-1", moveCard("tail"));

    sync.flushOnPageHide();
    expect(sendOnPageHide).not.toHaveBeenCalled();
    expect(shouldSend).not.toHaveBeenCalled();
    await expect(dependent).resolves.toMatchObject({
      failure: { kind: "skipped" },
    });
    await expect(tail).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledExactlyOnceWith("b-1", {
      commandId: "tail",
      action: moveCard("tail"),
    });
  });

  it("passes server-assigned issue keys through with a successful outcome", async () => {
    const sync = new ServerSync({
      send: async () => ({
        seq: 1,
        versions: {},
        issueKeys: { "card-1": "JC-001" },
      }),
    });
    await expect(sync.enqueue("b-1", renameColumn("cd-1"))).resolves.toEqual({
      ok: true,
      seq: 1,
      versions: {},
      issueKeys: { "card-1": "JC-001" },
    });
  });

  it("reserves the dependent command's queue position and skips it without a send failure", async () => {
    let resolveGuard!: (allowed: boolean) => void;
    const guard = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveGuard = resolve;
        }),
    );
    const sent: string[] = [];
    const sync = new ServerSync({
      send: async (_boardId, request) => {
        sent.push(request.commandId);
        return okResponse();
      },
    });

    const first = sync.enqueue("b-1", renameColumn("first"));
    const dependent = sync.enqueue(
      "b-1",
      moveCard("dependent"),
      undefined,
      guard,
    );
    const later = sync.enqueue("b-1", moveCard("later"));
    const otherBoard = sync.enqueue("b-2", renameColumn("other-board"));
    expect(guard).not.toHaveBeenCalled();
    await Promise.all([first, otherBoard]);
    await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(1));
    expect(sent).toEqual(["first", "other-board"]);

    resolveGuard(false);
    await expect(dependent).resolves.toEqual({
      ok: false,
      failure: { kind: "skipped" },
    });
    await expect(later).resolves.toMatchObject({ ok: true });
    expect(sent).toEqual(["first", "other-board", "later"]);
    expect(sync.wasSent("b-1", "dependent")).toBe(false);
    expect(sync.failureCount).toBe(0);
  });

  it("coalesces quiet edits per card and sends only the newest", async () => {
    vi.useFakeTimers();
    const requests: Array<string | undefined> = [];
    const sync = new ServerSync({
      send: async (_boardId, request) => {
        requests.push((request.action as { title?: string }).title);
        return okResponse();
      },
    });

    const pending = Promise.all([
      sync.enqueue("b-1", quietEdit("cd-1", "a")),
      sync.enqueue("b-1", quietEdit("cd-2", "ab")),
      sync.enqueue("b-1", quietEdit("cd-3", "abc")),
    ]);
    expect(requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(400);
    expect(requests).toEqual(["abc"]);
    // The superseded patches resolve as success — the user's text is not
    // lost, only coalesced into the patch that goes out.
    const results = await pending;
    expect(results.every((outcome) => outcome.ok)).toBe(true);
  });

  it("merges coalesced quiet patches by field (C2)", async () => {
    vi.useFakeTimers();
    const sent: Array<Record<string, unknown>> = [];
    const sync = new ServerSync({
      send: async (_boardId, request) => {
        sent.push(request.action as unknown as Record<string, unknown>);
        return okResponse();
      },
    });

    const pending = Promise.all([
      sync.enqueue("b-1", {
        type: "UPDATE_CARD",
        cardId: "c-1",
        description: "Mine",
        quiet: true,
        at: 1,
        commandId: "cd-desc",
      }),
      sync.enqueue("b-1", {
        type: "UPDATE_CARD",
        cardId: "c-1",
        title: "New title",
        quiet: true,
        at: 2,
        commandId: "cd-title",
      }),
    ]);
    await vi.advanceTimersByTimeAsync(400);

    expect(sent).toHaveLength(1);
    // Both fields survive; the newest identity/clock fields win.
    expect(sent[0]).toMatchObject({
      title: "New title",
      description: "Mine",
      commandId: "cd-title",
      at: 2,
    });
    expect((await pending).every((outcome) => outcome.ok)).toBe(true);
  });

  it("reports a failed coalesced send to every merged waiter", async () => {
    vi.useFakeTimers();
    const sync = new ServerSync({
      send: async () => {
        throw new ApiError(0, null);
      },
    });

    const pending = Promise.all([
      sync.enqueue("b-1", quietEdit("cd-1", "a")),
      sync.enqueue("b-1", quietEdit("cd-2", "ab")),
    ]);
    await vi.advanceTimersByTimeAsync(400);
    const results = await pending;
    expect(
      results.every(
        (outcome) => !outcome.ok && outcome.failure.kind === "offline",
      ),
    ).toBe(true);
  });

  it("flushes a pending quiet edit before the next command of that board", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const sync = new ServerSync({
      send: async (_boardId, request) => {
        sent.push(request.action.type);
        return okResponse();
      },
    });

    void sync.enqueue("b-1", quietEdit("cd-1", "typed"));
    void sync.enqueue("b-1", moveCard("cd-2"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["UPDATE_CARD", "MOVE_CARD"]);
  });

  it("does not mix boards: quiet edits of one board wait their window", async () => {
    vi.useFakeTimers();
    const sent: Array<{ boardId: string; type: string }> = [];
    const sync = new ServerSync({
      send: async (boardId, request) => {
        sent.push({ boardId, type: request.action.type });
        return okResponse();
      },
    });

    void sync.enqueue("b-1", quietEdit("cd-1", "typed"));
    void sync.enqueue("b-2", renameColumn("cd-2"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ boardId: "b-2", type: "RENAME_COLUMN" }]);
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toEqual([
      { boardId: "b-2", type: "RENAME_COLUMN" },
      { boardId: "b-1", type: "UPDATE_CARD" },
    ]);
  });

  it("classifies server and network failures", async () => {
    const cases: Array<[unknown, string]> = [
      [new ApiError(0, null), "offline"],
      [new ApiError(409, { conflict: "wip" }), "wip"],
      [new ApiError(409, { conflict: "version" }), "version"],
      [new ApiError(503, { code: "board_write_timeout" }), "busy"],
      [new ApiError(503, { retryable: true }), "busy"],
      [new ApiError(429, { code: "rate_limited", retryable: true }), "busy"],
      [
        new ApiError(409, {
          code: "idempotency_in_progress",
          retryable: true,
        }),
        "busy",
      ],
      [new ApiError(429, { message: "Too Many Requests" }), "rejected"],
      [
        new ApiError(409, { code: "probe_declined", retryable: false }),
        "rejected",
      ],
      [new ApiError(503, { message: "Service Unavailable" }), "rejected"],
      [new ApiError(400, { field: "action.title" }), "rejected"],
      [new Error("boom"), "rejected"],
    ];
    for (const [error, kind] of cases) {
      const sync = new ServerSync({
        send: async () => {
          throw error;
        },
      });
      const outcome = await sync.enqueue("b-1", renameColumn("cd-1"));
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.failure.kind).toBe(kind);
        if (
          outcome.failure.kind === "rejected" &&
          error instanceof ApiError &&
          error.status === 400
        ) {
          expect(outcome.failure.field).toBe("action.title");
        }
      }
    }
  });

  it.each([
    ["regular", renameColumn("regular"), undefined],
    ["quiet", quietEdit("quiet", "typed"), undefined],
    ["conditional", renameColumn("conditional"), async () => true],
  ] as const)(
    "sends a %s command once to a ready local API without internet",
    async (commandId, action, shouldSend) => {
      vi.stubGlobal("navigator", { onLine: false });
      const localTransport = new LocalTransport();
      localTransport.setReady(true);
      const send = vi.fn(async () => okResponse());
      const sync = new ServerSync({ send, localTransport });
      const pending = sync.enqueue("b-1", action, undefined, shouldSend);
      sync.flush();
      await expect(pending).resolves.toEqual({ ok: true, ...okResponse() });
      expect(send).toHaveBeenCalledExactlyOnceWith("b-1", {
        action,
        commandId,
      });
      expect(sync.failureCount).toBe(0);
    },
  );

  it("waits for the local API before replaying a lost response with the same key", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { onLine: false });
    const localTransport = new LocalTransport();
    localTransport.setReady(true);
    const send = vi
      .fn(async () => okResponse())
      .mockImplementationOnce(async () => {
        localTransport.setReady(false);
        throw new ApiError(0, null);
      });
    const sync = new ServerSync({ send, localTransport });
    const pending = sync.enqueue("b-1", renameColumn("lost"));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    localTransport.setReady(true);
    await expect(pending).resolves.toEqual({ ok: true, ...okResponse() });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  });

  it("keeps two edits in FIFO order until the disconnected board reconnects", async () => {
    vi.useFakeTimers();
    const localTransport = new LocalTransport();
    localTransport.setReady(true);
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(0, null))
      .mockRejectedValueOnce(new ApiError(0, null))
      .mockResolvedValue(okResponse());
    const sync = new ServerSync({ send, localTransport });
    sync.setStreamConnected("b", true);
    const action = renameColumn("first");
    const versions = { "column:col-1": 3 };
    const first = sync.enqueue("b", action, versions);
    const next = sync.enqueue("b", moveCard("second"));
    // The failed POST can arrive before the SSE disconnect notification.
    await vi.advanceTimersByTimeAsync(30);
    expect(send).toHaveBeenCalledOnce();
    sync.setStreamConnected("b", false);
    await vi.advanceTimersByTimeAsync(50);
    sync.setStreamConnected("other", true);
    sync.setStreamConnected("b", false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(sync.isBusy("b")).toBe(true);
    expect(sync.wasSent("b", "second")).toBe(false);
    sync.setStreamConnected("b", true);
    await expect(Promise.all([first, next])).resolves.toEqual([
      { ok: true, ...okResponse() },
      { ok: true, ...okResponse() },
    ]);
    const original = [
      "b",
      { commandId: "first", action, ifMatchVersions: versions },
    ];
    expect(send.mock.calls).toEqual([
      original,
      original,
      original,
      ["b", { commandId: "second", action: moveCard("second") }],
    ]);
    expect(sync.failureCount).toBe(0);
    expect(sync.isBusy("b")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])(
    "releases the queue at the deadline and retries only while bound=%s",
    async (bound) => {
      vi.useFakeTimers();
      const localTransport = new LocalTransport();
      localTransport.setReady(true);
      const send = vi.fn().mockRejectedValue(new ApiError(0, null));
      const sync = new ServerSync({ send, localTransport });
      sync.setStreamConnected("b", false);
      const result = sync.enqueue("b", renameColumn("lost"));
      await vi.advanceTimersByTimeAsync(80 + 2_999);
      expect(send).toHaveBeenCalledTimes(2);
      expect(sync.isBusy("b")).toBe(true);
      localTransport.setReady(bound);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toEqual({
        ok: false,
        failure: { kind: "offline" },
        uncertainCommandId: "lost",
      });
      sync.setStreamConnected("b", true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(send).toHaveBeenCalledTimes(bound ? 3 : 2);
      expect(sync.failureCount).toBe(1);
      expect(sync.isBusy("b")).toBe(false);
    },
  );

  it.each([30, 500])(
    "cancels the old session's retry and queued tail on dispose at %i ms",
    async (elapsed) => {
      vi.useFakeTimers();
      const localTransport = new LocalTransport();
      localTransport.setReady(true);
      const send = vi.fn().mockRejectedValue(new ApiError(0, null));
      const sync = new ServerSync({ send, localTransport });
      sync.setStreamConnected("b", false);
      const first = sync.enqueue("b", renameColumn("old"));
      const tail = sync.enqueue("b", moveCard("tail"));
      await vi.advanceTimersByTimeAsync(elapsed);
      sync.dispose();
      sync.revive();
      sync.setStreamConnected("b", true);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(first).resolves.toMatchObject({
        ok: false,
        uncertainCommandId: "old",
      });
      await expect(tail).resolves.toEqual({
        ok: false,
        failure: { kind: "offline" },
      });
      expect(send).toHaveBeenCalledTimes(elapsed < 80 ? 1 : 2);
      expect(sync.isBusy("b")).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    [true, 0, 0],
    [false, 0, 400],
    [false, 0, 503],
    [false, 504, 0],
  ] as const)(
    "keeps the normal replay limit for connected=%s and failures %i, %i",
    async (connected, first, second) => {
      vi.useFakeTimers();
      const localTransport = new LocalTransport();
      localTransport.setReady(true);
      const send = vi
        .fn()
        .mockRejectedValueOnce(new ApiError(first, null))
        .mockRejectedValueOnce(new ApiError(second, null));
      const sync = new ServerSync({ send, localTransport });
      sync.setStreamConnected("b", connected);
      const result = sync.enqueue("b", renameColumn("lost"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(send).toHaveBeenCalledTimes(2);
      await expect(result).resolves.toMatchObject({
        ok: false,
        uncertainCommandId: "lost",
      });
      expect(sync.isBusy("b")).toBe(false);
    },
  );

  it("keeps local drafts in order while the API is unavailable even with internet", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { onLine: true });
    const localTransport = new LocalTransport();
    const sent: BoardAction[] = [];
    const sync = new ServerSync({
      localTransport,
      send: async (_, { action }) => {
        sent.push(action);
        return okResponse();
      },
    });
    const edits = [
      sync.enqueue("b-1", quietEdit("q1", "a")),
      sync.enqueue("b-1", quietEdit("q2", "ab")),
    ];
    await vi.advanceTimersByTimeAsync(400);
    const move = sync.enqueue("b-1", moveCard("move"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    expect(sync.isBusy("b-1")).toBe(true);
    expect(sync.wasSent("b-1", "q2")).toBe(false);
    localTransport.setReady(true);
    const outcomes = await Promise.all([...edits, move]);
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(sent).toEqual([quietEdit("q2", "ab"), moveCard("move")]);
    expect(sync.isBusy("b-1")).toBe(false);
  });

  it("rechecks local readiness at flush and never sends an old profile's draft on revive", async () => {
    vi.useFakeTimers();
    const localTransport = new LocalTransport();
    localTransport.setReady(true);
    const send = vi.fn(async () => okResponse());
    const sync = new ServerSync({ send, localTransport });
    const pending = sync.enqueue("b-1", quietEdit("old", "draft"));
    localTransport.setReady(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(send).not.toHaveBeenCalled();
    sync.dispose();
    sync.revive();
    localTransport.setReady(true);
    await expect(pending).resolves.toEqual({
      ok: false,
      failure: { kind: "offline" },
    });
    expect(send).not.toHaveBeenCalled();
    expect((await sync.enqueue("b-1", renameColumn("new"))).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rejects regular and quiet commands immediately when already offline", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const send = vi.fn(okResponse);
    const sync = new ServerSync({ send: async () => send() });

    for (const action of [renameColumn("cd-1"), quietEdit("cd-2", "X")]) {
      await expect(sync.enqueue("b-1", action)).resolves.toEqual({
        ok: false,
        failure: { kind: "offline" },
      });
    }
    expect(send).not.toHaveBeenCalled();
    expect(sync.isBusy("b-1")).toBe(false);
    expect(sync.failureCount).toBe(2);
  });

  it("still rejects a web command that passes its prerequisite while offline", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const send = vi.fn(async () => okResponse());
    const sync = new ServerSync({ send });
    const pending = sync.enqueue(
      "b-1",
      renameColumn("web"),
      undefined,
      () => true,
    );
    await expect(pending).resolves.toEqual({
      ok: false,
      failure: { kind: "offline" },
    });
    expect(send).not.toHaveBeenCalled();
    expect(sync.failureCount).toBe(1);
  });

  it("keeps an in-flight command uncertain if the browser goes offline", async () => {
    const network = { onLine: true };
    vi.stubGlobal("navigator", network);
    const send = vi.fn(async () => {
      network.onLine = false;
      throw new ApiError(0, null);
    });
    const sync = new ServerSync({ send });

    await expect(sync.enqueue("b-1", renameColumn("cd-1"))).resolves.toEqual({
      ok: false,
      failure: { kind: "offline" },
      uncertainCommandId: "cd-1",
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "lost response followed by the committed result",
      first: new ApiError(200, null, "Invalid command response"),
      second: null,
      outcome: { ok: true, seq: 1, versions: {} },
    },
    {
      name: "lost response followed by another lost response",
      first: new ApiError(200, null, "Invalid command response"),
      second: new ApiError(504, null),
      outcome: {
        ok: false,
        failure: { kind: "rejected", status: 504 },
        uncertainCommandId: "cd-1",
      },
    },
    {
      name: "lost response followed by a definitive 4xx",
      first: new ApiError(200, null, "Invalid command response"),
      second: new ApiError(400, { field: "action.title" }),
      outcome: {
        ok: false,
        failure: { kind: "rejected", status: 400, field: "action.title" },
        uncertainCommandId: "cd-1",
      },
    },
    {
      name: "offline transport on both attempts",
      first: new ApiError(0, null),
      second: new ApiError(0, null),
      outcome: {
        ok: false,
        failure: { kind: "offline" },
        uncertainCommandId: "cd-1",
      },
    },
    {
      name: "HTTP 408 followed by the committed result",
      first: new ApiError(408, null),
      second: null,
      outcome: { ok: true, seq: 1, versions: {} },
    },
  ])(
    "replays the identical request once for $name",
    async ({ first, second, outcome }) => {
      const send = vi.fn().mockRejectedValueOnce(first);
      if (second) send.mockRejectedValueOnce(second);
      else send.mockResolvedValueOnce(okResponse());
      const sync = new ServerSync({ send });
      const action = renameColumn("cd-1");
      const versions = { "col-1": 2 };
      sync.setStreamConnected("b-1", false);

      await expect(sync.enqueue("b-1", action, versions)).resolves.toEqual(
        outcome,
      );
      expect(send.mock.calls).toEqual(
        Array.from({ length: 2 }, () => [
          "b-1",
          { commandId: "cd-1", action, ifMatchVersions: versions },
        ]),
      );
    },
  );

  it("reports busy while a command is in flight", async () => {
    const control: { release: (() => void) | null } = { release: null };
    const sync = new ServerSync({
      send: async () => {
        await new Promise<void>((resolve) => {
          control.release = resolve;
        });
        return okResponse();
      },
    });
    const pending = sync.enqueue("b-1", renameColumn("cd-1"));
    await vi.waitFor(() => expect(sync.isBusy("b-1")).toBe(true));
    control.release?.();
    await pending;
    expect(sync.isBusy("b-1")).toBe(false);
  });
});

describe("ServerSync lifecycle, flushing and touch keys", () => {
  it("refuses work after dispose and accepts it again after revive", async () => {
    const sent: string[] = [];
    const sync = new ServerSync({
      send: async () => {
        sent.push("sent");
        return okResponse();
      },
    });

    sync.dispose();
    const refused = await sync.enqueue("b-1", renameColumn("cd-1"));
    expect(refused).toEqual({ ok: false, failure: { kind: "offline" } });
    expect(sent).toEqual([]);

    sync.revive();
    const accepted = await sync.enqueue("b-1", renameColumn("cd-2"));
    expect(accepted.ok).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("drops coalescing timers on dispose", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const sync = new ServerSync({
      send: async () => {
        sent.push("sent");
        return okResponse();
      },
    });

    void sync.enqueue("b-1", quietEdit("cd-1", "typed"));
    sync.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([]);
  });

  it("flushes the quiet edits of every board on demand", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const sync = new ServerSync({
      send: async (_boardId, request) => {
        sent.push(request.action.type);
        return okResponse();
      },
    });

    void sync.enqueue("b-1", quietEdit("cd-1", "a"));
    void sync.enqueue("b-2", quietEdit("cd-2", "b"));
    sync.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["UPDATE_CARD", "UPDATE_CARD"]);
  });

  it("flushes one board without touching the other", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const sync = new ServerSync({
      send: async (_boardId, request) => {
        sent.push(request.action.type);
        return okResponse();
      },
    });

    void sync.enqueue("b-1", quietEdit("cd-1", "a"));
    void sync.enqueue("b-2", quietEdit("cd-2", "b"));
    sync.flush("b-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["UPDATE_CARD"]);

    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toEqual(["UPDATE_CARD", "UPDATE_CARD"]);
  });

  it("reports busy while a quiet edit is still coalescing", async () => {
    vi.useFakeTimers();
    const sync = new ServerSync({
      send: async () => okResponse(),
    });
    const pending = sync.enqueue("b-1", quietEdit("cd-1", "typed"));
    expect(sync.isBusy("b-1")).toBe(true);
    expect(sync.isBusy("b-2")).toBe(false);
    sync.flush("b-1");
    await vi.advanceTimersByTimeAsync(0);
    await pending;
    expect(sync.isBusy("b-1")).toBe(false);
  });

  it("passes commandId and version preconditions through", async () => {
    let request: {
      commandId: string;
      ifMatchVersions?: Record<string, number>;
    };
    const sync = new ServerSync({
      send: async (_boardId, sent) => {
        request = sent;
        return okResponse();
      },
    });
    await sync.enqueue("b-1", renameColumn("cmd-9"), { "column:col-1": 3 });
    expect(request!.commandId).toBe("cmd-9");
    expect(request!.ifMatchVersions).toEqual({ "column:col-1": 3 });
  });

  it("maps text commands to their touch key and everything else to null", () => {
    expect(
      textEntityKey("b-1", { type: "UPDATE_CARD", cardId: "c", at: 1 }),
    ).toBe("card:c");
    expect(
      textEntityKey("b-1", {
        type: "RENAME_COLUMN",
        columnId: "col",
        title: "x",
        at: 1,
      }),
    ).toBe("column:col");
    expect(
      textEntityKey("b-1", { type: "RENAME_BOARD", title: "x", at: 1 }),
    ).toBe("board:b-1");
    expect(
      textEntityKey("b-1", {
        type: "RENAME_LABEL",
        labelId: "l",
        name: "x",
        at: 1,
      }),
    ).toBe("label:l");
    expect(
      textEntityKey("b-1", {
        type: "RENAME_CHECKLIST",
        cardId: "c",
        checklistId: "ch",
        title: "x",
        at: 1,
      }),
    ).toBe("checklist:ch");
    expect(
      textEntityKey("b-1", {
        type: "RENAME_CHECKLIST_ITEM",
        cardId: "c",
        checklistId: "ch",
        itemId: "i",
        text: "x",
        at: 1,
      }),
    ).toBe("checklistItem:i");
    expect(textEntityKey("b-1", moveCard("cd-1"))).toBeNull();
    // Malformed payloads (missing ids) never produce a key.
    for (const type of [
      "UPDATE_CARD",
      "RENAME_COLUMN",
      "RENAME_LABEL",
      "RENAME_CHECKLIST",
      "RENAME_CHECKLIST_ITEM",
    ]) {
      expect(
        textEntityKey("b-1", { type, at: 1 } as unknown as BoardAction),
      ).toBeNull();
    }
  });
});

describe("ServerSync own-command ids and drain (U-1, U-3)", () => {
  const ok = async (): Promise<CommandResponse> => ({ seq: 1, versions: {} });

  it("remembers what it sent — before the answer, per board, bounded", async () => {
    let release: () => void = () => undefined;
    const sync = new ServerSync({
      send: () =>
        new Promise<CommandResponse>((resolve) => {
          release = () => resolve({ seq: 1, versions: {} });
        }),
    });
    const pending = sync.enqueue("b-1", renameColumn("cmd-1"));
    // The echo can beat the ack: the id is known while still in flight.
    await Promise.resolve();
    expect(sync.wasSent("b-1", "cmd-1")).toBe(true);
    expect(sync.wasSent("b-2", "cmd-1")).toBe(false);
    expect(sync.wasSent("b-1", "someone-else")).toBe(false);
    release();
    await pending;

    const bounded = new ServerSync({ send: ok });
    for (let index = 0; index <= SENT_IDS_PER_BOARD; index += 1) {
      await bounded.enqueue("b-1", renameColumn(`id-${index}`));
    }
    expect(bounded.wasSent("b-1", "id-0")).toBe(false);
    expect(bounded.wasSent("b-1", `id-${SENT_IDS_PER_BOARD}`)).toBe(true);
  });

  it("drain() sends coalesced edits at once and waits for the answers", async () => {
    const send = vi.fn(ok);
    const sync = new ServerSync({ send, coalesceDelayMs: 60_000 });
    void sync.enqueue("b-1", quietEdit("q-1", "Typed"));
    expect(send).not.toHaveBeenCalled();
    await sync.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(sync.isBusy("b-1")).toBe(false);
  });

  it("drain() gives up after its timeout instead of blocking logout", async () => {
    const sync = new ServerSync({ send: () => new Promise(() => undefined) });
    void sync.enqueue("b-1", renameColumn("stuck"));
    const started = Date.now();
    await sync.drain(20);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

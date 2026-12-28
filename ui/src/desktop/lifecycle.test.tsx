import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";

import { api } from "@/api/client";
import { localTransport, LocalTransport } from "@/utils/transport-readiness";
import { desktopPanel, fixture, openDesktop } from "./card-test-fixture";
import { lifecycle, Recovery, type Draft } from "./lifecycle";
import { setNotifications, type Invoke } from "./notifications";
import { openBoard } from "./realtime-test-fixture";

vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
});
vi.mock("@/utils/client-transport", () => import("./transport"));
vi.mock("@/utils/browser-diagnostics", () => import("./local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("./local-errors"));
vi.mock("@/pwa/register-sw", () => import("./local-errors"));

afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  api.clearAccessToken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function native(local = localTransport!) {
  const disk = { drafts: [] as Draft[], full: false, corrupt: false };
  const actions: unknown[] = [];
  const invoke: Invoke = async <T,>(
    cmd: string,
    params?: Parameters<Invoke>[1],
  ) => {
    const args = params as Record<string, unknown> | undefined;
    if (cmd === "desktop_drafts") {
      if (disk.corrupt && !Array.isArray(args?.update)) {
        throw new Error("unreadable old file");
      }
      if (Array.isArray(args?.update)) {
        if (disk.full) throw new Error("storage error");
        disk.drafts = structuredClone(args.update);
      }
      return disk.drafts as T;
    }
    if (cmd === "desktop_action") actions.push(args?.action);
    return undefined as T;
  };
  const recovery = new Recovery(invoke, vi.fn());
  const failed = vi.fn();
  const session = lifecycle(local, recovery, invoke, failed, vi.fn());
  onTestFinished(session.dispose);
  return { disk, actions, invoke, recovery, failed, handle: session.handle };
}

it("does not restore cancelled draft keys when the first disk read finishes late", async () => {
  let resolve!: (items: Draft[]) => void;
  let disk: Draft[] = [
    { field: "description", cardId: "cancelled", text: "Older description" },
    { field: "description", cardId: "keep", text: "Keep this description" },
    {
      field: "commentEdit",
      cardId: "card",
      commentId: "cancelled",
      text: "Older edit",
      kind: "note",
    },
    {
      field: "commentEdit",
      cardId: "card",
      commentId: "keep",
      text: "Keep this edit",
      kind: "note",
    },
    {
      field: "commentEdit",
      cardId: "card",
      commentId: "early",
      text: "Older edit from before binding",
      kind: "note",
    },
  ];
  const reading = new Promise<Draft[]>((complete) => {
    resolve = complete;
  });
  const writes: Draft[][] = [];
  const invoke: Invoke = async <T,>(
    _command: string,
    args?: Parameters<Invoke>[1],
  ) => {
    if (args && "update" in args && Array.isArray(args.update)) {
      disk = structuredClone(args.update);
      writes.push(disk);
      return [] as T;
    }
    return (await reading) as T;
  };
  const local = new LocalTransport();
  const early = {
    field: "commentEdit" as const,
    cardId: "card",
    commentId: "early",
    kind: "note" as const,
    text: "Cancelled before attaching",
    base: { text: "Published" },
  };
  local.saveCommentEdit(early);
  local.clearCommentEdit(early);
  const recovery = new Recovery(invoke, vi.fn());
  const session = lifecycle(local, recovery, invoke, vi.fn(), vi.fn());
  onTestFinished(session.dispose);
  const load = recovery.load();
  recovery.record("cancelled", "description", "New description");
  recovery.record("cancelled", "description", null, "New description");
  const edit = {
    field: "commentEdit" as const,
    cardId: "card",
    commentId: "cancelled",
    text: "New edit",
    kind: "note" as const,
    base: { text: "Published" },
  };
  recovery.commentEdits.save(edit);
  recovery.commentEdits.clear(edit);
  expect(writes).toEqual([]);
  const remaining = [disk[1], disk[3]];
  resolve(disk);
  expect(await load).toEqual(remaining);
  await recovery.flush();
  expect(writes).toEqual([remaining]);
  expect(disk).toEqual(remaining);
});

it("keeps the editor, text and caret across ten hides and acknowledges the last 100 ms edit", async () => {
  const server = fixture();
  await openDesktop(server.handle);
  const { handle, disk, actions } = native();
  await userEvent.setup().click(screen.getByTestId("card-title"));
  const title = await screen.findByLabelText<HTMLTextAreaElement>("Title");
  const dialog = await desktopPanel();
  title.focus();
  fireEvent.change(title, { target: { value: "Typing in progress" } });
  title.setSelectionRange(3, 8);
  for (let n = 0; n < 10; n++) {
    await act(() => handle({ type: "prepare", id: String(n), goal: "hide" }));
    expect(actions.at(-1)).toEqual({
      type: "answer",
      id: String(n),
      saved: true,
    });
    expect(localTransport?.isReady()).toBe(true);
    expect(localTransport?.streamsReady()).toBe(false);
    title.setSelectionRange(0, 0);
    await act(() => handle({ type: "resume" }));
    fireEvent.focusIn(title);
    expect(await desktopPanel()).toBe(dialog);
    expect(screen.getByLabelText("Title")).toBe(title);
    expect(title).toHaveValue("Typing in progress");
    expect([title.selectionStart, title.selectionEnd]).toEqual([3, 8]);
  }
  fireEvent.change(title, { target: { value: "Last 100 ms" } });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  expect(server.boards.get("b")!.cards.task.title).toBe("Typing in progress");
  await act(() => handle({ type: "prepare", id: "exit", goal: "quit" }));
  expect(actions.at(-1)).toEqual({ type: "answer", id: "exit", saved: true });
  expect(server.boards.get("b")!.cards.task.title).toBe("Last 100 ms");
  expect(
    server.requests
      .filter(({ method }) => method === "POST")
      .map(({ body }) => body),
  ).toMatchObject([
    { action: { type: "UPDATE_CARD", title: "Typing in progress" } },
    { action: { type: "TOUCH_CARD" } },
    { action: { type: "UPDATE_CARD", title: "Last 100 ms" } },
    { action: { type: "TOUCH_CARD" } },
  ]);
  expect(disk.drafts).toEqual([]);
});

it.each(["hide", "minimize", "quit"] as const)(
  "handles resume after native %s receives the ACK but before its IPC promise settles",
  async (goal) => {
    const local = new LocalTransport();
    local.setReady(true);
    local.registerDrain(async () => true);
    let acknowledge!: () => void;
    let resolve!: () => void;
    const received = new Promise<void>((done) => {
      acknowledge = done;
    });
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    const invoke: Invoke = async <T,>() => {
      acknowledge();
      await pending;
      return undefined as T;
    };
    const session = lifecycle(
      local,
      new Recovery(invoke, vi.fn()),
      invoke,
      vi.fn(),
      vi.fn(),
    );
    onTestFinished(session.dispose);
    const prepare = session.handle({ type: "prepare", id: "paused-ipc", goal });
    await received;
    expect(local.streamsReady()).toBe(false);
    await session.handle({ type: "resume" });
    expect(local.streamsReady()).toBe(goal !== "quit");
    resolve();
    await prepare;
    expect(local.streamsReady()).toBe(goal !== "quit");
  },
);

it("stops the current reader while hidden and resumes once from the acknowledged seq", async () => {
  const { local, result } = await openBoard();
  const { handle } = native();
  for (let n = 0; n < 10; n++) {
    const since = local.server.seqOf("b");
    await act(() => handle({ type: "prepare", id: String(n), goal: "hide" }));
    await waitFor(() => expect(local.active.size).toBe(0));
    local.agentEdit("Hidden " + n);
    await act(() => handle({ type: "resume" }));
    await act(() => handle({ type: "resume" }));
    await waitFor(() =>
      expect(result.current.board?.cards.peer.title).toBe("Hidden " + n),
    );
    expect(local.active.size).toBe(1);
    expect(local.streams).toHaveLength(n + 2);
    expect(local.streams.at(-1)?.url.searchParams.get("since")).toBe(
      String(since),
    );
  }
  expect(local.archiveReads).toHaveLength(1);
});

it("keeps edits recoverable after a failed private write and never submits a comment", async () => {
  const local = new LocalTransport();
  local.setReady(true);
  local.registerDrain(async () => true);
  const { handle, recovery, invoke, disk, actions, failed } = native(local);
  local.recordDraft("one", "comment", "Unsent");
  await recovery.flush();
  disk.full = true;
  local.recordDraft("one", "description", "old");
  local.recordDraft("one", "description", "new");
  local.recordDraft("one", "description", null, "old");
  await handle({ type: "prepare", id: "first", goal: "quit" });
  expect(actions).toEqual([{ type: "answer", id: "first", saved: false }]);
  await handle({ type: "failed", goal: "quit" });
  expect(failed).toHaveBeenCalledWith("quit");
  expect(disk.drafts).toHaveLength(1);
  expect(local.streamsReady()).toBe(true);
  disk.full = false;
  await handle({ type: "prepare", id: "retry", goal: "quit" });
  expect(actions.at(-1)).toEqual({ type: "answer", id: "retry", saved: true });
  expect(await new Recovery(invoke, vi.fn()).load()).toEqual([
    { cardId: "one", field: "comment", text: "Unsent" },
    { cardId: "one", field: "description", text: "new" },
  ]);
});

it("refuses a timeout or an unsuccessful non-command write, and tolerates system denial", async () => {
  vi.useFakeTimers();
  const local = new LocalTransport();
  local.registerDrain(async () => true);
  const { actions, handle } = native(local);
  let release!: (response: Response) => void;
  const write = local.trackWrite(
    new Promise<Response>((resolve) => {
      release = resolve;
    }),
  );
  const waiting = handle({ type: "prepare", id: "timeout", goal: "quit" });
  await vi.advanceTimersByTimeAsync(3001);
  await waiting;
  expect(actions.at(-1)).toMatchObject({ saved: false });
  await handle({ type: "failed", goal: "quit" });
  const next = handle({ type: "prepare", id: "fail", goal: "quit" });
  release(new Response(null, { status: 500 }));
  await write;
  await next;
  expect(actions.at(-1)).toMatchObject({ saved: false });
  const denied = vi.fn().mockRejectedValue(new Error("denied"));
  expect(await setNotifications(denied, true)).toBe(false);
  expect(denied).toHaveBeenCalledTimes(1);
});

it("quits after current edits are confirmed without replacing an unreadable old copy", async () => {
  const local = new LocalTransport();
  local.registerDrain(async () => true);
  const { actions, disk, handle } = native(local);
  disk.drafts = [{ cardId: "old", field: "title", text: "old bytes" }];
  disk.corrupt = true;
  local.recordDraft("current", "description", "pending");
  await handle({ type: "prepare", id: "pending", goal: "quit" });
  expect(actions.at(-1)).toEqual({
    type: "answer",
    id: "pending",
    saved: false,
  });
  await handle({ type: "failed", goal: "quit" });
  local.registerDrain(async () => {
    local.recordDraft("current", "description", null, "pending");
    return true;
  });
  await handle({ type: "prepare", id: "committed", goal: "quit" });
  expect(actions.at(-1)).toEqual({
    type: "answer",
    id: "committed",
    saved: true,
  });
  expect(disk.drafts).toEqual([
    { cardId: "old", field: "title", text: "old bytes" },
  ]);
});

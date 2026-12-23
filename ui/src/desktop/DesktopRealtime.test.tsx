import type { CommandSseEvent } from "@janosik/shared";
import { act, waitFor } from "@testing-library/react";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";

import { api } from "@/api/client";
import { LocalBoard, openBoard } from "./realtime-test-fixture";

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function expectStreams(local: LocalBoard, ...since: number[]) {
  expect(local.active.size).toBe(1);
  expect(local.streams.map(({ url }) => url.searchParams.get("since"))).toEqual(
    since.map(String),
  );
  for (const { url, init } of local.streams) {
    expect(url.origin).toBe("http://127.0.0.1:3848");
    expect(init.method ?? "GET").toBe("GET");
    expect(url.searchParams.get("presence")).toBe("0");
    const bearer = "a".repeat(43);
    expect(url.href).not.toContain(bearer);
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer " + bearer,
    );
    expect(new Headers(init.headers).get("accept")).toBe("text/event-stream");
    expect(init).toMatchObject({
      mode: "cors",
      credentials: "omit",
      redirect: "error",
    });
  }
  expect(local.urls.map((url) => url.pathname)).not.toContain(
    "/api/v1/boards/b",
  );
  expect(
    local.urls.some((url) => /\/(?:presence|members)$/u.test(url.pathname)),
  ).toBe(false);
}

it("applies same-owner PAT edits live across global seq gaps while the device is offline", async () => {
  const { local, result, unmount } = await openBoard();
  expectStreams(local, 7);
  await act(async () => {
    local.agentEdit("Привет 💡");
  });
  await waitFor(() =>
    expect(result.current.board?.cards.peer.title).toBe("Привет 💡"),
  );
  expect(local.server.seqOf("b")).toBe(9);
  expect(result.current.canUndo).toBe(false);
  expect(local.posts).toHaveLength(0);
  expect(local.summaries).toHaveLength(1);
  expect(local.archiveReads).toHaveLength(1);
  expectStreams(local, 7);
  unmount();
  await waitFor(() => expect(local.active.size).toBe(0));
  expect(local.streams[0].init.signal?.aborted).toBe(true);
});

it("resumes once at the applied seq and keeps live changes newer than a reconnect snapshot", async () => {
  const { local, result } = await openBoard();
  const notify = vi.fn();
  onTestFinished(result.current.live.agentControl.subscribeAgent(notify));
  let before!: CommandSseEvent;
  await act(async () => {
    before = local.agentEdit("First version");
  });
  await waitFor(() =>
    expect(result.current.board?.cards.peer.title).toBe("First version"),
  );
  const release = local.holdNext("summary");
  act(() => {
    local.disconnect();
    local.agentEdit("While disconnected");
  });
  await waitFor(() => expect(local.held).toBe("summary"));
  expectStreams(local, 7, before.seq);
  expect(result.current.board?.cards.peer.title).toBe("First version");
  await act(async () => {
    local.agentEdit("After snapshot");
    release();
  });
  await waitFor(() =>
    expect(result.current.board?.cards.peer.title).toBe("After snapshot"),
  );
  await act(async () => {
    // An already-applied command delivered late must not rewind the title.
    local.send(before);
    local.send({
      type: "agent",
      op: "heartbeat",
      sessionId: "session",
      scope: "session",
      at: 3000,
    });
  });
  await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  expect(result.current.board?.cards.peer.title).toBe("After snapshot");
  expect(result.current.board?.cards["past-60"].title).toBe("past-60");
  expect(local.summaries).toHaveLength(2);
  expect(local.archiveReads).toHaveLength(1);
  expectStreams(local, 7, before.seq);
});

it("drains both local edits before a terminal resync and resumes from the committed snapshot", async () => {
  const { local, result } = await openBoard();
  const release = local.server.holdNextCommandBeforeCommit();
  onTestFinished(release);
  const queued: (void | Promise<boolean>)[] = [];
  act(() => {
    queued.push(
      result.current.dispatch({
        type: "SET_CARD_PRIORITY",
        cardId: "task",
        priority: "high",
        at: 2000,
      }),
      result.current.dispatch({
        type: "SET_CARD_DUE_DATE",
        cardId: "task",
        dueDate: 1_900_000_000_000,
        at: 2001,
      }),
    );
  });
  const mine = { priority: "high", dueDate: 1_900_000_000_000 };
  await waitFor(() => expect(local.posts).toHaveLength(1));
  expect(result.current.board?.cards.task).toMatchObject(mine);
  expect(local.server.boards.get("b")?.cards.task.priority).toBeUndefined();
  await act(async () => {
    local.resync();
    local.agentEdit("While resyncing");
  });
  await waitFor(() => expect(local.streams[0].init.signal?.aborted).toBe(true));
  expect(local.active.size).toBe(0);
  expect(local.streams).toHaveLength(1);
  expect(local.summaries).toHaveLength(1);
  expect(result.current.board?.cards.task).toMatchObject(mine);
  await act(async () => {
    release();
    expect(await Promise.all(queued)).toEqual([true, true]);
  });
  await waitFor(() => {
    expect(result.current.board?.cards.peer.title).toBe("While resyncing");
    expect(local.active.size).toBe(1);
  });
  expect(result.current.board?.cards.task).toMatchObject(mine);
  expect(local.server.boards.get("b")?.cards.task).toMatchObject(mine);
  expect(local.posts.map((post) => post.action.type)).toEqual([
    "SET_CARD_PRIORITY",
    "SET_CARD_DUE_DATE",
  ]);
  expect(new Set(local.posts.map((post) => post.commandId)).size).toBe(2);
  expectStreams(local, 7, local.server.seqOf("b"));
  expect(local.summaries).toHaveLength(2);
  expect(local.archiveReads).toHaveLength(1);
});

it("treats the delta header and its terminal resync frame as one refresh", async () => {
  const { local, result } = await openBoard();
  local.truncateNextReplay = true;
  act(() => {
    local.disconnect();
    local.agentEdit("Recovered from the snapshot");
  });
  await waitFor(() =>
    expect(result.current.board?.cards.peer.title).toBe(
      "Recovered from the snapshot",
    ),
  );
  await waitFor(() => expect(local.active.size).toBe(1));
  expectStreams(local, 7, 7, 9);
  expect(local.summaries).toHaveLength(2);
  expect(local.archiveReads).toHaveLength(1);
});

it("recovers a media change between the first summary and subscription at the same seq", async () => {
  const local = new LocalBoard();
  local.beforeFirstStream = (board) => board.attach("peer");
  const { result } = await openBoard(local);
  await waitFor(() =>
    expect(result.current.board?.cards.peer.attachmentCount).toBe(1),
  );
  expect(local.server.seqOf("b")).toBe(7);
  expectStreams(local, 7);
  expect(local.summaries).toHaveLength(2);
  expect(local.archiveReads).toHaveLength(1);
});

it("refreshes a changed archive page when media advanced its revision without a command", async () => {
  const { local, result } = await openBoard();
  act(() => {
    local.disconnect();
    local.attach("past-60");
  });
  await waitFor(() =>
    expect(result.current.board?.cards["past-60"]?.attachmentCount).toBe(1),
  );
  expectStreams(local, 7, 7);
  expect(local.summaries).toHaveLength(2);
  expect(local.archiveReads).toHaveLength(2);
});

it("refetches an edited archive page once and reuses it on the next unchanged reconnect", async () => {
  const { local, result } = await openBoard();
  act(() => {
    local.resync();
    local.agentEdit("Changed on archive page", "past-60");
  });
  await waitFor(() => {
    expect(result.current.board?.cards["past-60"]?.title).toBe(
      "Changed on archive page",
    );
    expect(local.active.size).toBe(1);
  });
  expectStreams(local, 7, 9);
  expect(local.summaries).toHaveLength(2);
  expect(local.archiveReads).toHaveLength(2);
  const release = local.holdNext("summary");
  act(() => local.disconnect());
  await waitFor(() => expect(local.held).toBe("summary"));
  await act(async () => release());
  expectStreams(local, 7, 9, 9);
  expect(local.summaries).toHaveLength(3);
  expect(local.archiveReads).toHaveLength(2);
  expect(result.current.board?.cards["past-60"]?.title).toBe(
    "Changed on archive page",
  );
});

it("reconciles an agent update for an unloaded archive card before the old page arrives", async () => {
  const local = new LocalBoard();
  const release = local.holdNext("archive");
  const { result } = await openBoard(local);
  expect(local.held).toBe("archive");
  expect(local.server.seqOf("b")).toBe(7);
  expect(result.current.board?.archivedCardIds).toContain("past-60");
  expect(result.current.board?.cards["past-60"]).toBeUndefined();
  await act(async () => {
    const event = local.agentEdit("Updated during paging", "past-60", {
      gap: false,
    });
    expect(event.seq).toBe(8);
  });
  await act(async () => release());
  await waitFor(() =>
    expect(result.current.board?.cards["past-60"]?.title).toBe(
      "Updated during paging",
    ),
  );
  expect(local.summaries).toHaveLength(2);
  expect(local.archiveReads).toHaveLength(2);
  expectStreams(local, 7);
});

it("refreshes full details after a missed attachment deletion changed another card's description", async () => {
  const local = new LocalBoard();
  const description =
    "Keep\n![Diagram](/api/v1/attachments/peer-image/content)";
  local.server.overwriteBoard("b", (board) => {
    board.cards.peer.attachmentCount = 2;
    board.cards.task.description = description;
    return board;
  });
  const { result } = await openBoard(local);
  const load = () =>
    Promise.all([
      result.current.loadCardDetail("b", "task"),
      result.current.loadCardDetail("b", "peer"),
    ]);
  await act(async () => {
    const [task, peer] = await load();
    expect(task).toMatchObject({ description, updatedAt: 2 });
    expect(peer).toMatchObject({ attachmentCount: 2, updatedAt: 2 });
  });
  expect(result.current.board?.cards.task.readModel?.detailLoaded).toBe(true);
  expect(result.current.board?.cards.peer.readModel?.detailLoaded).toBe(true);
  const release = local.holdNext("summary");
  act(() => {
    local.disconnect();
    local.deletePeerImage();
  });
  await waitFor(() => expect(local.held).toBe("summary"));
  await act(async () => release());
  expect(local.server.seqOf("b")).toBe(7);
  expect(local.server.versionOf("b", "board:b")).toBe(1);
  await act(async () => {
    const [task, peer] = await load();
    expect(task).toMatchObject({ description: "Keep", updatedAt: 2 });
    expect(peer).toMatchObject({ attachmentCount: 1, updatedAt: 2 });
  });
  expect(result.current.board?.cards.task.description).toBe("Keep");
  expect(result.current.board?.cards.peer.attachmentCount).toBe(1);
  expect(local.summaries).toHaveLength(2);
  expect(local.archiveReads).toHaveLength(1);
  expectStreams(local, 7, 7);
});

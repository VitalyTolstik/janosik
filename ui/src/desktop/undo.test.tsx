import {
  act,
  fireEvent,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import type {
  BoardAction,
  CommandRequest,
  CommandResponse,
} from "@janosik/shared";

import { api } from "@/api/client";
import { AuthContext } from "@/auth/AuthContext";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";
import { BoardProvider, useBoard } from "@/store/BoardContext";
import { emptyBoard, FakeServer } from "@/test/fake-server";
import { bindSession } from "./transport";
import { desktopHistoryAction, desktopHistoryVersions } from "./undo";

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

const boardKey = "board:b";
const dueDate = 1_800_000_000_000;

async function openBoard(
  omitBoardVersionAt?: number,
  includeSecondCard = false,
) {
  const board = emptyBoard("b", "Board");
  board.columns = [
    { id: "todo", title: "Todo", cardIds: ["task"], createdAt: 1 },
  ];
  const task = {
    id: "task",
    title: "Task",
    description: "Private body",
    labelIds: [],
    createdAt: 1,
    updatedAt: 2,
  };
  board.cards.task = task;
  if (includeSecondCard) {
    board.cards.other = { ...task, id: "other", title: "A first card" };
    board.columns[0].cardIds.push("other");
  }
  const server = new FakeServer([board]);
  const posts: CommandRequest[] = [];
  const request: typeof fetch = async (input, init) => {
    if (init?.method !== "POST") return server.handle(input, init);
    const command: CommandRequest = JSON.parse(String(init.body));
    posts.push(command);
    if (
      command.action.type === "RENAME_BOARD" &&
      command.action.title === server.boards.get(board.id)?.title
    ) {
      // A SQLite no-op gets a sequence without bumping any versions.
      server.advanceRevision(board.id, (current) => current);
      return Response.json({ seq: server.seqOf(board.id), versions: {} });
    }
    // SQLite keeps the deleted row. Feed its snapshot to the shared reducer
    // while inspecting the actual compact wire request above.
    if (command.action.type === "RESTORE_CARD") {
      init = {
        ...init,
        body: JSON.stringify({
          ...command,
          action: { ...command.action, card: task, columnId: "todo" },
        }),
      };
    }
    if (command.action.type === "RESTORE_COLUMN_CARDS") {
      init = {
        ...init,
        body: JSON.stringify({
          ...command,
          action: {
            ...command.action,
            cards: command.action.cardIds.map((id) => board.cards[id]),
          },
        }),
      };
    }
    const before = server.versionOf(board.id, boardKey);
    const response = await server.handle(input, init);
    if (!response.ok) return response;
    const receipt: CommandResponse = await response.json();
    // FakeServer increments either the entity or the board. SQLite does both.
    if (server.versionOf(board.id, boardKey) === before)
      server.bumpVersion(board.id, boardKey);
    if (receipt.seq === omitBoardVersionAt) delete receipt.versions[boardKey];
    else receipt.versions[boardKey] = server.versionOf(board.id, boardKey)!;
    return Response.json(receipt);
  };
  vi.stubGlobal("fetch", request);
  const session = { port: 3848, accessToken: "a".repeat(43) } as const;
  onTestFinished(bindSession(session));
  api.setAccessToken(session.accessToken);
  const user = await api.me();
  const { result } = renderHook(useBoard, {
    wrapper: ({ children }) => (
      <I18nProvider>
        <ToastProvider>
          <AuthContext.Provider
            value={{
              status: "authenticated",
              user,
              login: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              updateUser: vi.fn(),
            }}
          >
            <MemoryRouter initialEntries={["/board/b"]}>
              <BoardProvider>{children}</BoardProvider>
            </MemoryRouter>
          </AuthContext.Provider>
        </ToastProvider>
      </I18nProvider>
    ),
  });
  await waitFor(() =>
    expect(result.current.board?.cards.task?.title).toBe("Task"),
  );
  return { result, server, posts };
}

function shortcut(redo = false) {
  fireEvent.keyDown(window, {
    key: "z",
    code: "KeyZ",
    ctrlKey: true,
    shiftKey: redo,
  });
}

it("undoes and redoes sorting and bulk archive from the document surface", async () => {
  const { result, server } = await openBoard(undefined, true);
  const order = () => server.boards.get("b")?.columns[0].cardIds;
  const press = (redo = false) =>
    fireEvent.keyDown(document.body, {
      key: "z",
      code: "KeyZ",
      ctrlKey: true,
      shiftKey: redo,
    });
  const expectOrder = (ids: string[]) =>
    waitFor(() => expect(order()).toEqual(ids));

  await act(async () => {
    await result.current.sortColumn("todo", "title");
  });
  await expectOrder(["other", "task"]);
  press();
  await expectOrder(["task", "other"]);
  press(true);
  await expectOrder(["other", "task"]);

  await act(async () => {
    await result.current.archiveColumnCards("todo");
  });
  await expectOrder([]);
  press();
  await expectOrder(["other", "task"]);
  press(true);
  await expectOrder([]);
});

function changeTitleElsewhere(server: FakeServer) {
  server.advanceRevision("b", (board) => {
    board.cards.task.title = "Agent edit";
    board.cards.task.updatedAt = 20;
    return board;
  });
  server.bumpVersion("b", boardKey);
  server.bumpVersion("b", "card:task");
}

it.each(["TOUCH_CARD", "SET_CARD_PRIORITY"] as const)(
  "never adopts an unseen writer's title version through %s",
  async (type) => {
    const { result, server, posts } = await openBoard();
    await act(async () => {
      await result.current.loadCardDetail("b", "task");
      await result.current.dispatch({
        type: "UPDATE_CARD",
        cardId: "task",
        title: "Mine",
        at: 10,
      });
    });
    changeTitleElsewhere(server);
    act(() => {
      result.current.dispatch(
        type === "TOUCH_CARD"
          ? { type, cardId: "task", at: 30 }
          : { type, cardId: "task", priority: "high", at: 30 },
      );
    });
    shortcut();
    shortcut();
    await waitFor(() =>
      expect(result.current.board?.cards.task.title).toBe("Agent edit"),
    );
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);
    expect(server.boards.get("b")?.cards.task.title).toBe("Agent edit");
    expect(server.seqOf("b")).toBe(3);
    expect(posts).toHaveLength(2);
    // A fresh edit can be safely undone against the refreshed baseline.
    await act(async () => {
      await result.current.dispatch({
        type: "UPDATE_CARD",
        cardId: "task",
        title: "New edit",
        at: 40,
      });
    });
    shortcut();
    await waitFor(() => expect(server.seqOf("b")).toBe(5));
    expect(server.boards.get("b")?.cards.task.title).toBe("Agent edit");
  },
);

it("detects an intervening edit before even the first receipt and drops queued optimistic steps", async () => {
  const { result, server, posts } = await openBoard();
  changeTitleElsewhere(server);
  act(() => {
    result.current.setCardDueDate("task", dueDate);
    result.current.renameBoard("Renamed");
  });
  shortcut();
  await waitFor(() =>
    expect(result.current.board?.cards.task.title).toBe("Agent edit"),
  );
  expect(result.current.board?.title).toBe("Renamed");
  expect(result.current.canUndo).toBe(false);
  expect(posts).toHaveLength(2);
  expect(server.seqOf("b")).toBe(3);
});

it("waits for the local receipt on a fast Ctrl+Z and refreshes both guards on redo", async () => {
  const { result, server, posts } = await openBoard();
  const release = server.holdNextCommand();
  try {
    act(() => {
      result.current.setCardDueDate("task", dueDate);
    });
    await waitFor(() => expect(server.seqOf("b")).toBe(1));
    shortcut();
    expect(result.current.board?.cards.task.dueDate).toBe(dueDate);
    expect(posts).toHaveLength(1);
  } finally {
    release();
  }
  await waitFor(() => expect(result.current.canRedo).toBe(true));
  expect(result.current.board?.cards.task.dueDate).toBeUndefined();
  expect(posts[1].ifMatchVersions).toEqual({ [boardKey]: 1, "card:task": 1 });
  shortcut(true);
  await waitFor(() => expect(server.seqOf("b")).toBe(3));
  expect(posts[2].ifMatchVersions).toEqual({ [boardKey]: 2, "card:task": 2 });
  expect(result.current.board?.cards.task.dueDate).toBe(dueDate);
  expect(server.boards.get("b")?.cards.task.dueDate).toBe(dueDate);
  expect(new Set(posts.map((post) => post.commandId)).size).toBe(3);
});

it("keeps undo across a comment revision before and after the first command", async () => {
  const summary = api.getBoardSummary.bind(api);
  let comments = 3;
  vi.spyOn(api, "getBoardSummary").mockImplementation(async (...args) => {
    const snapshot = await summary(...args);
    if (comments === 4) snapshot.columns[0].cards[0].lastActorId = "commenter";
    return {
      ...snapshot,
      boardVersion: snapshot.aggregateRevision,
      aggregateRevision: snapshot.aggregateRevision + comments,
    };
  });
  const { result, posts, server } = await openBoard();
  await act(async () => {
    await result.current.dispatch({
      type: "SET_CARD_DUE_DATE",
      cardId: "task",
      dueDate,
      at: 10,
    });
  });
  comments++;
  act(() => result.current.retryReadModel());
  await waitFor(() =>
    expect(result.current.board?.cards.task.lastActorId).toBe("commenter"),
  );
  expect(result.current.canUndo).toBe(true);
  shortcut();
  await waitFor(() => expect(result.current.canRedo).toBe(true));
  expect(posts[1].ifMatchVersions).toEqual({ [boardKey]: 1, "card:task": 1 });
  expect(server.boards.get("b")?.cards.task.dueDate).toBeUndefined();
});

it("keeps the previous receipt when a no-op creates no history step", async () => {
  const { result, server, posts } = await openBoard();
  act(() => {
    result.current.setCardDueDate("task", dueDate);
    result.current.renameBoard("Board");
  });
  shortcut();
  await waitFor(() => expect(server.seqOf("b")).toBe(3));
  expect(posts[2].ifMatchVersions).toEqual({ [boardKey]: 1, "card:task": 1 });
  expect(result.current.board?.cards.task.dueDate).toBeUndefined();
});

it("never authorizes a newer step with an older receipt when the board guard is missing", async () => {
  const { result, server, posts } = await openBoard(2);
  act(() => {
    result.current.renameBoard("Renamed");
    result.current.setCardDueDate("task", dueDate);
  });
  shortcut();
  expect(await screen.findByTestId("toast")).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(server.seqOf("b")).toBe(2);
  expect(result.current.board?.cards.task.dueDate).toBe(dueDate);
  await waitFor(() => expect(result.current.canUndo).toBe(false));
  expect(result.current.canRedo).toBe(false);
});

it("refreshes the guards if another edit joins the queue while Ctrl+Z waits", async () => {
  const { result, server, posts } = await openBoard();
  const release = server.holdNextCommand();
  try {
    act(() => {
      result.current.renameBoard("Renamed");
    });
    await waitFor(() => expect(server.seqOf("b")).toBe(1));
    shortcut();
    act(() => {
      result.current.setCardDueDate("task", dueDate);
    });
  } finally {
    release();
  }
  await waitFor(() => expect(posts).toHaveLength(3));
  expect(posts[2].ifMatchVersions).toEqual({ [boardKey]: 2, "card:task": 1 });
  expect(server.seqOf("b")).toBe(3);
  expect(result.current.board?.cards.task.dueDate).toBeUndefined();
  expect(result.current.board?.title).toBe("Renamed");
});

it.each([false, true])(
  "keeps a new rename undoable across a delayed history 409 (redo=%s)",
  async (redo) => {
    const { result, server, posts } = await openBoard();
    await act(async () => {
      await result.current.dispatch({
        type: "SET_CARD_DUE_DATE",
        cardId: "task",
        dueDate,
        at: 10,
      });
    });
    if (redo) {
      shortcut();
      await waitFor(() => expect(result.current.canRedo).toBe(true));
    }
    const request = globalThis.fetch;
    let release!: () => void;
    const rejected = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      const response = await request(...args);
      if (response.status === 409) await rejected;
      return response;
    });
    server.failNextCommand(409, {
      code: "version_conflict",
      conflict: "version",
    });
    try {
      shortcut(redo);
      await waitFor(() => expect(posts).toHaveLength(redo ? 3 : 2));
      act(() => {
        result.current.renameBoard("Renamed");
      });
    } finally {
      release();
    }
    await waitFor(() => expect(server.boards.get("b")?.title).toBe("Renamed"));
    expect(result.current.board?.cards.task.dueDate).toBe(
      redo ? undefined : dueDate,
    );
    shortcut();
    await waitFor(() => expect(server.boards.get("b")?.title).toBe("Board"));
    expect(posts.at(-1)?.action.type).toBe("RENAME_BOARD");
    expect(result.current.board?.cards.task.dueDate).toBe(
      redo ? undefined : dueDate,
    );
  },
);

it("restores the redo step on 409 and retries with the original versions", async () => {
  const { result, server, posts } = await openBoard();
  act(() => {
    result.current.setCardDueDate("task", dueDate);
  });
  shortcut();
  await waitFor(() => expect(result.current.canRedo).toBe(true));
  server.failNextCommand(409, {
    code: "version_conflict",
    conflict: "version",
    versions: { [boardKey]: 77, "card:task": 77 },
  });
  shortcut(true);
  expect(await screen.findByTestId("toast")).toBeVisible();
  // The toast can commit before renderHook publishes the rolled-back board.
  // canRedo by itself is also true while the optimistic redo is in flight.
  await waitFor(() => {
    expect(posts).toHaveLength(3);
    expect(server.seqOf("b")).toBe(2);
    const task = result.current.board?.cards.task;
    expect(task).toBeDefined();
    expect(task?.dueDate).toBeUndefined();
    expect(result.current.canRedo).toBe(true);
  });
  shortcut(true);
  await waitFor(() => {
    expect(server.seqOf("b")).toBe(3);
    expect(result.current.board?.cards.task.dueDate).toBe(dueDate);
    expect(result.current.canRedo).toBe(false);
  });
  expect(posts.slice(2).map((p) => p.ifMatchVersions)).toEqual([
    { [boardKey]: 2, "card:task": 2 },
    { [boardKey]: 2, "card:task": 2 },
  ]);
});

it("does not undo a foreign change and reloads the committed card on a real version conflict", async () => {
  const { result, server, posts } = await openBoard();
  await act(async () => {
    await result.current.dispatch({
      type: "SET_CARD_DUE_DATE",
      cardId: "task",
      dueDate,
      at: 10,
    });
  });
  server.advanceRevision("b", (board) => {
    board.cards.task.dueDate = dueDate + 1000;
    board.cards.task.updatedAt = 11;
    return board;
  });
  server.bumpVersion("b", boardKey);
  server.bumpVersion("b", "card:task");
  shortcut();
  await waitFor(() =>
    expect(result.current.board?.cards.task.dueDate).toBe(dueDate + 1000),
  );
  expect(posts[1].ifMatchVersions).toEqual({ [boardKey]: 1, "card:task": 1 });
  expect(server.seqOf("b")).toBe(2);
  expect(result.current.canUndo).toBe(false);
  expect(result.current.canRedo).toBe(false);
});

it("waits through the detail preflight and sends only a restore reference without losing the local body", async () => {
  const { result, server, posts } = await openBoard();
  act(() => {
    result.current.deleteCard("task");
  });
  shortcut();
  await waitFor(() => expect(server.seqOf("b")).toBe(2));
  expect(posts[1].action).toEqual({
    type: "RESTORE_CARD",
    boardId: "b",
    at: expect.any(Number),
    commandId: posts[1].commandId,
    card: { id: "task" },
  });
  expect(posts[1].ifMatchVersions).toEqual({ [boardKey]: 1, "card:task": 1 });
  expect(result.current.board?.cards.task.title).toBe("Task");
  expect(server.boards.get("b")?.cards.task.description).toBe("Private body");
  expect(result.current.canRedo).toBe(true);
});

it("keeps redo when the local unarchive receipt and refreshed snapshot agree despite a newer card stamp", async () => {
  const { result, server } = await openBoard();
  const request = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await request(input, init);
      if (
        init?.method === "POST" &&
        JSON.parse(String(init.body)).action.type === "UNARCHIVE_CARD"
      ) {
        server.overwriteBoard("b", (current) => {
          current.cards.task.updatedAt = 2_000_000_000_000;
          return current;
        });
      }
      return response;
    },
  );
  act(() => {
    result.current.archiveCard("task");
  });
  shortcut();
  await waitFor(() =>
    expect(result.current.board?.cards.task.updatedAt).toBe(2_000_000_000_000),
  );
  expect(result.current.canRedo).toBe(true);
  shortcut(true);
  await waitFor(() => expect(server.seqOf("b")).toBe(3));
  expect(server.boards.get("b")?.cards.task.archivedAt).toBeDefined();
});

it("marks recreated metadata only on redo", async () => {
  const { result, server, posts } = await openBoard();
  act(() => {
    result.current.addLabel({ id: "design", name: "Design", color: "red" });
  });
  shortcut();
  await waitFor(() => expect(result.current.canRedo).toBe(true));
  shortcut(true);
  await waitFor(() => expect(server.seqOf("b")).toBe(3));
  expect(posts[0].action).not.toHaveProperty("redo");
  expect(posts[2].action).toMatchObject({
    type: "ADD_LABEL",
    label: { id: "design" },
    redo: true,
  });
  expect(posts[2].ifMatchVersions).toEqual({
    [boardKey]: 2,
    "label:design": 1,
  });
  expect(result.current.board?.labels).toHaveLength(1);
});

it("always reserves a board guard for bulk restores and leaves the complete inverse intact", () => {
  const ids = Array.from({ length: 130 }, (_, i) => String(i));
  const action: BoardAction = {
    type: "RESTORE_COLUMN_CARDS",
    columnId: "todo",
    boardId: "b",
    at: 2,
    commandId: "inverse",
    cards: [],
    cardIds: ids,
  };
  const versions = Object.fromEntries(ids.map((id) => ["card:" + id, 1]));
  expect(desktopHistoryVersions("b", action, versions)).toBeUndefined();
  const guards = desktopHistoryVersions("b", action, {
    ...versions,
    [boardKey]: 7,
    "column:todo": 2,
  })!;
  expect(Object.keys(guards)).toHaveLength(100);
  expect(guards).toMatchObject({
    [boardKey]: 7,
    "column:todo": 2,
    "card:0": 1,
  });
  expect(desktopHistoryAction(action)).toEqual({
    type: "RESTORE_COLUMN_CARDS",
    columnId: "todo",
    boardId: "b",
    at: 2,
    commandId: "inverse",
    cardIds: ids,
  });
  expect(action.cardIds).toHaveLength(130);
});

it("keeps large label assignment snapshots in the reducer only", () => {
  const action: BoardAction = {
    type: "RESTORE_LABEL",
    boardId: "b",
    at: 1,
    commandId: "inverse",
    label: { id: "label", name: "Design", color: "red" },
    index: 0,
    assignments: Array.from({ length: 1_001 }, (_, i) => ({
      cardId: String(i),
      index: 0,
      updatedAt: 1,
    })),
  };
  const wire = desktopHistoryAction(action);
  expect(wire).not.toHaveProperty("assignments");
  expect(wire).toMatchObject({
    type: "RESTORE_LABEL",
    label: { id: "label" },
    index: 0,
  });
  expect(action.assignments).toHaveLength(1_001);
});

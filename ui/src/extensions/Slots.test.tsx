import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App, { createAppRouter } from "@/App";
import { api } from "@/api/client";
import { adminApi } from "@/admin/admin-client";
import {
  adminUser,
  emptyAdminState,
  FakeAdminServer,
} from "@/admin/test/fake-admin-server";
import { FakeServer } from "@/test/fake-server";
import { useBoardActions } from "@/store/BoardContext";
import { CommitStore } from "@/store/commit-store";
import type {
  AppSlots,
  BoardSlotProps,
  SettingsPageProps,
  UserListPageProps,
} from "./contract";
import { prepareSlots, SlotsContext } from "./slots";

const board = {
  id: "board-1",
  title: "Test board",
  columns: [],
  cards: {},
  labels: [],
  createdAt: 1,
  updatedAt: 1,
};
const label = { en: "Test page", ru: "Тестовая страница" };

function visit(path: string, slots: AppSlots) {
  window.history.replaceState({}, "", path);
  const router = createAppRouter();
  const view = render(
    <SlotsContext.Provider value={prepareSlots(slots)}>
      <App router={router} />
    </SlotsContext.Provider>,
  );
  return () => {
    view.unmount();
    router.dispose();
  };
}

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  api.clearAccessToken();
  adminApi.clearAccessToken();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function visibilityStore() {
  let visible = true;
  const listeners = new Set<() => void>();
  return {
    listeners,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => visible,
    hide() {
      visible = false;
      listeners.forEach((notify) => notify());
    },
    show() {
      visible = true;
      listeners.forEach((notify) => notify());
    },
  };
}

it("removes the board action and active panel on a live visibility change", async () => {
  vi.stubGlobal("fetch", new FakeServer([board]).handle);
  const boardVisibility = visibilityStore();
  const dispose = visit("/board/board-1?panel=x-test", {
    boardVisibility,
    boardPanel: {
      key: "x-test",
      label,
      roles: ["ADMIN"],
      load: async () => ({ default: () => <p>Active extension</p> }),
    },
  });
  await screen.findByText("Active extension");
  expect(screen.getByTestId("board-extension-action")).toBeVisible();
  const workspace = screen.getByTestId("board-workspace");
  act(() => boardVisibility.hide());
  expect(screen.queryByTestId("board-extension-action")).toBeNull();
  expect(screen.queryByText("Active extension")).toBeNull();
  expect(workspace).toBeInTheDocument();
  expect(workspace).toHaveAttribute("data-panel-open", "false");
  dispose();
  expect(boardVisibility.listeners.size).toBe(0);
});

it.each(["hidden at entry", "hidden after opening"])(
  "rechecks the deep link after a missed demotion while %s",
  async (state) => {
    const server = new FakeServer([board]);
    vi.stubGlobal("fetch", server.handle);
    const boardVisibility = visibilityStore();
    if (state === "hidden at entry") boardVisibility.hide();
    const page = vi.fn(() => <p>Restricted panel</p>);
    const load = vi.fn(async () => ({ default: page }));
    const dispose = visit("/board/board-1?panel=x-test", {
      boardVisibility,
      boardPanel: { key: "x-test", label, roles: ["ADMIN"], load },
    });
    await screen.findByTestId("header-undo");
    if (state === "hidden after opening") {
      await screen.findByText("Restricted panel");
      act(() => boardVisibility.hide());
      page.mockClear();
      load.mockClear();
    }
    await waitFor(() => expect(server.hasEventStream(board.id)).toBe(true));
    expect(screen.queryByText("Restricted panel")).toBeNull();
    expect(window.location.search).toBe("?panel=x-test");
    const list = vi.spyOn(api, "listBoards");
    server.role = "VIEWER";
    act(() => boardVisibility.show());
    await waitFor(() => expect(list).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId("header-undo")).toBeNull());
    expect(screen.queryByTestId("board-extension-action")).toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
    dispose();
  },
);

it("removes the action from an open compact board menu", async () => {
  const media = window.matchMedia.bind(window);
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...media(query),
    matches: query === "(max-width: 1023px)",
  }));
  vi.stubGlobal("fetch", new FakeServer([board]).handle);
  const boardVisibility = visibilityStore();
  const load = vi.fn(async () => ({ default: () => <div /> }));
  const dispose = visit("/board/board-1", {
    boardVisibility,
    boardPanel: { key: "x-test", label, roles: ["ADMIN"], load },
  });
  await userEvent.click(await screen.findByTestId("board-menu-trigger"));
  const action = await screen.findByRole("menuitem", { name: label.en });
  act(() => boardVisibility.hide());
  expect(action).not.toBeInTheDocument();
  expect(screen.getByRole("menu")).toBeInTheDocument();
  expect(load).not.toHaveBeenCalled();
  dispose();
});

it.each(["", "?account=profile&panel=x-access"])(
  "rechecks a missed demotion when opening over %s and never imports the panel",
  async (query) => {
    const server = new FakeServer([board]);
    vi.stubGlobal("fetch", server.handle);
    const load = vi.fn(async () => ({ default: () => <div /> }));
    const dispose = visit("/board/board-1" + query, {
      boardPanel: { key: "x-access", label, roles: ["ADMIN"], load },
    });
    const action = await screen.findByTestId("board-extension-action");
    server.role = "VIEWER";
    await userEvent.click(action);
    await waitFor(() => expect(screen.queryByTestId("header-undo")).toBeNull());
    expect(screen.queryByTestId("board-extension-action")).toBeNull();
    expect(load).not.toHaveBeenCalled();
    dispose();
  },
);

it("fails closed on focus errors and ignores an older membership response", async () => {
  const server = new FakeServer([board]);
  vi.stubGlobal("fetch", server.handle);
  const load = vi.fn(async () => ({ default: () => <p>Board extension</p> }));
  const dispose = visit("/board/board-1?panel=x-access", {
    boardPanel: { key: "x-access", label, roles: ["ADMIN"], load },
  });
  await screen.findByText("Board extension");
  await waitFor(() => expect(server.hasEventStream(board.id)).toBe(true));
  const old = await api.listBoards();
  const list = vi
    .spyOn(api, "listBoards")
    .mockRejectedValueOnce(new Error("Unavailable"));
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByText("Board extension")).toBeNull());
  expect(screen.queryByTestId("board-extension-action")).toBeNull();
  fireEvent.focus(window);
  await screen.findByText("Board extension");
  const gate = hold();
  list.mockImplementationOnce(async () => {
    await gate.promise;
    return old;
  });
  const update = () =>
    server.publishMembership(board.id, server.account.id, "updated");
  act(update);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
  server.role = "VIEWER";
  act(update);
  await waitFor(() => expect(screen.queryByTestId("header-undo")).toBeNull());
  await act(async () => gate.release());
  expect(screen.queryByTestId("board-extension-action")).toBeNull();
  expect(screen.queryByText("Board extension")).toBeNull();
  dispose();
});

it("keeps card-specific subscriptions independent from board invalidations", async () => {
  const commits = new CommitStore();
  const cards = vi.fn();
  const changes = vi.fn();
  commits.subscribe(cards);
  const unsubscribe = commits.subscribeToChanges(board.id, changes);
  commits.publish("other-board", ["card-1"]);
  commits.publish(board.id, []);
  await Promise.resolve();
  expect(cards.mock.calls).toEqual([["other-board", ["card-1"]]]);
  expect(changes.mock.calls).toEqual([[]]);
  unsubscribe();
  commits.publish(board.id, ["card-2"]);
  await Promise.resolve();
  expect(changes).toHaveBeenCalledTimes(1);
  expect(cards).toHaveBeenLastCalledWith(board.id, ["card-2"]);
});

it("binds reads and change hints to an uninterrupted verified panel", async () => {
  const server = new FakeServer([board]);
  vi.stubGlobal("fetch", server.handle);
  const renderPanel = vi.fn((_props: BoardSlotProps) => <p>Bound panel</p>);
  const dispose = visit("/board/board-1?panel=x-access", {
    boardPanel: {
      key: "x-access",
      label,
      roles: ["ADMIN"],
      load: async () => ({ default: renderPanel }),
    },
  });
  await screen.findByText("Bound panel");
  await waitFor(() => expect(server.hasEventStream(board.id)).toBe(true));
  const { request, subscribeToChanges } = renderPanel.mock.calls.at(-1)![0];
  expect(request).toBeTypeOf("function");
  const changes = vi.fn();
  const unsubscribe = subscribeToChanges!(changes);
  const activity = () =>
    server.publishActivity(board.id, {
      type: "activity",
      id: "comment",
      boardId: board.id,
      cardId: "card-1",
      actorId: "user-2",
      at: 1,
      kind: "comment_added",
      detail: "private details",
    });
  act(activity);
  await waitFor(() => expect(changes.mock.calls).toEqual([[]]));
  act(() => server.publishMembership(board.id, "other", "accepted"));
  await waitFor(() => expect(changes.mock.calls).toEqual([[], []]));
  unsubscribe();
  act(activity);
  const offline = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const list = vi.spyOn(api, "listBoards");
  fireEvent.focus(window);
  fireEvent(document, new Event("visibilitychange"));
  expect(list).not.toHaveBeenCalled();
  expect(screen.getByText("Bound panel")).toBeVisible();
  server.role = "VIEWER";
  offline.mockReturnValue(true);
  fireEvent(window, new Event("online"));
  await waitFor(() => expect(screen.queryByText("Bound panel")).toBeNull());
  expect(list).toHaveBeenCalled();
  await expect(
    request!({ scope: "account", path: "usage" }),
  ).rejects.toMatchObject({ status: 403 });
  expect(changes).toHaveBeenCalledTimes(2);
  dispose();
});

it("drops the offline panel when its session ends", async () => {
  const server = new FakeServer([board]);
  vi.stubGlobal("fetch", server.handle);
  const dispose = visit("/board/board-1?panel=x-access", {
    boardPanel: {
      key: "x-access",
      label,
      roles: ["ADMIN"],
      load: async () => ({ default: () => <p>Last result</p> }),
    },
  });
  await screen.findByText("Last result");
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  api.clearAccessToken();
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByText("Last result")).toBeNull());
  dispose();
});

it("formats a rejected command with only verified details and locale", async () => {
  const server = new FakeServer([board]);
  vi.stubGlobal("fetch", server.handle);
  const quota = {
    version: 1,
    metric: "writes",
    unit: "changes/person/min",
    scope: "account",
    remaining: 0,
  };
  server.failNextCommand(429, {
    retryable: true,
    details: { quota: { ...quota, private: "excluded" } },
  });
  const formatQuotaError = vi.fn(() => "No more changes this minute");
  function Mutate() {
    const actions = useBoardActions();
    return <button onClick={() => actions.addColumn("New")}>Try write</button>;
  }
  const dispose = visit("/board/board-1?panel=x-access", {
    formatQuotaError,
    boardPanel: {
      key: "x-access",
      label,
      roles: ["ADMIN"],
      load: async () => ({ default: Mutate }),
    },
  });
  fireEvent.click(await screen.findByText("Try write"));
  await screen.findByText("No more changes this minute");
  expect(formatQuotaError.mock.calls).toEqual([[quota, "en"]]);
  expect(server.boards.get(board.id)?.columns).toEqual([]);
  dispose();
});

it("preserves the panel draft during a successful focus check", async () => {
  const server = new FakeServer([board]);
  vi.stubGlobal("fetch", server.handle);
  const dispose = visit("/board/board-1?panel=x-access", {
    boardPanel: {
      key: "x-access",
      label,
      roles: ["ADMIN"],
      load: async () => ({
        default: () => <input aria-label="Panel draft" />,
      }),
    },
  });
  const draft = await screen.findByLabelText("Panel draft");
  await userEvent.type(draft, "Keep this");
  const current = await api.listBoards();
  const gate = hold();
  vi.spyOn(api, "listBoards").mockImplementationOnce(async () => {
    await gate.promise;
    return current;
  });
  fireEvent.focus(window);
  await waitFor(() => expect(draft).not.toBeVisible());
  expect(draft).toBeInTheDocument();
  await act(async () => gate.release());
  await waitFor(() => expect(draft).toBeVisible());
  expect(draft).toHaveValue("Keep this");
  dispose();
});

it("drops the previous master's draft before a new OWNER completes verification", async () => {
  const server = new FakeAdminServer();
  vi.stubGlobal("fetch", server.fetchImpl);
  const dispose = visit("/admin/settings?tab=x-test", {
    settingsPage: {
      key: "x-test",
      label,
      roles: ["OWNER"],
      load: async () => ({
        default: () => <input aria-label="Extension draft" />,
      }),
    },
  });
  await userEvent.type(
    await screen.findByLabelText("Extension draft"),
    "a private value",
  );
  const gate = hold();
  server.holds.push({ match: "/admin/auth/me", promise: gate.promise });
  server.state.admins[0] = { ...server.state.admins[0], id: "master-2" };
  server.failNextStatuses.push({ path: "/admin/metrics", status: 401 });
  await act(async () => {
    await adminApi.metrics();
  });
  expect(screen.queryByLabelText("Extension draft")).toBeNull();
  await act(async () => gate.release());
  expect(await screen.findByLabelText("Extension draft")).toHaveValue("");
  dispose();
});

it("loads a board panel only after opening it and drops it on live demotion", async () => {
  const server = new FakeServer([board]);
  server.role = "MEMBER";
  vi.stubGlobal("fetch", server.handle);
  const load = vi.fn(async () => ({
    default: ({ boardId, role }: BoardSlotProps) => (
      <p>
        {boardId} {role}
      </p>
    ),
  }));
  const dispose = visit("/board/board-1?f.q=query", {
    boardPanel: { key: "x-access", label, roles: ["MEMBER"], load },
  });
  const action = await screen.findByTestId("board-extension-action");
  expect(load).not.toHaveBeenCalled();
  act(() => action.focus());
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByText("board-1 MEMBER")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(1);
  expect(window.location.search).toBe("?f.q=query&panel=x-access");
  await waitFor(() => expect(server.hasEventStream(board.id)).toBe(true));
  act(() => {
    server.role = "VIEWER";
    server.publishMembership(board.id, server.account.id, "updated");
  });
  await waitFor(() =>
    expect(screen.queryByTestId("board-extension-action")).toBeNull(),
  );
  expect(screen.queryByText("board-1 MEMBER")).toBeNull();
  expect(screen.getByTestId("board-workspace")).toHaveAttribute(
    "data-panel-open",
    "false",
  );
  dispose();
});

it.each(["archived", "forbidden", "unknown key", "hidden"])(
  "ignores an %s board panel deep link",
  async (reason) => {
    const server = new FakeServer([
      { ...board, archivedAt: reason === "archived" ? 2 : undefined },
    ]);
    if (reason === "forbidden") server.role = "VIEWER";
    vi.stubGlobal("fetch", server.handle);
    const load = vi.fn(async () => ({ default: () => <div /> }));
    const boardVisibility = visibilityStore();
    if (reason === "hidden") boardVisibility.hide();
    const dispose = visit(
      `/board/board-1?archived=1&panel=${reason === "unknown key" ? "x-other" : "x-test"}`,
      {
        boardVisibility,
        boardPanel: { key: "x-test", label, roles: ["ADMIN"], load },
      },
    );
    await screen.findByTestId("board-title");
    expect(load).not.toHaveBeenCalled();
    expect(screen.getByTestId("board-workspace")).toHaveAttribute(
      "data-panel-open",
      "false",
    );
    dispose();
  },
);

it.each([
  ["/admin/settings?tab=x-settings", "x-settings"],
  ["/admin/users", "x-users"],
  ["/admin/users/u-1?tab=x-user", "x-user"],
])("binds requests to the active master page at %s", async (path, key) => {
  const server = new FakeAdminServer({
    ...emptyAdminState(),
    users: [adminUser()],
  });
  vi.stubGlobal("fetch", server.fetchImpl);
  const send = vi.spyOn(adminApi, "requestExtension").mockResolvedValue({});
  const renderPage = vi.fn(({ request }: SettingsPageProps) => (
    <button onClick={() => void request({ method: "GET", path: "mode" })}>
      Read mode
    </button>
  ));
  const page = {
    label,
    roles: ["OWNER"] as const,
    load: async () => ({ default: renderPage }),
  };
  const dispose = visit(path, {
    settingsPage: { ...page, key: "x-settings" },
    userListPage: { ...page, key: "x-users" },
    userPage: { ...page, key: "x-user" },
  });
  const read = await screen.findByRole("button", { name: "Read mode" });
  expect("createUser" in renderPage.mock.calls.at(-1)![0]).toBe(
    key === "x-users",
  );
  expect(send).not.toHaveBeenCalled();
  await userEvent.click(read);
  const input = { method: "GET", path: "mode" };
  expect(send).toHaveBeenCalledWith(key, input, {
    id: server.state.admins[0].id,
    role: "OWNER",
  });
  server.state.admins[0] = { ...server.state.admins[0], id: "master-2" };
  server.failNextStatuses.push({ path: "/admin/metrics", status: 401 });
  await act(async () => {
    await adminApi.metrics();
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "Read mode" }),
  );
  expect(send).toHaveBeenLastCalledWith(key, input, {
    id: "master-2",
    role: "OWNER",
  });
  dispose();
});

async function visitUserList() {
  const server = new FakeAdminServer();
  vi.stubGlobal("fetch", server.fetchImpl);
  const renderList = vi.fn((_props: UserListPageProps) => <p>User list</p>);
  const dispose = visit("/admin/users", {
    userListPage: {
      key: "x-users",
      label,
      roles: ["OWNER"],
      load: async () => ({ default: renderList }),
    },
  });
  await screen.findByText("User list");
  return { server, dispose, props: renderList.mock.calls.at(-1)![0] };
}

it("limits user creation to native fields and the one-time result", async () => {
  const { server, dispose, props } = await visitUserList();
  expect(Object.keys(props).sort()).toEqual([
    "createUser",
    "locale",
    "request",
    "role",
  ]);
  const email = "new@example.com";
  const input = { email, displayName: "New user", role: "OWNER" };
  const { signal } = new AbortController();
  const create = vi.spyOn(adminApi, "createUser");
  await expect(props.createUser(input, { signal })).resolves.toEqual({
    user: { email },
    temporaryPassword: "generated-pass-123",
  });
  expect(create.mock.calls[0][1]?.signal).toBe(signal);
  expect(server.requests.at(-1)).toMatchObject({
    path: "/admin/users",
    method: "POST",
  });
  expect(server.requests.at(-1)?.body).toEqual({
    email,
    displayName: "New user",
  });
  const second = { email: "other@example.com", password: "example-password" };
  await expect(props.createUser(second)).resolves.toEqual({
    user: { email: second.email },
    temporaryPassword: null,
  });
  dispose();
});

it.each(["account", "role"])(
  "rejects a stale user creation on retry and before sending after a master %s change",
  async (change) => {
    const { server, dispose, props } = await visitUserList();
    if (change === "account") server.state.admins[0].id = "master-2";
    else server.sessionRole = "OPERATOR";
    server.failNextStatuses.push({ path: "/admin/users", status: 401 });
    const input = { email: "new@example.com" };
    await act(async () => {
      await expect(props.createUser(input)).rejects.toMatchObject({
        status: 403,
      });
    });
    const override = {
      signal: new AbortController().signal,
      expectedMaster: {
        id: server.state.admins[0].id,
        role: server.sessionRole,
      },
    };
    await expect(props.createUser(input, override)).rejects.toMatchObject({
      status: 403,
    });
    expect(
      server.requests.filter(
        ({ path, method }) => path === "/admin/users" && method === "POST",
      ),
    ).toHaveLength(1);
    dispose();
  },
);

it("checks master rights before resolving a direct user extension", async () => {
  const server = new FakeAdminServer({
    ...emptyAdminState(),
    users: [adminUser()],
  });
  server.sessionRole = "OPERATOR";
  vi.stubGlobal("fetch", server.fetchImpl);
  const load = vi.fn(async () => ({ default: () => <div /> }));
  const dispose = visit("/admin/users/u-1?tab=x-test", {
    userPage: { key: "x-test", label, roles: ["OWNER"], load },
  });
  expect(await screen.findByTestId("admin-user-tab-overview")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.queryByTestId("admin-user-tab-x-test")).toBeNull();
  expect(load).not.toHaveBeenCalled();
  dispose();
});

it("does not render a lazy settings page when the master loses access", async () => {
  const server = new FakeAdminServer();
  vi.stubGlobal("fetch", server.fetchImpl);
  const load = vi.fn(async () => ({
    default: () => <input aria-label="Restricted page" />,
  }));
  const dispose = visit("/admin/settings?tab=x-test", {
    settingsPage: { key: "x-test", label, roles: ["OWNER"], load },
  });
  const draft = await screen.findByLabelText("Restricted page");
  await userEvent.type(draft, "Keep this");
  const first = hold();
  server.holds.push({ match: "/admin/auth/me", promise: first.promise });
  fireEvent.focus(window);
  expect(draft).not.toBeVisible();
  expect(draft.closest("[inert]")).not.toBeNull();
  await act(async () => first.release());
  await waitFor(() => expect(draft).toBeVisible());
  expect(draft).toHaveValue("Keep this");
  expect(draft.closest("[inert]")).toBeNull();
  const second = hold();
  server.holds.push({ match: "/admin/auth/me", promise: second.promise });
  server.sessionRole = "OPERATOR";
  fireEvent.focus(window);
  expect(draft).not.toBeVisible();
  expect(draft.closest("[inert]")).not.toBeNull();
  await act(async () => second.release());
  await waitFor(() => expect(draft).not.toBeInTheDocument());
  expect(screen.queryByTestId("admin-hub-tab-x-test")).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
  dispose();
});

it("keeps a direct settings page unloaded when the authority check fails", async () => {
  const server = new FakeAdminServer();
  server.failNextStatuses.push({ path: "/admin/auth/me", status: 403 });
  vi.stubGlobal("fetch", server.fetchImpl);
  const load = vi.fn(async () => ({ default: () => <div /> }));
  const dispose = visit("/admin/settings?tab=x-test", {
    settingsPage: { key: "x-test", label, roles: ["OWNER"], load },
  });
  await waitFor(() =>
    expect(server.requests.some(({ path }) => path === "/admin/auth/me")).toBe(
      true,
    ),
  );
  expect(screen.getByTestId("admin-hub-tab-x-test")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(load).not.toHaveBeenCalled();
  dispose();
});

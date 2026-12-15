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
import type { AppSlots, BoardSlotProps } from "./contract";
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

it.each(["archived", "forbidden", "unknown key"])(
  "ignores an %s board panel deep link",
  async (reason) => {
    const server = new FakeServer([
      { ...board, archivedAt: reason === "archived" ? 2 : undefined },
    ]);
    if (reason === "forbidden") server.role = "VIEWER";
    vi.stubGlobal("fetch", server.handle);
    const load = vi.fn(async () => ({ default: () => <div /> }));
    const dispose = visit(
      `/board/board-1?archived=1&panel=${reason === "unknown key" ? "x-other" : "x-test"}`,
      {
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

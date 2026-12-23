import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";

import { api } from "@/api/client";
import { AuthContext } from "@/auth/AuthContext";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";
import { BoardProvider, useBoard } from "@/store/BoardContext";
import { emptyBoard, FakeServer } from "@/test/fake-server";
import { bindSession } from "./transport";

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

function LabelProbe() {
  const { board, deleteLabel, undo, canUndo } = useBoard();
  if (!board) return null;
  return (
    <>
      <output aria-label="Board labels">
        {board.labels.map((label) => label.id).join(",")}
      </output>
      <output aria-label="First card">
        {board.cards.first?.labelIds.join(",")}
      </output>
      <output aria-label="Second card">
        {board.cards.second?.labelIds.join(",")}
      </output>
      <button type="button" onClick={() => deleteLabel("design")}>
        Delete label
      </button>
      <button type="button" disabled={!canUndo} onClick={undo}>
        Undo
      </button>
    </>
  );
}

async function openBoard() {
  const board = emptyBoard("b-1", "Board");
  board.labels = [
    { id: "other", name: "Other", color: "red" },
    { id: "design", name: "Design", color: "brand" },
  ];
  board.columns = [
    { id: "todo", title: "Todo", cardIds: ["first", "second"], createdAt: 1 },
  ];
  board.cards.first = {
    id: "first",
    title: "First",
    labelIds: ["other", "design"],
    createdAt: 1,
    updatedAt: 2,
  };
  board.cards.second = {
    id: "second",
    title: "Second",
    labelIds: ["other"],
    createdAt: 1,
    updatedAt: 3,
  };
  const server = new FakeServer([board]);
  // SQLite includes a board version on every successful label mutation.
  server.bumpVersion(board.id, `board:${board.id}`);
  const preflight = vi.spyOn(api, "getLabelAssignments");
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  vi.stubGlobal("fetch", server.handle);
  const session = { port: 3848, accessToken: "a".repeat(43) } as const;
  onTestFinished(bindSession(session));
  api.setAccessToken(session.accessToken);
  const user = await api.me();
  render(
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
          <MemoryRouter initialEntries={["/board/b-1"]}>
            <BoardProvider>
              <LabelProbe />
            </BoardProvider>
          </MemoryRouter>
        </AuthContext.Provider>
      </ToastProvider>
    </I18nProvider>,
  );
  await waitFor(() =>
    expect(screen.getByLabelText("First card")).toHaveTextContent(
      /^other,design$/,
    ),
  );
  return { server, preflight };
}

it("waits for the local delete receipt before undoing all label assignments in order", async () => {
  const { server, preflight } = await openBoard();
  const release = server.holdNextCommandBeforeCommit();
  const posts = () => server.requests.filter(({ method }) => method === "POST");
  try {
    fireEvent.click(screen.getByRole("button", { name: "Delete label" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(screen.getByLabelText("First card")).toHaveTextContent(/^other$/);
    // Only the transaction snapshot knows about this assignment, which
    // arrived after the UI had already recorded its optimistic inverse.
    server.overwriteBoard("b-1", (current) => {
      current.cards.second.labelIds = ["design", "other"];
      return current;
    });
    const undo = screen.getByRole("button", { name: "Undo" });
    expect(undo).toBeEnabled();
    fireEvent.click(undo);
    expect(screen.getByLabelText("Board labels")).toHaveTextContent(/^other$/);
    expect(server.seqOf("b-1")).toBe(0);
  } finally {
    release();
  }
  await waitFor(() => expect(server.seqOf("b-1")).toBe(2));
  expect(preflight).not.toHaveBeenCalled();
  expect(posts()).toMatchObject([
    {
      path: "/api/v1/boards/b-1/commands",
      body: { action: { type: "DELETE_LABEL", labelId: "design" } },
    },
    {
      path: "/api/v1/boards/b-1/commands",
      body: {
        ifMatchVersions: { "board:b-1": 1, "label:design": 1 },
        action: {
          type: "RESTORE_LABEL",
          label: { id: "design", name: "Design", color: "brand" },
          index: 1,
          assignments: [
            { cardId: "second", index: 0 },
            { cardId: "first", index: 1 },
          ],
        },
      },
    },
  ]);
  expect(screen.getByLabelText("First card")).toHaveTextContent(
    /^other,design$/,
  );
  expect(screen.getByLabelText("Second card")).toHaveTextContent(
    /^design,other$/,
  );
  expect(server.boards.get("b-1")?.cards).toMatchObject({
    first: { labelIds: ["other", "design"] },
    second: { labelIds: ["design", "other"] },
  });
});

it("rolls back a rejected desktop label deletion without leaving an undo step", async () => {
  const { server, preflight } = await openBoard();
  server.failNextCommand(400, { code: "invalid_command" });
  fireEvent.click(screen.getByRole("button", { name: "Delete label" }));
  expect(screen.getByLabelText("Board labels")).toHaveTextContent(/^other$/);
  await waitFor(() =>
    expect(screen.getByLabelText("First card")).toHaveTextContent(
      /^other,design$/,
    ),
  );
  expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
  expect(preflight).not.toHaveBeenCalled();
  expect(
    server.requests.filter(({ method }) => method === "POST"),
  ).toHaveLength(1);
  expect(server.seqOf("b-1")).toBe(0);
});

import type {
  ActivityFeedEntry,
  Board,
  CommandRequest,
  CommandResponse,
} from "@janosik/shared";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";

import { api } from "@/api/client";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { emptyBoard, type FakeServer } from "@/test/fake-server";
import { desktopCardServer, desktopPanel } from "./card-test-fixture";
import DesktopWorkspace from "./DesktopWorkspace";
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

const at = 1_700_000_000_000;
const cursor = `${at}:c:2`;
const activityPath = "/api/v1/cards/live/activity";
function event(seq: number): ActivityFeedEntry {
  return {
    id: `event-${seq}`,
    seq,
    source: "command",
    type: "MOVE_CARD",
    at,
    actorId: `person-${seq}`,
    actorName: `Actor ${seq}`,
    cardId: "live",
  };
}

async function openDesktop(
  count = 0,
  viewer = false,
  other?: Board,
  beforeArchivePage?: (server: FakeServer) => void,
) {
  const board = emptyBoard("b", "Project");
  board.columns = [
    { id: "todo", title: "Todo", cardIds: ["live"], createdAt: 1 },
  ];
  board.cards.live = {
    id: "live",
    title: "Active task",
    labelIds: [],
    createdAt: 1,
    updatedAt: 2,
  };
  const titles = Array.from({ length: count }, (_, index) => {
    const id = "a-" + String(count - index).padStart(3, "0");
    const title = "Archived " + id;
    board.cards[id] = {
      ...board.cards.live,
      id,
      title,
      archivedAt: at,
      archivedFromColumnId: "todo",
    };
    return title;
  });
  const server = desktopCardServer(other ? [board, other] : [board]);
  if (viewer) server.role = "VIEWER";
  const urls: URL[] = [];
  const posts: CommandRequest[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    urls.push(url);
    if (url.pathname === activityPath) {
      const title = server.boards.get(board.id)!.cards.live.title;
      const items = [event(3), event(2)];
      if (title !== "Active task") {
        items.unshift({
          ...event(4),
          type: "UPDATE_CARD",
          changes: [{ field: "title", from: "Active task", to: title }],
        });
      }
      // The boundary row repeats. Equal timestamps must not collapse distinct events.
      return Response.json(
        url.searchParams.get("cursor") === cursor
          ? { items: [event(2), event(1)], nextCursor: null }
          : { items, nextCursor: cursor },
      );
    }
    if (url.searchParams.get("archived") === "1") {
      beforeArchivePage?.(server);
      beforeArchivePage = undefined;
    }
    const response = await server.handle(input, init);
    if (init?.method !== "POST" || !response.ok) return response;
    posts.push(JSON.parse(String(init.body)));
    // Desktop includes the board version alongside every mutated card.
    server.bumpVersion(board.id, "board:b");
    const receipt: CommandResponse = await response.json();
    receipt.versions["board:b"] = server.versionOf(board.id, "board:b")!;
    return Response.json(receipt);
  };
  vi.stubGlobal("fetch", request);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const session = { port: 3848, accessToken: "a".repeat(43) } as const;
  onTestFinished(bindSession(session));
  api.setAccessToken(session.accessToken);
  const owner = await api.me();
  render(
    <I18nProvider>
      <ThemeProvider>
        <DesktopWorkspace owner={owner} />
      </ThemeProvider>
    </I18nProvider>,
  );
  await screen.findByText("Todo");
  return { urls, posts, titles, server };
}

it("loads activity on demand and appends the next same-time events once", async () => {
  const comments = vi.spyOn(api, "listComments");
  const attachments = vi.spyOn(api, "listAttachments");
  const { urls } = await openDesktop(0, true);
  const user = userEvent.setup();
  await user.click(screen.getByTestId("card-title"));
  const dialog = within(await desktopPanel());
  const toggle = await dialog.findByTestId("activity-toggle");
  expect(toggle).toHaveAccessibleName("Activity");
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  const pages = () => urls.filter((url) => url.pathname === activityPath);
  expect(pages()).toHaveLength(0);
  expect(comments).not.toHaveBeenCalled();
  await user.click(toggle);
  await user.click(await dialog.findByTestId("activity-tab-history"));
  await user.click(await dialog.findByTestId("history-show-older"));
  await dialog.findByText("Actor 1");
  const rows = dialog.getAllByTestId("history-entry");
  expect(rows).toHaveLength(3);
  rows.forEach((row, index) =>
    expect(row).toHaveTextContent("Actor " + (3 - index)),
  );
  expect(dialog.queryByTestId("history-show-older")).toBeNull();
  expect(pages().map((url) => Object.fromEntries(url.searchParams))).toEqual([
    { limit: "50" },
    { limit: "50", cursor },
  ]);
  expect(comments).toHaveBeenCalledOnce();
  expect(attachments).toHaveBeenCalledWith("live");
  expect(dialog.queryByTestId("card-attachments-upload")).toBeNull();
});

it("refreshes expanded history after a committed edit without reopening the card", async () => {
  const { server } = await openDesktop();
  fireEvent.click(screen.getByTestId("card-title"));
  const dialog = within(await desktopPanel());
  const title = await dialog.findByLabelText("Title");
  fireEvent.click(await dialog.findByTestId("activity-toggle"));
  fireEvent.click(await dialog.findByTestId("activity-tab-history"));
  await dialog.findByText("Actor 3");
  const release = server.holdNextCommandBeforeCommit();
  try {
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Retitled" } });
    fireEvent.blur(title);
    await waitFor(() =>
      expect(server.requests.some(({ method }) => method === "POST")).toBe(
        true,
      ),
    );
    expect(dialog.queryByTestId("history-diff")).toBeNull();
  } finally {
    release();
  }
  expect(await dialog.findByTestId("history-diff")).toHaveTextContent(
    "Retitled",
  );
  expect(dialog.getAllByTestId("history-entry")).toHaveLength(3);
});

it("isolates archive rows and card history when switching boards", async () => {
  const other = emptyBoard("other", "Other project");
  other.columns = [{ id: "doing", title: "Doing", cardIds: [], createdAt: 1 }];
  other.cards.remote = {
    id: "remote",
    title: "Other task",
    labelIds: [],
    createdAt: 1,
    updatedAt: 2,
    archivedAt: at,
    archivedFromColumnId: "doing",
  };
  const { server, urls } = await openDesktop(1, true, other);
  server.seedActivity("remote", [{ ...event(7), cardId: "remote" }]);
  const openArchive = () =>
    fireEvent.click(screen.getByRole("button", { name: "Card archive" }));
  openArchive();
  const archive = within(await screen.findByTestId("archive-workspace-panel"));
  expect(await archive.findByTestId("archive-row-title")).toHaveTextContent(
    "Archived a-001",
  );
  fireEvent.click(archive.getByRole("button", { name: "Close" }));
  fireEvent.change(screen.getByRole("combobox"), {
    target: { value: "other" },
  });
  await screen.findByText("Doing");
  openArchive();
  const row = await screen.findByTestId("archive-row-title");
  expect(row).toHaveTextContent("Other task");
  fireEvent.click(row);
  const card = within(await desktopPanel());
  fireEvent.click(await card.findByTestId("activity-toggle"));
  fireEvent.click(await screen.findByTestId("activity-tab-history"));
  expect(await screen.findByText("Actor 7")).toBeVisible();
  expect(
    urls
      .filter(({ pathname }) => pathname.endsWith("/activity"))
      .map(({ pathname }) => pathname),
  ).toEqual(["/api/v1/cards/remote/activity"]);
});

it("pages through equal archive timestamps, restores the last row and undoes the same card", async () => {
  const { urls, titles, posts, server } = await openDesktop(51);
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Card archive" });
  await user.click(trigger);
  const archive = within(await screen.findByTestId("archive-workspace-panel"));
  await archive.findByText("Project · 51 cards");
  const pages = urls.filter((url) => url.searchParams.get("archived") === "1");
  expect(pages).toHaveLength(1);
  expect(pages[0].pathname).toBe("/api/v1/boards/b/cards");
  expect(pages[0].searchParams.get("cursor")).toBeTruthy();
  const visible: string[] = [];
  const next = archive.getByRole("button", { name: "Next page" });
  for (;;) {
    visible.push(
      ...archive
        .getAllByTestId("archive-row-title")
        .map((row) => row.textContent!),
    );
    if (next.hasAttribute("disabled")) break;
    fireEvent.click(next);
  }
  expect(visible).toEqual(titles);
  const last = archive.getAllByTestId("archive-row").at(-1)!;
  await user.click(within(last).getByTestId("archive-restore"));
  await user.click(await screen.findByRole("menuitem", { name: "Todo" }));
  await waitFor(() => expect(server.seqOf("b")).toBe(1));
  await user.click(archive.getByRole("button", { name: "Close" }));
  await user.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(server.seqOf("b")).toBe(2));
  expect(posts).toMatchObject([
    {
      action: {
        type: "UNARCHIVE_CARD",
        boardId: "b",
        cardId: "a-001",
        columnId: "todo",
      },
    },
    {
      action: { type: "ARCHIVE_CARD", boardId: "b", cardId: "a-001" },
      ifMatchVersions: { "board:b": 1, "card:a-001": 1 },
    },
  ]);
  expect(server.boards.get("b")?.cards["a-001"].archivedAt).toBe(at);
  await user.click(trigger);
  expect(await screen.findByText("Project · 51 cards")).toBeVisible();
});

it("keeps the archive readable to a viewer without restore or delete controls", async () => {
  await openDesktop(1, true);
  fireEvent.click(screen.getByRole("button", { name: "Card archive" }));
  const row = await screen.findByTestId("archive-row");
  expect(within(row).queryByTestId("archive-restore")).toBeNull();
  expect(within(row).queryByTestId("archive-delete")).toBeNull();
  fireEvent.click(within(row).getByTestId("archive-row-title"));
  expect(
    await within(await desktopPanel()).findByLabelText("Title"),
  ).toHaveValue("Archived a-001");
});

it("reloads the summary when an agent restores the last archive row during paging", async () => {
  const { urls } = await openDesktop(51, false, undefined, (server) => {
    server.advanceRevision("b", (board) => {
      const row = board.cards["a-001"];
      delete row.archivedAt;
      delete row.archivedFromColumnId;
      board.columns[0].cardIds.push(row.id);
      return board;
    });
  });
  await screen.findByText("Archived a-001");
  expect(urls.filter((url) => url.pathname.endsWith("/summary"))).toHaveLength(
    2,
  );
  fireEvent.click(screen.getByRole("button", { name: "Card archive" }));
  const archive = within(await screen.findByTestId("archive-workspace-panel"));
  await archive.findByText("Project · 50 cards");
  expect(archive.queryByText("Loading…")).toBeNull();
});

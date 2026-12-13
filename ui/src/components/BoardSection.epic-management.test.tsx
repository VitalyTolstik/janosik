import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "@janosik/shared";
import { LIMITS } from "@janosik/shared";

import { api } from "@/api/client";
import { BoardSection } from "@/components/BoardSection";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { I18nProvider } from "@/i18n";
import { routes } from "@/routes";
import { BoardProvider, useBoard } from "@/store/BoardContext";
import { FakeServer } from "@/test/fake-server";

// The epic form hosts the same MDX editor as card details. Lexical cannot be
// typed into in jsdom, so edit surfaces fall back to a textarea; read-only
// surfaces keep the real renderer for the markdown assertions below.
vi.mock("@/components/editor/DescriptionEditor", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/components/editor/DescriptionEditor")
    >();
  const { createDescriptionEditorMock } =
    await import("@/test/description-editor-mock");
  return {
    ...actual,
    DescriptionEditor: createDescriptionEditorMock(actual.DescriptionEditor),
  };
});

function BoardProbe() {
  const { board, undo } = useBoard();
  const { pathname, search } = useLocation();
  return (
    <>
      <output data-testid="board-probe">{JSON.stringify(board)}</output>
      <output data-testid="board-location">{pathname + search}</output>
      <button type="button" onClick={undo}>
        Undo command
      </button>
    </>
  );
}

function renderBoard(path = "/board/e4-board") {
  return render(
    <I18nProvider>
      <ToastProvider>
        <TooltipProvider>
          <MemoryRouter initialEntries={[path]}>
            <BoardProvider>
              <BoardBackgroundProvider>
                <BoardGlassProvider>
                  <BoardSection />
                  <BoardProbe />
                </BoardGlassProvider>
              </BoardBackgroundProvider>
            </BoardProvider>
          </MemoryRouter>
        </TooltipProvider>
      </ToastProvider>
    </I18nProvider>,
  );
}

function mountedBoard(board: Board, path?: string) {
  localStorage.setItem("janosik-boards", JSON.stringify([board]));
  return renderBoard(path);
}

/** Server mode: the summary omits the epic description, so the dialog reads it. */
function mountedServerBoard(
  board: Board,
  role: "ADMIN" | "MEMBER" | "VIEWER" = "ADMIN",
  path?: string,
) {
  const server = new FakeServer([board]);
  server.role = role;
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  api.clearAccessToken();
  api.onAuthLost = null;
  vi.stubGlobal("fetch", server.handle);
  return { server, ...renderBoard(path) };
}

function snapshot(): Board {
  return JSON.parse(screen.getByTestId("board-probe").textContent ?? "null");
}

const ANNA = "anna";

function epicBoard(): Board {
  return {
    id: "e4-board",
    title: "Release",
    columns: [
      {
        id: "backlog",
        title: "Backlog",
        cardIds: ["b1", "b2", "tax", "loose"],
        createdAt: 1,
      },
      { id: "doing", title: "Doing", cardIds: ["d1"], createdAt: 1 },
      {
        id: "done",
        title: "Done",
        cardIds: ["shipped", "b3"],
        createdAt: 1,
      },
    ],
    cards: {
      b1: {
        id: "b1",
        title: "Retry declined payments",
        issueKey: "CR-001",
        epicId: "active",
        labelIds: ["blue"],
        createdAt: 1,
        updatedAt: 1,
      },
      b2: {
        id: "b2",
        title: "Add a checkout timeout",
        epicId: "active",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
      b3: {
        id: "b3",
        title: "Audit webhook retries",
        epicId: "active",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
      d1: {
        id: "d1",
        title: "Refresh retry metrics",
        epicId: "active",
        labelIds: ["blue"],
        createdAt: 1,
        updatedAt: 1,
      },
      shipped: {
        id: "shipped",
        title: "Document retry policy",
        epicId: "active",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
      tax: {
        id: "tax",
        title: "Update tax help text",
        epicId: "complete",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
      loose: {
        id: "loose",
        title: "Ordinary card",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
    },
    labels: [{ id: "blue", name: "Checkout", color: "blue" }],
    epics: [
      {
        id: "active",
        title: "Checkout reliability",
        description: "Retry-safe payments across the checkout.",
        color: "rose",
        status: "active",
        position: 0,
        ownerId: ANNA,
        startDate: new Date(2026, 11, 1, 12).getTime(),
        dueDate: new Date(2026, 11, 12, 12).getTime(),
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "complete",
        title: "Tax settings",
        color: "rose",
        status: "completed",
        position: 1,
        completedAt: 2,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    createdAt: 1,
    updatedAt: 1,
  };
}

function epicTile(title: string) {
  return screen
    .getAllByTestId("backlog-epic")
    .find((tile) => tile.textContent?.includes(title))!;
}

function disclosure(title: string) {
  return within(epicTile(title)).getByRole("button", {
    name: /^(Expand|Collapse)/,
  });
}

async function selectDetailAction(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement,
  name: string,
) {
  await user.click(
    within(dialog).getByRole("button", { name: "Epic actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name }));
}

async function openDetailFromMenu(
  user: ReturnType<typeof userEvent.setup>,
  title: string,
) {
  const tile = epicTile(title);
  await user.click(within(tile).getByRole("button", { name: /Epic menu/ }));
  const menu = await screen.findByRole("dialog", { name: `Cards in ${title}` });
  await user.click(within(menu).getByTestId("epic-menu-open"));
  return screen.findByRole("dialog", { name: title });
}

beforeEach(() => {
  localStorage.clear();
  document.title = "Janosik";
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("epic deeplinks", () => {
  it("copies the epic key link without toggling or opening the tile", async () => {
    const user = userEvent.setup();
    const board = epicBoard();
    board.epics![0].issueNumber = 18;
    mountedBoard(board);
    const tile = epicTile("Checkout reliability");
    const expanded = tile.getAttribute("data-epic-expanded");
    await user.click(within(tile).getByTestId("board-copy-epic-link"));
    expect(await navigator.clipboard.readText()).toBe(
      window.location.origin + "/board/e4-board?epicKey=EP-18",
    );
    expect(tile).toHaveAttribute("data-epic-expanded", expanded);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("copies a canonical link from the right-click menu and keeps the board URL and focus", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    const path = "/board/e4-board?f.hasEpic=1";
    mountedBoard(epicBoard(), path);
    const tile = epicTile("Checkout reliability");
    await user.pointer({ target: tile, keys: "[MouseRight]" });
    const menu = await screen.findByRole("dialog", {
      name: "Cards in Checkout reliability",
    });
    await user.click(within(menu).getByRole("button", { name: "Copy link" }));

    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      `${window.location.origin}/board/e4-board?epic=active`,
    );
    expect(await screen.findByText("Epic link copied")).toBeVisible();
    expect(screen.getByTestId("board-location")).toHaveTextContent(path);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() =>
      expect(
        within(epicTile("Checkout reliability")).getByTestId("epic-tile-menu"),
      ).toHaveFocus(),
    );
  });

  it("opens a new tab only for a middle auxclick, and left click opens detail here", async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    mountedBoard(epicBoard());
    const title = within(epicTile("Checkout reliability")).getByRole("button", {
      name: "Checkout reliability",
    });
    fireEvent(title, new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(open).not.toHaveBeenCalled();
    fireEvent(title, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(open).toHaveBeenCalledExactlyOnceWith(
      `${window.location.origin}/board/e4-board?epic=active`,
      "_blank",
      "noopener,noreferrer",
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(title);
    await screen.findByRole("dialog", { name: "Checkout reliability" });
    expect(open).toHaveBeenCalledOnce();
    expect(screen.getByTestId("board-location")).toHaveTextContent(
      "/board/e4-board?epic=active",
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(title).toHaveFocus());
  });

  it("offers a keyboard-reachable copy button on the key row and reports fallback failure", async () => {
    const user = userEvent.setup();
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new Error("Clipboard unavailable"));
    mountedBoard(epicBoard(), "/board/e4-board?epic=active");
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    const copy = within(detail).getByRole("button", { name: "Copy link" });
    expect(copy.parentElement).toContainElement(
      within(detail).getByText("EP-1"),
    );

    await user.tab();
    expect(copy).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Copy link");
    await user.keyboard("{Enter}");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      `${window.location.origin}/board/e4-board?epic=active`,
    );
    expect(await within(detail).findByRole("status")).toHaveTextContent(
      "Could not copy the epic link",
    );
    expect(screen.getByTestId("toast")).toHaveAttribute(
      "data-variant",
      "error",
    );
    expect(copy).toHaveFocus();
    expect(screen.getByTestId("board-location")).toHaveTextContent(
      "?epic=active",
    );
  });

  it("resolves an encoded epic ID outside the filtered backlog and clears only the detail parameter", async () => {
    const user = userEvent.setup();
    const board = epicBoard();
    const id = "release & tax";
    board.epics![1].id = id;
    const path = routes.epic(board.id, id);
    expect(path).toBe("/board/e4-board?epic=release%20%26%20tax");
    mountedBoard(board, `${path}&f.q=unmatched`);

    const detail = await screen.findByRole("dialog", { name: "Tax settings" });
    await user.click(within(detail).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(detail).not.toBeInTheDocument());
    expect(screen.getByTestId("board-location")).toHaveTextContent(
      /^\/board\/e4-board\?f\.q=unmatched$/,
    );
    expect(document.activeElement).not.toBe(document.body);
  });

  it("drops a stale epic ID and reports it without opening a dialog", async () => {
    mountedBoard(epicBoard(), "/board/e4-board?epic=missing&f.hasEpic=1");
    expect(
      await screen.findByText("Epic not found on this board"),
    ).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("board-location")).toHaveTextContent(
      /^\/board\/e4-board\?f\.hasEpic=1$/,
    );
  });

  it("resolves a VIEWER's direct link after the server board loads", async () => {
    mountedServerBoard(epicBoard(), "VIEWER", "/board/e4-board?epic=active");
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(
      await within(detail).findByText(
        "Retry-safe payments across the checkout.",
      ),
    ).toBeVisible();
    expect(
      within(detail).getByRole("button", { name: "Copy link" }),
    ).toBeVisible();
    expect(
      within(detail).queryByRole("button", { name: "Epic actions" }),
    ).toBeNull();
  });
});

async function axeViolations(context: Element | Document) {
  const results = await axe.run(context, {
    rules: { "color-contrast": { enabled: false } },
  });
  return results.violations.map(
    (violation) =>
      `${violation.id}: ${violation.nodes
        .map((node) => node.target.join(" "))
        .join(", ")}`,
  );
}

describe("E4 epic management", () => {
  it("creates an epic with a description, dates, owner and first subtask and returns focus", async () => {
    const user = userEvent.setup();
    mountedBoard({
      ...epicBoard(),
      epics: undefined,
    });
    expect(screen.queryByTestId("epic-list-trigger")).toBeNull();
    expect(screen.queryByTestId("backlog-epic")).toBeNull();
    const trigger = screen.getByTestId("epic-new-trigger");
    // `epic.newAction` already starts with "+": the footer must not draw a
    // second decorative plus in front of it.
    expect(trigger.querySelector("svg")).toBeNull();
    expect(trigger).toHaveTextContent(/^\+ Epic$/);
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "New epic" });
    await user.type(
      within(dialog).getByLabelText("Epic title"),
      "Search revamp",
    );
    await user.type(
      within(dialog).getByLabelText("Description"),
      "Make results relevant.",
    );
    expect(within(dialog).getByTestId("epic-form-start")).toBeVisible();
    expect(within(dialog).getByTestId("epic-form-due")).toBeVisible();
    await user.type(
      within(dialog).getByLabelText("First subtask (optional)"),
      "Draft the query plan",
    );
    await user.click(within(dialog).getByTestId("epic-form-submit"));

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "New epic" }),
      ).not.toBeInTheDocument(),
    );
    const stored = snapshot();
    const created = stored.epics?.find(
      (epic) => epic.title === "Search revamp",
    );
    expect(created).toMatchObject({
      title: "Search revamp",
      description: "Make results relevant.",
      status: "active",
      color: "rose",
    });
    const child = Object.values(stored.cards).find(
      (card) => card.title === "Draft the query plan",
    );
    expect(child?.epicId).toBe(created?.id);
    expect(stored.columns[0].cardIds).toContain(child?.id);
    expect(trigger).toHaveFocus();
  });

  it("shows detail grouping, metadata and the completed-with-open banner, then reopens", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    await user.click(disclosure("Checkout reliability"));
    const showAll = screen.getByRole("button", {
      name: /Show all cards in Checkout reliability/,
    });
    expect(showAll).toBeVisible();
    await user.click(showAll);
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(within(detail).getByText("EP-1")).toBeVisible();
    expect(within(detail).getByText("2 of 5 done")).toBeVisible();
    expect(
      await within(detail).findByText(
        "Retry-safe payments across the checkout.",
      ),
    ).toBeVisible();
    const groups = within(detail).getAllByTestId("epic-column-group");
    expect(groups.map((group) => group.textContent)).toEqual([
      expect.stringContaining("Backlog"),
      expect.stringContaining("Doing"),
      expect.stringContaining("Done"),
    ]);
    expect(
      within(groups[1]).getByRole("button", { name: /Doing/ }),
    ).toHaveAttribute("aria-expanded", "true");
    await user.click(
      within(groups[0]).getByRole("button", { name: /Backlog/ }),
    );
    const child = within(detail).getByRole("link", {
      name: /CR-001.*Retry declined payments/,
    });
    expect(child).toBeVisible();
    expect(child).toHaveAttribute("href", "/board/e4-board?card=b1");
    const labels = within(detail).getByRole("list", { name: "Labels" });
    expect(within(labels).getAllByText("Checkout")).toHaveLength(1);

    await selectDetailAction(user, detail, "Complete epic");
    const complete = await screen.findByRole("dialog", {
      name: "Complete Checkout reliability?",
    });
    expect(complete).toHaveTextContent(
      "3 of 5 subtasks are not done. Complete anyway?",
    );
    await user.click(
      within(complete).getByRole("button", { name: "Complete" }),
    );
    await waitFor(() =>
      expect(
        within(detail).getByTestId("epic-completed-open"),
      ).toHaveTextContent("Completed with 3 open subtasks"),
    );
    await waitFor(() =>
      expect(detail.contains(document.activeElement)).toBe(true),
    );
    expect(within(detail).getByText("Completed")).toBeVisible();
    await selectDetailAction(user, detail, "Reopen");
    await waitFor(() =>
      expect(
        within(detail).queryByTestId("epic-completed-open"),
      ).not.toBeInTheDocument(),
    );
    expect(within(detail).getByText("Active")).toBeVisible();

    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Checkout reliability" }),
      ).not.toBeInTheDocument(),
    );
    expect(
      within(epicTile("Checkout reliability")).getByTestId("epic-tile-menu"),
    ).toHaveFocus();
  });

  it("completes with open work: the open cards flatten and no card disappears", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    const tile = epicTile("Checkout reliability");
    await user.click(within(tile).getByRole("button", { name: /Epic menu/ }));
    const menu = await screen.findByRole("dialog", {
      name: "Cards in Checkout reliability",
    });
    await user.click(within(menu).getByTestId("epic-menu-complete"));
    const complete = await screen.findByRole("dialog", {
      name: "Complete Checkout reliability?",
    });
    await user.click(
      within(complete).getByRole("button", { name: "Complete" }),
    );

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Checkout reliability" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Retry declined payments")).toBeVisible();
    expect(screen.getByText("Audit webhook retries")).toBeVisible();
    expect(document.querySelector('[data-epic-child="active"]')).toBeNull();
    expect(
      document.querySelector('[data-card-href] [data-testid="card-epic-chip"]'),
    ).toBeTruthy();
    const fold = screen.getByRole("button", { name: "Completed epics (2)" });
    await user.click(fold);
    expect(epicTile("Checkout reliability")).toHaveAttribute(
      "data-epic-completed",
    );
    expect(epicTile("Checkout reliability")).toHaveTextContent("3 open");
  });

  it("opens a child card from the detail and hands focus to its dialog", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    await user.click(
      within(epicTile("Checkout reliability")).getByRole("button", {
        name: "Checkout reliability",
      }),
    );
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    await user.click(within(detail).getByRole("button", { name: /Backlog/ }));
    await user.click(
      within(detail)
        .getAllByTestId("epic-detail-child")
        .find((row) => row.textContent?.includes("Retry declined payments"))!,
    );
    expect(
      screen.queryByRole("dialog", { name: "Checkout reliability" }),
    ).not.toBeInTheDocument();
    expect(
      await screen.findByRole("dialog", { name: "Card details" }),
    ).toBeVisible();
  });

  it("deletes with a soft delete and undo restores the grouping", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    const tile = epicTile("Checkout reliability");
    expect(document.querySelector('[data-epic-child="active"]')).toBeNull();
    await user.click(within(tile).getByRole("button", { name: /Epic menu/ }));
    const menu = await screen.findByRole("dialog", {
      name: "Cards in Checkout reliability",
    });
    await user.click(within(menu).getByTestId("epic-menu-delete"));
    const confirm = await screen.findByRole("dialog", {
      name: "Delete Checkout reliability?",
    });
    expect(confirm).toHaveTextContent(
      "5 cards stay in their columns and render as unassigned. Undo restores the grouping. 3 of them are still open.",
    );
    await user.click(
      within(confirm).getByRole("button", { name: "Delete epic" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("Checkout reliability"),
      ).not.toBeInTheDocument(),
    );
    const afterDelete = snapshot();
    expect(afterDelete.epics?.map((epic) => epic.id)).toEqual(["complete"]);
    expect(afterDelete.cards.b1.epicId).toBe("active");
    expect(screen.getByText("Retry declined payments")).toBeVisible();
    expect(screen.getByText("Audit webhook retries")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Undo command" }));
    expect(epicTile("Checkout reliability")).toBeVisible();
    await user.click(disclosure("Checkout reliability"));
    expect(document.querySelector('[data-epic-child="active"]')).not.toBeNull();
    expect(screen.getByText("Retry declined payments")).toBeVisible();
  });

  it("edits in the detail modal with one UPDATE_EPIC undo step", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    const detail = await openDetailFromMenu(user, "Checkout reliability");
    await selectDetailAction(user, detail, "Edit epic");
    const title = within(detail).getByLabelText("Epic title");
    await user.clear(title);
    await user.type(title, "Checkout resilience");
    const description = within(detail).getByLabelText("Description");
    await user.clear(description);
    await user.type(description, "Retries everywhere.");
    await user.click(within(detail).getByTestId("epic-form-submit"));
    await waitFor(() =>
      expect(
        within(detail).getByText("Checkout resilience", { selector: "h2" }),
      ).toBeVisible(),
    );
    let stored = snapshot();
    expect(stored.epics?.find((epic) => epic.id === "active")).toMatchObject({
      title: "Checkout resilience",
      description: "Retries everywhere.",
    });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Checkout resilience" }),
      ).not.toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "Undo command" }));
    stored = snapshot();
    expect(stored.epics?.find((epic) => epic.id === "active")).toMatchObject({
      title: "Checkout reliability",
      description: "Retry-safe payments across the checkout.",
    });
  });

  it("restores a server summary epic's description after undo", async () => {
    const user = userEvent.setup();
    // The server summary omits descriptions; the dialog loads this one.
    mountedServerBoard(epicBoard(), "ADMIN", "/board/e4-board?epic=active");
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(
      await within(detail).findByText(
        "Retry-safe payments across the checkout.",
      ),
    ).toBeVisible();
    await selectDetailAction(user, detail, "Edit epic");
    const description = within(detail).getByLabelText("Description");
    await user.clear(description);
    await user.type(description, "Retries everywhere.");
    await user.click(within(detail).getByTestId("epic-form-submit"));
    expect(
      await within(detail).findByText("Retries everywhere."),
    ).toBeVisible();
    fireEvent.click(screen.getByText("Undo command"));
    await waitFor(() =>
      expect(
        snapshot().epics?.find((epic) => epic.id === "active"),
      ).toMatchObject({
        title: "Checkout reliability",
        description: "Retry-safe payments across the checkout.",
      }),
    );
    // The read-only MDX view must follow the restored body, not just the
    // store: MDXEditor seeds itself once per mount.
    expect(
      await within(detail).findByText(
        "Retry-safe payments across the checkout.",
      ),
    ).toBeVisible();
  });

  it("opens the same edit form from the tile menu", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    const tile = epicTile("Checkout reliability");
    await user.click(within(tile).getByRole("button", { name: /Epic menu/ }));
    const menu = await screen.findByRole("dialog", {
      name: "Cards in Checkout reliability",
    });
    await user.click(within(menu).getByTestId("epic-menu-edit"));
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(within(detail).getByTestId("epic-form-title")).toHaveValue(
      "Checkout reliability",
    );
  });

  it("shows the empty state and opens Backlog when the first subtask is added", async () => {
    const user = userEvent.setup();
    const board = epicBoard();
    board.columns[0].cardIds = [];
    board.cards = {};
    board.epics = [
      {
        id: "empty",
        title: "Empty epic",
        color: "rose",
        status: "active",
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    mountedBoard(board);
    const tile = epicTile("Empty epic");
    expect(tile).toHaveTextContent("0 of 0 done");
    const detail = await openDetailFromMenu(user, "Empty epic");
    expect(
      within(detail).getAllByText("No subtasks yet").length,
    ).toBeGreaterThan(0);
    await user.click(within(detail).getByTestId("epic-add-subtask"));
    const input = within(detail).getByTestId("epic-subtask-input");
    await user.type(input, "First task{Enter}");
    expect(screen.getAllByText("First task").length).toBeGreaterThan(0);
    expect(
      Object.values(snapshot().cards).find(
        (card) => card.title === "First task",
      )?.epicId,
    ).toBe("empty");
    expect(within(detail).getByText("0 of 1 done")).toBeVisible();
  });

  it("lists epics in a popover with tabs, search and a new-epic action", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    const trigger = screen.getByTestId("epic-list-trigger");
    // The 44px mobile/tablet hit area must not inflate the visible pill border.
    expect(trigger.className).toContain("max-lg:min-h-11");
    expect(trigger.className).toContain("cursor-pointer");
    expect(trigger.className).not.toContain("border-(--epic-border)");
    const pill = within(trigger).getByTestId("epic-list-pill");
    expect(pill.className).toContain("border-(--epic-border)");
    expect(pill.className).toContain("h-5");
    await user.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Epics" });
    expect(within(popover).getAllByTestId("epic-list-row")).toHaveLength(2);
    await user.click(within(popover).getByTestId("epic-tab-completed"));
    expect(within(popover).getAllByTestId("epic-list-row")).toHaveLength(1);
    expect(within(popover).getByText("Tax settings")).toBeVisible();
    await user.click(within(popover).getByTestId("epic-tab-active"));
    expect(within(popover).getAllByTestId("epic-list-row")).toHaveLength(1);
    expect(within(popover).getByText("Checkout reliability")).toBeVisible();
    await user.click(within(popover).getByTestId("epic-tab-all"));
    await user.type(
      within(popover).getByTestId("epic-list-search"),
      "checkout",
    );
    expect(within(popover).getAllByTestId("epic-list-row")).toHaveLength(1);
    const search = within(popover).getByTestId("epic-list-search");
    await user.clear(search);
    await user.type(search, "zzz");
    expect(within(popover).getByText("No matching epics")).toBeVisible();
    await user.clear(search);
    await user.type(search, "checkout");
    expect(within(popover).getAllByTestId("epic-list-row")).toHaveLength(1);
    await user.click(within(popover).getByTestId("epic-list-row"));
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(detail).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());

    await user.click(trigger);
    const again = await screen.findByRole("dialog", { name: "Epics" });
    await user.click(within(again).getByTestId("epic-list-new"));
    expect(
      await screen.findByRole("dialog", { name: "New epic" }),
    ).toBeVisible();
  });

  it("completes with the keyboard and focuses the completed fold when the tile moves", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    const tile = epicTile("Checkout reliability");
    const menuTrigger = within(tile).getByRole("button", {
      name: /Epic menu/,
    });
    await user.click(menuTrigger);
    const menu = await screen.findByRole("dialog", {
      name: "Cards in Checkout reliability",
    });
    const complete = within(menu).getByTestId("epic-menu-complete");
    complete.focus();
    await user.keyboard("{Enter}");
    const confirm = await screen.findByRole("dialog", {
      name: "Complete Checkout reliability?",
    });
    await user.click(within(confirm).getByRole("button", { name: "Complete" }));
    await waitFor(() =>
      expect(screen.getByTestId("epic-completed-fold")).toHaveFocus(),
    );
  });

  it("does not initialise the edit form before the lazy description arrives", async () => {
    const user = userEvent.setup();
    const server = new FakeServer([epicBoard()]);
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handle = server.handle;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/epics/")) await gate;
        return handle(input, init);
      },
    );

    renderBoard();
    const tile = await screen.findByTestId(
      "backlog-epic",
      {},
      { timeout: 15_000 },
    );
    await user.click(within(tile).getByRole("button", { name: /Epic menu/ }));
    const menu = await screen.findByRole("dialog", {
      name: "Cards in Checkout reliability",
    });
    await user.click(within(menu).getByTestId("epic-menu-edit"));
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(within(detail).queryByTestId("epic-form-title")).toBeNull();
    release();
    expect(await within(detail).findByTestId("epic-form-title")).toHaveValue(
      "Checkout reliability",
    );
    expect(within(detail).getByLabelText("Description")).toHaveValue(
      "Retry-safe payments across the checkout.",
    );
  });

  it("enforces the shared epic title and description limits", async () => {
    const user = userEvent.setup();
    mountedBoard({ ...epicBoard(), epics: undefined });
    await user.click(screen.getByTestId("epic-new-trigger"));
    const dialog = await screen.findByRole("dialog", { name: "New epic" });
    const title = within(dialog).getByLabelText("Epic title");
    const description = within(dialog).getByLabelText("Description");
    expect(title).toHaveAttribute("maxlength", String(LIMITS.epicTitle));
    expect(description).toHaveAttribute(
      "maxlength",
      String(LIMITS.epicDescription),
    );
    const submit = within(dialog).getByTestId("epic-form-submit");
    expect(within(dialog).getByText("Start")).toBeVisible();
    expect(within(dialog).getByText("Due")).toBeVisible();
    await user.click(within(dialog).getByTestId("epic-form-start"));
    expect(await screen.findByRole("grid")).toBeVisible();
    await user.keyboard("{Escape}");
    // The submit stays enabled so an empty title gets an explicit error
    // instead of relying on a disabled button with no explanation.
    expect(submit).toBeEnabled();
    await user.click(submit);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Give the epic a title.",
    );
    await user.type(title, "   ");
    await user.click(submit);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Give the epic a title.",
    );
    await user.type(title, "Real title");
    expect(submit).toBeEnabled();
  });

  it("keeps every epic surface read-only for a VIEWER and loads the description", async () => {
    const user = userEvent.setup();
    mountedServerBoard(epicBoard(), "VIEWER");
    const tile = await screen.findByTestId(
      "backlog-epic",
      {},
      { timeout: 15_000 },
    );
    expect(screen.queryByTestId("epic-new-trigger")).not.toBeInTheDocument();

    await user.click(within(tile).getByRole("button", { name: /Epic menu/ }));
    const menu = await screen.findByRole("dialog", {
      name: "Cards in Checkout reliability",
    });
    expect(within(menu).getByTestId("epic-menu-open")).toBeVisible();
    expect(within(menu).queryByTestId("epic-menu-edit")).toBeNull();
    expect(within(menu).queryByTestId("epic-menu-complete")).toBeNull();
    expect(within(menu).queryByTestId("epic-menu-delete")).toBeNull();
    await user.click(within(menu).getByTestId("epic-menu-open"));

    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(
      await within(detail).findByText(
        "Retry-safe payments across the checkout.",
      ),
    ).toBeVisible();
    expect(within(detail).queryByTestId("epic-edit")).toBeNull();
    expect(within(detail).queryByTestId("epic-add-subtask")).toBeNull();
    expect(within(detail).queryByTestId("epic-complete")).toBeNull();
    expect(within(detail).queryByTestId("epic-delete")).toBeNull();

    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Checkout reliability" }),
      ).not.toBeInTheDocument(),
    );
    await user.click(screen.getByTestId("epic-list-trigger"));
    const list = await screen.findByRole("dialog", { name: "Epics" });
    expect(within(list).queryByTestId("epic-list-new")).toBeNull();
    expect(within(list).getAllByTestId("epic-list-row")).toHaveLength(2);
  });

  it("has no axe violations in the detail modal or the epic list", async () => {
    const user = userEvent.setup();
    mountedBoard(epicBoard());
    await openDetailFromMenu(user, "Checkout reliability");
    expect(await axeViolations(document)).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Checkout reliability" }),
      ).not.toBeInTheDocument(),
    );
    await user.click(screen.getByTestId("epic-list-trigger"));
    await screen.findByRole("dialog", { name: "Epics" });
    expect(await axeViolations(document)).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Epics" }),
      ).not.toBeInTheDocument(),
    );
    await user.click(screen.getByTestId("epic-new-trigger"));
    await screen.findByRole("dialog", { name: "New epic" });
    expect(await axeViolations(document)).toEqual([]);
  });
});

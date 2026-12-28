import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "@janosik/shared";

import { api } from "@/api/client";
import { BoardSection } from "@/components/BoardSection";
import { EpicForm } from "@/components/board/EpicForm";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { defaultI18n, ensureLocale } from "@/i18n/i18n";
import { BoardProvider, useBoard } from "@/store/BoardContext";
import { FakeServer } from "@/test/fake-server";

// Same split as the card tests: editable MDX surfaces are a textarea in
// jsdom, while the read-only viewer keeps the real markdown renderer.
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
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { useWorkspaceNavigation } from "@/components/workspace/use-workspace-navigation";
import { workspaceScreenKey } from "@/components/workspace/workspace-route";

const BOARD: Board = {
  id: "board-panel",
  title: "Panel board",
  columns: [
    {
      id: "backlog",
      title: "Backlog",
      cardIds: ["child", "loose"],
      createdAt: 1,
    },
    { id: "doing", title: "Doing", cardIds: ["doing-child"], createdAt: 1 },
    { id: "done", title: "Done", cardIds: ["done-child"], createdAt: 1 },
  ],
  cards: {
    child: {
      id: "child",
      title: "Child task",
      description: "Child description",
      epicId: "active",
      labelIds: ["label-1"],
      createdAt: 1,
      updatedAt: 1,
    },
    "doing-child": {
      id: "doing-child",
      title: "Doing task",
      epicId: "active",
      labelIds: [],
      createdAt: 1,
      updatedAt: 1,
    },
    "done-child": {
      id: "done-child",
      title: "Done task",
      epicId: "active",
      labelIds: [],
      createdAt: 1,
      updatedAt: 1,
    },
    loose: {
      id: "loose",
      title: "Loose card",
      labelIds: [],
      createdAt: 1,
      updatedAt: 1,
    },
  },
  labels: [{ id: "label-1", name: "Design", color: "green" }],
  epics: [
    {
      id: "active",
      title: "Checkout reliability",
      description: "Retry-safe payments across the checkout.",
      color: "rose",
      status: "active",
      position: 0,
      ownerId: "anna",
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

function RouteProbe() {
  const location = useLocation();
  return <output data-testid="route-probe">{location.search}</output>;
}

function BoardProbe() {
  const { board } = useBoard();
  return <output data-testid="board-probe">{JSON.stringify(board)}</output>;
}

function RoutedWorkspace() {
  const { board } = useBoard();
  const location = useLocation();
  const { routePanel, back, workspaceSearch } = useWorkspaceNavigation(board);
  return (
    <BoardWorkspace
      routePanel={routePanel}
      routeKey={workspaceScreenKey(location)}
      boardSearch={workspaceSearch}
      back={back}
      chrome={<RouteProbe />}
    >
      <BoardSection />
      <BoardProbe />
    </BoardWorkspace>
  );
}

function renderBoard(initialRoute = "/board/board-panel") {
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <ToastProvider>
              <TooltipProvider>
                <MemoryRouter initialEntries={[initialRoute]}>
                  <BoardProvider>
                    <RoutedWorkspace />
                  </BoardProvider>
                </MemoryRouter>
              </TooltipProvider>
            </ToastProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

function snapshot(): Board {
  return JSON.parse(
    screen.getByTestId("board-probe").textContent ?? "null",
  ) as Board;
}

async function openList() {
  const user = userEvent.setup();
  await user.click(screen.getByTestId("epic-list-trigger"));
  return screen.findByRole("dialog", { name: "Epics" });
}

async function axeViolations() {
  const results = await axe.run(document, {
    rules: { "color-contrast": { enabled: false } },
  });
  return results.violations.map(
    (violation) =>
      `${violation.id}: ${violation.nodes
        .map((node) => node.target.join(" "))
        .join(", ")}`,
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("janosik-boards", JSON.stringify([BOARD]));
  document.title = "Janosik";
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  api.clearAccessToken();
  api.onAuthLost = null;
  void defaultI18n.changeLanguage("en");
});

describe("RP-07 epic workspace panel", () => {
  it("returns focus to the retained epic title when the create attempt is refused", async () => {
    let finish!: () => void;
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    function Create() {
      const [busy, setBusy] = useState(false);
      return (
        <EpicForm
          members={[]}
          busy={busy}
          submitLabel="Create epic"
          onCancel={() => undefined}
          onSubmit={async () => {
            setBusy(true);
            await response;
            setBusy(false);
          }}
        />
      );
    }
    render(
      <I18nProvider>
        <Create />
      </I18nProvider>,
    );
    const title = screen.getByTestId("epic-form-title");
    const submit = screen.getByTestId("epic-form-submit");
    fireEvent.change(title, { target: { value: "Retained epic title" } });
    act(() => submit.focus());
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    act(() => {
      document.body.tabIndex = -1;
      document.body.focus();
      document.body.removeAttribute("tabindex");
    });
    await act(async () => {
      finish();
      await response;
    });
    expect(title).toHaveFocus();
    expect(title).toHaveValue("Retained epic title");
    expect(submit).toBeEnabled();
  });
  it("opens the list from the backlog chip, filters it and opens detail with Back to the same list", async () => {
    const user = userEvent.setup();
    renderBoard();
    const trigger = screen.getByTestId("epic-list-trigger");
    await user.click(trigger);

    const list = await screen.findByRole("dialog", { name: "Epics" });
    expect(list).toHaveAttribute("data-workspace-panel");
    expect(list).toHaveAttribute("data-testid", "epic-list-panel");
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epics=1");
    expect(within(list).getAllByTestId("epic-list-row")).toHaveLength(2);
    expect(within(list).getByText("1/3")).toBeVisible();

    await user.click(within(list).getByTestId("epic-tab-completed"));
    expect(within(list).getAllByTestId("epic-list-row")).toHaveLength(1);
    expect(within(list).getByText("Tax settings")).toBeVisible();
    await user.click(within(list).getByTestId("epic-tab-all"));
    await user.type(within(list).getByTestId("epic-list-search"), "checkout");
    expect(within(list).getAllByTestId("epic-list-row")).toHaveLength(1);

    await user.click(within(list).getByTestId("epic-list-row"));
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(detail).toHaveAttribute("data-testid", "epic-detail-panel");
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epic=active");

    await user.click(within(detail).getByRole("button", { name: "Back" }));
    const backToList = await screen.findByRole("dialog", { name: "Epics" });
    expect(backToList).toBeVisible();
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epics=1");
    // Back returns to the list entry, so its search filter is still active.
    expect(within(backToList).getByTestId("epic-list-search")).toHaveValue(
      "checkout",
    );
    expect(within(backToList).getAllByTestId("epic-list-row")).toHaveLength(1);
  });

  it("renders a markdown epic description as readable text", async () => {
    const user = userEvent.setup();
    const board = JSON.parse(JSON.stringify(BOARD)) as Board;
    board.epics![0].description =
      "## Result\n\n**Retry-safe** [payments](https://example.test) with `backoff`.";
    localStorage.setItem("janosik-boards", JSON.stringify([board]));

    renderBoard();
    await user.click(screen.getByTestId("epic-list-trigger"));
    const list = await screen.findByRole("dialog", { name: "Epics" });
    await user.click(within(list).getAllByTestId("epic-list-row")[0]);
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });

    expect(
      await within(detail).findByRole("heading", { name: "Result" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(detail).toHaveTextContent("Retry-safe payments with backoff."),
    );
    expect(detail).not.toHaveTextContent("##");
    expect(detail).not.toHaveTextContent("**");
    expect(detail).not.toHaveTextContent("example.test");
  });

  it("loads the list screen directly from ?epics=1", async () => {
    renderBoard("/board/board-panel?epics=1");
    const list = await screen.findByRole("dialog", { name: "Epics" });
    expect(list).toHaveAttribute("data-testid", "epic-list-panel");
    expect(within(list).getAllByTestId("epic-list-row")).toHaveLength(2);
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epics=1");
  });

  it("keeps a plain click on the board and opens a tab only with a modifier or middle click", async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    renderBoard();
    const trigger = screen.getByTestId("epic-list-trigger");
    const base = `${window.location.origin}/board/board-panel`;

    fireEvent.click(trigger, { ctrlKey: true });
    expect(open).toHaveBeenCalledExactlyOnceWith(
      `${base}?epics=1`,
      "_blank",
      "noopener,noreferrer",
    );
    expect(screen.queryByRole("dialog", { name: "Epics" })).toBeNull();
    expect(screen.getByTestId("route-probe")).toHaveTextContent("");

    fireEvent(
      trigger,
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    expect(open).toHaveBeenCalledTimes(2);

    await user.click(trigger);
    const list = await screen.findByRole("dialog", { name: "Epics" });
    fireEvent.click(within(list).getAllByTestId("epic-list-row")[0], {
      ctrlKey: true,
    });
    expect(open).toHaveBeenLastCalledWith(
      `${base}?epic=active`,
      "_blank",
      "noopener,noreferrer",
    );
    expect(screen.getByRole("dialog", { name: "Epics" })).toBeVisible();
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epics=1");
  });

  it("routes board +Epic and tile-menu completion into the panel", async () => {
    const user = userEvent.setup();
    renderBoard();
    await user.click(screen.getByTestId("epic-new-trigger"));
    const create = await screen.findByRole("dialog", { name: "New epic" });
    expect(create).toHaveAttribute("data-testid", "epic-create-panel");
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "?epics=1&create=1",
    );
    await user.click(within(create).getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("dialog", { name: "Epics" })).toBeVisible();

    cleanup();
    renderBoard();
    await user.click(screen.getAllByTestId("epic-tile-menu")[0]);
    await user.click(await screen.findByTestId("epic-menu-complete"));
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(within(detail).getByTestId("epic-confirm")).toBeVisible();
    // The old centered "Complete …?" confirmation must not own the screen.
    expect(screen.queryByRole("dialog", { name: /Complete .*\?/ })).toBeNull();
  });

  it("creates in the panel, replaces create with detail and returns to the list", async () => {
    const user = userEvent.setup();
    renderBoard();
    const list = await openList();
    await user.click(within(list).getByTestId("epic-list-new"));

    const create = await screen.findByRole("dialog", { name: "New epic" });
    expect(create).toHaveAttribute("data-testid", "epic-create-panel");
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "?epics=1&create=1",
    );
    await user.click(within(create).getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("dialog", { name: "Epics" })).toBeVisible();
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epics=1");

    await user.click(screen.getByTestId("epic-list-new"));
    const again = await screen.findByRole("dialog", { name: "New epic" });
    await user.type(
      within(again).getByLabelText("Epic title"),
      "Search revamp",
    );
    await user.type(
      within(again).getByLabelText("Description"),
      "Make results relevant.",
    );
    await user.type(
      within(again).getByLabelText("First subtask (optional)"),
      "Draft the query plan",
    );
    await user.click(within(again).getByTestId("epic-form-submit"));

    const detail = await screen.findByRole(
      "dialog",
      { name: "Search revamp" },
      { timeout: 5_000 },
    );
    expect(detail).toHaveAttribute("data-testid", "epic-detail-panel");
    expect(screen.getByTestId("route-probe")).toHaveTextContent(/^\?epic=/);
    const stored = snapshot();
    const created = stored.epics?.find(
      (epic) => epic.title === "Search revamp",
    );
    expect(created).toBeDefined();
    expect(
      Object.values(stored.cards).find(
        (card) => card.title === "Draft the query plan",
      )?.epicId,
    ).toBe(created?.id);

    await user.click(within(detail).getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("dialog", { name: "Epics" })).toBeVisible();
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epics=1");
  });

  it("edits in place without unmounting the panel and cancel returns to detail", async () => {
    const user = userEvent.setup();
    renderBoard("/board/board-panel?epic=active");
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    await user.click(
      within(detail).getByRole("button", { name: "Epic actions" }),
    );
    await user.click(await screen.findByTestId("epic-edit"));
    const title = within(detail).getByLabelText("Epic title");
    expect(title).toHaveValue("Checkout reliability");
    await user.clear(title);
    await user.type(title, "Checkout resilience");
    await user.click(within(detail).getByRole("button", { name: "Cancel" }));
    expect(
      within(detail).getByRole("heading", { name: "Checkout reliability" }),
    ).toBeVisible();
    expect(detail).toBeInTheDocument();

    await user.click(
      within(detail).getByRole("button", { name: "Epic actions" }),
    );
    await user.click(await screen.findByTestId("epic-edit"));
    const again = within(detail).getByLabelText("Epic title");
    await user.clear(again);
    await user.type(again, "Checkout resilience");
    await user.click(within(detail).getByTestId("epic-form-submit"));
    expect(
      await within(detail).findByRole("heading", {
        name: "Checkout resilience",
      }),
    ).toBeVisible();
    expect(snapshot().epics?.find((epic) => epic.id === "active")?.title).toBe(
      "Checkout resilience",
    );
  });

  it("uses Back to leave the edit form without closing the detail panel", async () => {
    const user = userEvent.setup();
    renderBoard("/board/board-panel?epic=active");
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    await user.click(
      within(detail).getByRole("button", { name: "Epic actions" }),
    );
    await user.click(await screen.findByTestId("epic-edit"));
    expect(within(detail).getByLabelText("Epic title")).toBeVisible();

    await user.click(within(detail).getByRole("button", { name: "Back" }));

    expect(
      within(detail).getByRole("heading", { name: "Checkout reliability" }),
    ).toBeVisible();
    expect(within(detail).queryByLabelText("Epic title")).toBeNull();
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epic=active");
  });

  it.each(["pending", "failed", "loaded"])(
    "undoes a delete from a panel with %s detail without sending a cleared body",
    async (state) => {
      const server = new FakeServer([BOARD]);
      vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
      vi.stubGlobal("fetch", server.handle);
      const detailRequest = vi.spyOn(api, "getBoardEpicDetail");
      if (state === "pending")
        detailRequest.mockImplementation(() => new Promise(() => {}));
      if (state === "failed")
        detailRequest.mockRejectedValue(new Error("Unavailable"));
      const user = userEvent.setup();
      renderBoard("/board/board-panel?epic=active");
      const detail = await screen.findByRole("dialog", {
        name: "Checkout reliability",
      });
      await waitFor(() => expect(detailRequest).toHaveBeenCalled());
      if (state === "loaded")
        await waitFor(() =>
          expect(snapshot().epics?.[0].description).toBe(
            BOARD.epics![0].description,
          ),
        );
      await user.click(
        within(detail).getByRole("button", { name: "Epic actions" }),
      );
      await user.click(await screen.findByTestId("epic-delete"));
      await user.click(within(detail).getByTestId("epic-confirm-action"));
      await screen.findByRole("dialog", { name: "Epics" });
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await user.keyboard("{Control>}z{/Control}");
      await waitFor(() =>
        expect(
          server.requests.some(
            ({ body }) =>
              (body as { action?: { type: string } } | null)?.action?.type ===
              "RESTORE_EPIC",
          ),
        ).toBe(true),
      );
      const restore = server.requests.find(
        ({ body }) =>
          (body as { action?: { type: string } } | null)?.action?.type ===
          "RESTORE_EPIC",
      )!.body as { action: { epic: { description?: string } } };
      if (state === "loaded")
        expect(restore.action.epic.description).toBe(
          BOARD.epics![0].description,
        );
      else expect(restore.action.epic).not.toHaveProperty("description");
      expect(snapshot().cards.child.epicId).toBe("active");
    },
  );

  it("confirms complete and delete inline inside the panel", async () => {
    const user = userEvent.setup();
    renderBoard("/board/board-panel?epic=active");
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });

    await user.click(
      within(detail).getByRole("button", { name: "Epic actions" }),
    );
    await user.click(await screen.findByTestId("epic-complete"));
    const complete = within(detail).getByTestId("epic-confirm");
    expect(complete).toHaveTextContent("2 of 3 subtasks are not done");
    expect(screen.queryByRole("dialog", { name: /Complete/ })).toBeNull();
    await user.click(within(complete).getByTestId("epic-confirm-action"));
    expect(
      await within(detail).findByTestId("epic-completed-open"),
    ).toHaveTextContent("Completed with 2 open subtasks");

    await user.click(
      within(detail).getByRole("button", { name: "Epic actions" }),
    );
    await user.click(await screen.findByTestId("epic-delete"));
    const remove = within(detail).getByTestId("epic-confirm");
    expect(remove).toHaveTextContent("3 cards stay in their columns");
    expect(screen.queryByRole("dialog", { name: /Delete/ })).toBeNull();
    await user.click(within(remove).getByTestId("epic-confirm-action"));

    const list = await screen.findByRole("dialog", { name: "Epics" });
    expect(list).toBeVisible();
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epics=1");
    expect(within(list).queryByText("Checkout reliability")).toBeNull();
    expect(snapshot().epics?.map((epic) => epic.id)).toEqual(["complete"]);
  });

  it("returns focus to the list chip when a detail opened from the list is closed", async () => {
    const user = userEvent.setup();
    renderBoard();
    const trigger = screen.getByTestId("epic-list-trigger");
    await user.click(trigger);
    const list = await screen.findByRole("dialog", { name: "Epics" });
    await user.click(within(list).getAllByTestId("epic-list-row")[0]);
    await screen.findByRole("dialog", { name: "Checkout reliability" });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Checkout reliability" }),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("restores the surviving tile menu after a completed epic is reopened and the panel closes", async () => {
    const user = userEvent.setup();
    renderBoard();
    await user.click(screen.getAllByTestId("epic-tile-menu")[0]);
    await user.click(await screen.findByTestId("epic-menu-complete"));
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    await user.click(within(detail).getByTestId("epic-confirm-action"));
    expect(
      await within(detail).findByTestId("epic-completed-open"),
    ).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Checkout reliability" }),
      ).not.toBeInTheDocument(),
    );

    const fold = screen.getByRole("button", { name: /Completed epics/ });
    if (fold.getAttribute("aria-expanded") === "false") await user.click(fold);
    const completedTile = screen
      .getAllByTestId("backlog-epic")
      .find((tile) => tile.textContent?.includes("Checkout reliability"))!;
    await user.click(
      within(completedTile).getByRole("button", { name: /Epic menu/ }),
    );
    await user.click(await screen.findByTestId("epic-menu-open"));
    const reopened = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    await user.click(
      within(reopened).getByRole("button", { name: "Epic actions" }),
    );
    await user.click(await screen.findByTestId("epic-reopen"));
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Checkout reliability" }),
      ).not.toBeInTheDocument(),
    );

    const activeTile = screen
      .getAllByTestId("backlog-epic")
      .find((tile) => tile.textContent?.includes("Checkout reliability"))!;
    await waitFor(() =>
      expect(within(activeTile).getByTestId("epic-tile-menu")).toHaveFocus(),
    );
  });

  it("opens a child card over the epic and returns to the same detail with Back", async () => {
    const user = userEvent.setup();
    renderBoard("/board/board-panel?epic=active");
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    await user.click(within(detail).getByRole("button", { name: /Backlog/ }));
    await user.click(
      within(detail)
        .getAllByTestId("epic-detail-child")
        .find((row) => row.textContent?.includes("Child task"))!,
    );
    const card = await screen.findByRole("dialog", { name: "Card details" });
    expect(card).toBeVisible();
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "?epic=active&card=child",
    );

    await user.click(within(card).getByRole("button", { name: "Back" }));
    const back = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(back).toBeVisible();
    expect(screen.getByTestId("route-probe")).toHaveTextContent("?epic=active");
    // The card screen is routed, so the epic panel unmounts. Back must restore
    // the column the child was opened from, not the default collapsed view.
    expect(
      within(back).getByRole("button", { name: /Backlog/ }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(within(back).getByText("Child task")).toBeVisible();
  });

  it("loads old epic links in the panel, survives a missing id and keeps a viewer read-only", async () => {
    renderBoard("/board/board-panel?epic=active");
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(
      await within(detail).findByText(
        "Retry-safe payments across the checkout.",
      ),
    ).toBeVisible();

    cleanup();
    renderBoard("/board/board-panel?epic=missing");
    expect(
      await screen.findByText("Epic not found on this board"),
    ).toBeVisible();
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "?epic=missing",
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to board" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("route-probe")).toHaveTextContent("");

    cleanup();
    const server = new FakeServer([BOARD]);
    server.role = "VIEWER";
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
    vi.stubGlobal("fetch", server.handle);
    renderBoard("/board/board-panel?epic=active");
    const viewerDetail = await screen.findByRole(
      "dialog",
      { name: "Checkout reliability" },
      { timeout: 15_000 },
    );
    expect(
      within(viewerDetail).getByRole("button", { name: "Copy link" }),
    ).toBeVisible();
    expect(
      within(viewerDetail).queryByTestId("epic-detail-actions"),
    ).toBeNull();
    expect(within(viewerDetail).queryByTestId("epic-add-subtask")).toBeNull();
  });

  it("focuses the panel heading and closes with Escape back to the opener", async () => {
    const user = userEvent.setup();
    renderBoard();
    const trigger = screen.getByTestId("epic-list-trigger");
    await user.click(trigger);
    const list = await screen.findByRole("dialog", { name: "Epics" });
    await waitFor(() =>
      expect(
        within(list).getByRole("heading", { name: "Epics" }),
      ).toHaveFocus(),
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Epics" }),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByTestId("route-probe")).toHaveTextContent("");
  });

  it("has no axe violations in the list, detail and inline confirmation", async () => {
    const user = userEvent.setup();
    renderBoard("/board/board-panel?epics=1");
    const list = await screen.findByRole("dialog", { name: "Epics" });
    expect(await axeViolations()).toEqual([]);
    await user.click(within(list).getAllByTestId("epic-list-row")[0]);
    const detail = await screen.findByRole("dialog", {
      name: "Checkout reliability",
    });
    expect(await axeViolations()).toEqual([]);
    await user.click(
      within(detail).getByRole("button", { name: "Epic actions" }),
    );
    await user.click(await screen.findByTestId("epic-delete"));
    expect(within(detail).getByTestId("epic-confirm")).toBeVisible();
    expect(await axeViolations()).toEqual([]);
  });

  it("keeps the primary epic surfaces in Russian", async () => {
    await ensureLocale("ru");
    await defaultI18n.changeLanguage("ru");
    const user = userEvent.setup();
    renderBoard();
    await user.click(screen.getByTestId("epic-list-trigger"));
    const list = await screen.findByRole("dialog", { name: "Эпики" });
    expect(within(list).getByTestId("epic-tab-all")).toHaveTextContent("Все");
    expect(within(list).getByTestId("epic-tab-completed")).toHaveTextContent(
      "Завершённые",
    );
  });
});

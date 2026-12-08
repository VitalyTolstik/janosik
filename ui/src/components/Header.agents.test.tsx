import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "@janosik/shared";

import { api } from "@/api/client";
import { AuthProvider } from "@/auth/AuthContext";
import { BoardPeopleProvider } from "@/components/board/BoardPeopleProvider";
import { Header } from "@/components/Header";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { BoardProvider } from "@/store/BoardContext";
import { FakeServer } from "@/test/fake-server";

const board: Board = {
  id: "board-1",
  title: "Launch board",
  columns: [],
  cards: {},
  labels: [],
  createdAt: 1,
  updatedAt: 1,
};

const boardTwo: Board = {
  id: "board-2",
  title: "Docs board",
  columns: [],
  cards: {},
  labels: [],
  createdAt: 2,
  updatedAt: 2,
};

function RouteProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

function HistoryControls() {
  const navigate = useNavigate();
  return (
    <>
      <button
        type="button"
        data-testid="history-back"
        onClick={() => navigate(-1)}
      >
        history back
      </button>
      <button
        type="button"
        data-testid="history-forward"
        onClick={() => navigate(1)}
      >
        history forward
      </button>
      <button
        type="button"
        data-testid="open-board"
        onClick={() => navigate("/board/board-1?agents=live")}
      >
        open board
      </button>
      <button
        type="button"
        data-testid="open-board-two"
        onClick={() => navigate("/board/board-2")}
      >
        open board two
      </button>
    </>
  );
}

function renderHeader(
  path: string,
  server: FakeServer,
  history?: { entries: string[]; index: number },
) {
  vi.stubGlobal("fetch", server.handle);
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <ToastProvider>
                <MemoryRouter
                  initialEntries={history?.entries ?? [path]}
                  initialIndex={history?.index}
                >
                  <AuthProvider>
                    <BoardProvider>
                      <BoardWorkspace
                        chrome={
                          <BoardPeopleProvider>
                            <Header />
                          </BoardPeopleProvider>
                        }
                      />
                      <RouteProbe />
                      <HistoryControls />
                    </BoardProvider>
                  </AuthProvider>
                </MemoryRouter>
              </ToastProvider>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

function stubVisibleLayout(): () => void {
  const original = HTMLElement.prototype.getClientRects;
  HTMLElement.prototype.getClientRects = () =>
    ({ length: 1 }) as unknown as DOMRectList;
  return () => {
    HTMLElement.prototype.getClientRects = original;
  };
}

describe("agent entry points in the header", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("moves focus to the new board's gear after a board switch closes Settings (H15)", async () => {
    // jsdom has no layout; mark candidates with a rect for the fallback path.
    const restoreLayout = stubVisibleLayout();
    try {
      renderHeader("/board/board-1", new FakeServer([board, boardTwo]));
      await userEvent.click(await screen.findByTestId("board-menu-trigger"));
      await userEvent.click(
        await screen.findByTestId("board-settings-trigger"),
      );
      expect(await screen.findByTestId("board-settings-dialog")).toBeVisible();

      // The palette/URL navigation unmounts the dialog without a close event.
      fireEvent.click(screen.getByTestId("open-board-two"));

      await waitFor(() =>
        expect(screen.queryByTestId("board-settings-dialog")).toBeNull(),
      );
      await waitFor(() =>
        expect(screen.getByTestId("board-menu-trigger")).toHaveFocus(),
      );
      expect(
        screen.getByRole("heading", { name: "Docs board" }),
      ).toBeInTheDocument();
    } finally {
      restoreLayout();
    }
  });

  it("opens the board agents panel deep link from the header entry", async () => {
    renderHeader("/board/board-1", new FakeServer([board]));
    const trigger = await screen.findByTestId("agent-control-trigger");
    expect(screen.queryByTestId("agents-trigger")).not.toBeInTheDocument();
    await userEvent.click(trigger);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/board/board-1?agents=inbox",
      ),
    );
    // RP-05: the surface lives in the routed workspace panel, not a modal.
    expect(screen.queryByTestId("agent-control-dialog")).toBeNull();
    expect(trigger).toBeInTheDocument();
  });

  it("clears a detail when the header switches the agent tab", async () => {
    renderHeader(
      "/board/board-1?agents=runs&run=run-from-runs",
      new FakeServer([board]),
    );
    await userEvent.click(await screen.findByTestId("agent-control-trigger"));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/board/board-1?agents=inbox",
      ),
    );
    expect(screen.getByTestId("location")).not.toHaveTextContent("run=");
  });

  it("keeps ?agents= durable and leaves tab switching to the panel", async () => {
    renderHeader(
      "/board/board-1?agents=live&lng=ru&card=c-1&f.q=release&keep=1",
      new FakeServer([board]),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/board/board-1?agents=live&lng=ru&card=c-1&f.q=release&keep=1",
    );
    expect(screen.queryByTestId("agent-control-dialog")).toBeNull();
  });

  it("keeps browser Back and Forward on the routed panel URL", async () => {
    renderHeader(
      "/agents?section=sessions&session=session-1",
      new FakeServer([board]),
    );
    await screen.findByTestId("agents-trigger");

    fireEvent.click(screen.getByTestId("open-board"));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/board/board-1?agents=live",
      ),
    );
    expect(screen.queryByTestId("agent-control-dialog")).toBeNull();

    fireEvent.click(screen.getByTestId("history-back"));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/agents?section=sessions&session=session-1",
      ),
    );
    expect(screen.queryByTestId("agent-control-dialog")).toBeNull();

    fireEvent.click(screen.getByTestId("history-forward"));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/board/board-1?agents=live",
      ),
    );
    expect(screen.queryByTestId("agent-control-dialog")).toBeNull();
  });

  it.each(["/agents", "/agents/", "/agents/token-1"])(
    "uses global navigation on %s without board actions",
    async (path) => {
      renderHeader(path, new FakeServer([board]));
      expect(await screen.findByTestId("agents-trigger")).toHaveAttribute(
        "href",
        "/agents",
      );
      expect(screen.getByTestId("agents-header-scope")).toBeInTheDocument();
      expect(await screen.findByTestId("agents-home")).toHaveAttribute(
        "href",
        "/",
      );
      expect(
        screen.queryByTestId("agents-return-board"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("link", { name: "Boards" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("agent-control-trigger"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Members" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Switch board" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /undo/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /redo/i }),
      ).not.toBeInTheDocument();
    },
  );

  it("keeps the app-wide header geometry and font on /agents", async () => {
    const { container } = renderHeader("/agents", new FakeServer([board]));
    const header = container.querySelector("header");
    expect(await screen.findByTestId("agents-trigger")).toBeInTheDocument();
    expect(header?.className).toContain("min-h-[61px]");
    // TASK-177.18: the row grows by the iOS top inset. `env()` is 0 on
    // desktop, so the calc still resolves to the previous 52 px geometry.
    expect(header?.className).toContain(
      "sm:h-[calc(52px_+_env(safe-area-inset-top))]",
    );
    expect(header?.className).toContain(
      "sm:min-h-[calc(52px_+_env(safe-area-inset-top))]",
    );
    expect(header?.className).toContain("sm:pt-[env(safe-area-inset-top)]");
    expect(header?.className).not.toContain("sm:h-[52px]");
    const wordmark = screen.getByTestId("agents-wordmark");
    // The tracked prototype uses the Space Grotesk display face for the
    // Latin wordmark; only Cyrillic headings fall back to the body stack.
    expect(wordmark.className).toContain("font-agent-display");
    expect(wordmark.className).not.toContain("font-display ");
    const crumbChevron = container.querySelector(
      'nav[aria-label="Agents navigation"] svg.lucide-chevron-right',
    );
    expect(crumbChevron).not.toBeNull();
    expect(crumbChevron?.getAttribute("class")).toContain("sm:block");
    expect(screen.getByTestId("account-trigger")).toBeInTheDocument();
  });

  it("offers agents from the account panel", async () => {
    // RP-08: the agents console is its own header destination now, so the
    // account panel no longer carries a duplicate agents tab. The panel only
    // deep-links to the personal sections; agents open from the header entry.
    renderHeader("/board/board-1", new FakeServer([board]));
    await userEvent.click(await screen.findByTestId("account-trigger"));
    // The harness renders the header without the routed panel outlet, so the
    // deep link itself is the contract: the avatar navigates to the section.
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/board/board-1?account=profile",
      ),
    );
    // The header keeps the agents entry (the board-scoped panel trigger);
    // opening it replaces the account deep link instead of stacking panels.
    await userEvent.click(screen.getByTestId("agent-control-trigger"));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/board/board-1?agents=inbox",
      ),
    );
    expect(screen.getByTestId("location")).not.toHaveTextContent("account=");
  });

  it("uses the selected board scope for the header count, not All boards", async () => {
    const server = new FakeServer([board, boardTwo]);
    server.pendingApprovals.set("board-1", 0);
    server.pendingApprovals.set("board-2", 2);
    renderHeader("/agents?board=board-1&lng=ru&keep=1", server);

    await screen.findByTestId("agents-trigger");
    await waitFor(() =>
      expect(
        server.requests.some(
          (request) => request.path === "/api/v1/agents/overview",
        ),
      ).toBe(true),
    );
    expect(screen.queryByTestId("agents-pending-count")).toBeNull();

    await userEvent.click(screen.getByTestId("agents-header-scope"));
    await userEvent.click(
      screen.getByTestId("agents-header-scope-option-board-2"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("agents-pending-count")).toHaveTextContent("2"),
    );
    expect(screen.getByTestId("location").textContent).toBe(
      "/agents?board=board-2&keep=1",
    );
  });

  it("keeps the header scope on All boards when a detail adds ?scope=all&board=", async () => {
    const server = new FakeServer([board, boardTwo]);
    renderHeader(
      "/agents?section=runs&scope=all&board=board-2&run=run-1",
      server,
    );

    const trigger = await screen.findByTestId("agents-header-scope");
    expect(trigger).toHaveTextContent("All boards");
    await waitFor(() =>
      expect(
        server.requests.some(
          (request) => request.path === "/api/v1/agents/overview",
        ),
      ).toBe(true),
    );
    expect(
      server.requests.filter(
        (request) => request.path === "/api/v1/agents/overview",
      ),
    ).not.toHaveLength(0);
  });

  it("shows the exact All boards total in the scope menu and caps the compact badge at 99+", async () => {
    const server = new FakeServer([board, boardTwo]);
    server.pendingApprovals.set("board-1", 60);
    server.pendingApprovals.set("board-2", 40);
    renderHeader("/agents", server);

    expect(await screen.findByTestId("agents-pending-count")).toHaveTextContent(
      "99+",
    );
    // Approval counts live in the Agents controls. The bell still counts invitations only.
    expect(screen.queryByTestId("notifications-badge")).toBeNull();

    await userEvent.click(screen.getByTestId("agents-header-scope"));
    expect(
      within(screen.getByTestId("agents-header-scope-option-all")).getByText(
        "100",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("agents-header-scope-option-board-1"),
    ).toHaveTextContent("60");
    expect(
      screen.getByTestId("agents-header-scope-option-board-2"),
    ).toHaveTextContent("40");
  });

  it("uses cross-board counts when a member board scope cannot read approvals", async () => {
    const server = new FakeServer([board, boardTwo]);
    server.roles.set("board-2", "MEMBER");
    server.pendingApprovals.set("board-1", 3);
    server.pendingApprovals.set("board-2", 5);
    renderHeader("/agents?board=board-2", server);

    await screen.findByTestId("agents-trigger");
    await waitFor(() =>
      expect(
        server.requests.filter((request) => request.path === "/api/v1/boards")
          .length,
      ).toBeGreaterThan(0),
    );
    await waitFor(() =>
      expect(
        server.requests.some(
          (request) => request.path === "/api/v1/agents/overview",
        ),
      ).toBe(true),
    );
    // The scoped board badge stays unknown for a member, but the combobox
    // keeps the ADMIN-board counts the rail already shows.
    expect(screen.queryByTestId("agents-pending-count")).toBeNull();
    await userEvent.click(screen.getByTestId("agents-header-scope"));
    expect(
      screen.getByTestId("agents-header-scope-option-all"),
    ).toHaveTextContent("3");
    expect(
      screen.getByTestId("agents-header-scope-option-board-1"),
    ).toHaveTextContent("3");
    expect(
      screen.getByTestId("agents-header-scope-option-board-2"),
    ).not.toHaveTextContent("5");
  });

  it("does not show undo or redo to a board viewer", async () => {
    const server = new FakeServer([board]);
    server.role = "VIEWER";
    renderHeader("/board/board-1", server);
    await screen.findByTestId("agent-runs-trigger");
    expect(
      screen.queryByRole("button", { name: /undo/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /redo/i }),
    ).not.toBeInTheDocument();
  });
});

import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";

import { BoardSection } from "@/components/BoardSection";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { BoardProvider, useBoard } from "@/store/BoardContext";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { useWorkspaceNavigation } from "@/components/workspace/use-workspace-navigation";
import { workspaceScreenKey } from "@/components/workspace/workspace-route";

const BOARD = {
  id: "board-panel",
  title: "Panel board",
  columns: [
    {
      id: "col-1",
      title: "Todo",
      cardIds: ["card-1", "card-2"],
      createdAt: 1,
    },
  ],
  cards: {
    "card-1": {
      id: "card-1",
      title: "Panel card",
      description: "Panel description",
      labelIds: ["label-1"],
      createdAt: 1,
      updatedAt: 1,
    },
    "card-2": {
      id: "card-2",
      title: "Other card",
      labelIds: [],
      createdAt: 2,
      updatedAt: 2,
    },
  },
  labels: [{ id: "label-1", name: "Design", color: "green" }],
  createdAt: 1,
  updatedAt: 1,
};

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
      chrome={null}
    >
      <BoardSection />
    </BoardWorkspace>
  );
}

function renderBoard(initialRoute: string) {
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

describe("RP-03 card workspace panel", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("janosik-boards", JSON.stringify([BOARD]));
  });

  it("opens a board card in the right panel and closes back to the board", async () => {
    renderBoard("/board/board-panel");
    fireEvent.click(screen.getByText("Panel card"));

    const panel = await screen.findByRole("dialog", { name: "Card details" });
    expect(panel).toHaveAttribute("data-workspace-panel");
    expect(panel).toHaveAttribute("data-testid", "card-dialog");
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue(
      "Panel card",
    );
    expect(screen.getByTestId("board-workspace")).toHaveAttribute(
      "data-panel-open",
      "true",
    );
    // The board stays live behind the panel.
    expect(screen.getByTestId("board-main")).toBeVisible();

    fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Card details" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Panel card")).toBeVisible();
  });

  it("closes the card panel with Escape from the panel itself", async () => {
    renderBoard("/board/board-panel?card=card-1");
    const panel = await screen.findByRole("dialog", { name: "Card details" });
    fireEvent.keyDown(
      within(panel).getByRole("heading", { name: "Card details" }),
      { key: "Escape" },
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Card details" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("renders a direct card link as the same panel", async () => {
    renderBoard("/board/board-panel?card=card-2");
    const panel = await screen.findByRole("dialog", { name: "Card details" });
    expect(within(panel).getByRole("textbox", { name: "Title" })).toHaveValue(
      "Other card",
    );
  });

  it("does not resolve a prototype id as a card even when labels exist", async () => {
    renderBoard("/board/board-panel?card=constructor");

    // Keep recovery on the original card URL until the user leaves the panel.
    expect(screen.queryByTestId("error-compact")).not.toBeInTheDocument();
    const panel = await screen.findByTestId("card-panel-empty");
    expect(within(panel).getByText("Card not found")).toBeVisible();
    fireEvent.click(
      within(panel).getByRole("button", { name: "Back to board" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Card details" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("returns from a direct attachment link to the card panel with Back", async () => {
    renderBoard("/board/board-panel?card=card-1&attachment=att-1");
    const attachment = await screen.findByRole("complementary", {
      name: /Attachment|Image preview/,
    });
    expect(attachment).toHaveAttribute("data-testid", "attachment-panel");
    expect(within(attachment).getByTestId("attachment-missing")).toBeVisible();

    fireEvent.click(within(attachment).getByRole("button", { name: "Back" }));
    await screen.findByRole("dialog", { name: "Card details" });
    expect(screen.queryByTestId("attachment-panel")).not.toBeInTheDocument();
  });
});

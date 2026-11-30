import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";

import { DndBoard } from "@/components/board/DndBoard";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { BoardProvider, useBoard } from "@/store/BoardContext";

/**
 * One-shot priority sort from the column menu. The filter only changes what
 * is rendered; the command still rewrites the stored order of the whole
 * column and the result is persisted.
 */

function seedBoard() {
  localStorage.setItem(
    "janosik-boards",
    JSON.stringify([
      {
        id: "b-priority",
        title: "Priority",
        columns: [
          {
            id: "col-1",
            title: "To do",
            cardIds: ["card-low", "card-blocker", "card-high"],
            createdAt: 1,
          },
        ],
        cards: {
          "card-low": {
            id: "card-low",
            title: "Low card",
            labelIds: [],
            priority: "low",
            createdAt: 1,
            updatedAt: 1,
          },
          "card-blocker": {
            id: "card-blocker",
            title: "Blocker card",
            labelIds: [],
            priority: "blocker",
            createdAt: 2,
            updatedAt: 2,
          },
          "card-high": {
            id: "card-high",
            title: "High card",
            labelIds: [],
            priority: "high",
            createdAt: 3,
            updatedAt: 3,
          },
        },
        labels: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]),
  );
}

function BoardProbe() {
  const { board } = useBoard();
  return (
    <pre data-testid="board-probe">
      {JSON.stringify(board?.columns[0]?.cardIds ?? [])}
    </pre>
  );
}

function renderBoard() {
  render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/board/b-priority"]}>
                <ToastProvider>
                  <BoardProvider>
                    <DndBoard
                      onCardClick={() => {}}
                      filteredCardIds={{ "col-1": ["card-low"] }}
                      isFiltering
                    />
                    <BoardProbe />
                  </BoardProvider>
                </ToastProvider>
              </MemoryRouter>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

function storedOrder(): string[] {
  const boards = JSON.parse(
    localStorage.getItem("janosik-boards") ?? "[]",
  ) as Array<{ id: string; columns: Array<{ cardIds: string[] }> }>;
  return (
    boards.find((board) => board.id === "b-priority")?.columns[0]?.cardIds ?? []
  );
}

describe("column menu — sort by priority", () => {
  beforeEach(() => {
    localStorage.clear();
    seedBoard();
  });

  it("sorts every stored card while a filter shows only one of them", async () => {
    renderBoard();
    expect(screen.getByText("Low card")).toBeInTheDocument();
    expect(screen.queryByText("Blocker card")).toBeNull();

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Column options" }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(await screen.findByText("Sort cards"));
    fireEvent.click(await screen.findByText("By priority"));

    const expected = ["card-blocker", "card-high", "card-low"];
    await waitFor(() =>
      expect(
        JSON.parse(screen.getByTestId("board-probe").textContent ?? "[]"),
      ).toEqual(expected),
    );
    await waitFor(() => expect(storedOrder()).toEqual(expected));
    // The filter still hides the other two cards after the sort.
    expect(screen.queryByText("Blocker card")).toBeNull();
  });
});

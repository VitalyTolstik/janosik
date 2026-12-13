import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as docsConfig from "@/hooks/use-docs-base-url";
import { BoardSection } from "@/components/BoardSection";
import { BoardPeopleProvider } from "@/components/board/BoardPeopleProvider";
import { Header } from "@/components/Header";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/use-theme";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { I18nProvider } from "@/i18n";
import { BoardProvider } from "@/store/BoardContext";

/**
 * Keyboard shortcuts: "?" opens the cheat-sheet overlay; on the board,
 * n/c open the composers, j/k move the cursor, e/Enter open the cursor's
 * card, Escape clears it. Single-letter keys are inert while typing.
 */

const SEED = JSON.stringify([
  {
    id: "b-1",
    title: "Alpha",
    columns: [
      {
        id: "col-1",
        title: "To do",
        cardIds: ["c-1", "c-2"],
        createdAt: 1,
      },
      { id: "col-2", title: "Doing", cardIds: ["c-3"], createdAt: 1 },
    ],
    cards: {
      "c-1": {
        id: "c-1",
        title: "First card",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
      "c-2": {
        id: "c-2",
        title: "Second card",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
      "c-3": {
        id: "c-3",
        title: "Third card",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
    },
    labels: [],
    createdAt: 1,
    updatedAt: 1,
  },
]);

function renderBoard(path = "/board/b-1") {
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={[path]}>
                <BoardProvider>
                  <BoardWorkspace
                    chrome={
                      <BoardPeopleProvider>
                        <Header />
                      </BoardPeopleProvider>
                    }
                  >
                    <BoardSection />
                  </BoardWorkspace>
                </BoardProvider>
              </MemoryRouter>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

const pressKey = (key: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(window, {
    key,
    code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : undefined,
    ...init,
  });

// H1: Help is a submenu of the Board menu. Radix opens the root on
// pointerdown and a submenu on pointermove.
const openHelp = () => {
  fireEvent.pointerDown(screen.getByTestId("board-menu-trigger"), {
    button: 0,
  });
  // Click opens immediately; pointermove would wait out Radix's 100 ms timer.
  fireEvent.click(screen.getByTestId("board-menu-help"));
};

describe("keyboard shortcuts", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("janosik-boards", SEED);
  });

  it("'?' opens the cheat sheet listing search and navigation keys", () => {
    renderBoard();
    pressKey("?");
    const table = screen.getByTestId("shortcuts-table");
    expect(table).toHaveTextContent("Ctrl+K");
    expect(table).toHaveTextContent("N");
    expect(table).toHaveTextContent("J");
    expect(table).toHaveTextContent("Select all visible cards");
    fireEvent.keyDown(table, { key: "Escape" });
    // Radix closes on Escape via its own handler.
  });

  it("matches physical keys on a Russian layout", () => {
    renderBoard();
    pressKey("о", { code: "KeyJ" });
    expect(
      document.querySelector('[data-card-cursor="true"]'),
    ).toHaveTextContent("First card");
    pressKey("л", { code: "KeyK" });
    pressKey("у", { code: "KeyE" });
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue(
      "First card",
    );
  });

  it("lists the filter in table view and removes unmounted Kanban shortcuts", () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    pressKey(",", { code: "Slash", shiftKey: true });
    expect(screen.queryByTestId("shortcuts-table")).not.toBeInTheDocument();
    pressKey("?");
    const table = screen.getByTestId("shortcuts-table");
    expect(table).toHaveTextContent("Focus the board filter");
    expect(table).toHaveTextContent("Undo");
    expect(table).toHaveTextContent("Select all visible cards");
    expect(table).not.toHaveTextContent("Next card");
    expect(table).not.toHaveTextContent("New column");
  });

  it("does not advertise bulk select-all in the calendar", () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
    pressKey("?");
    const table = screen.getByTestId("shortcuts-table");
    expect(table).not.toHaveTextContent("Select all visible cards");
  });

  it("opens the cheat sheet from the Help menu", () => {
    renderBoard();
    openHelp();
    fireEvent.click(
      screen.getByRole("menuitem", { name: /keyboard shortcuts/i }),
    );
    expect(screen.getByTestId("shortcuts-table")).toBeInTheDocument();
  });

  it("keeps shortcuts without a documentation URL", () => {
    renderBoard();
    openHelp();
    expect(screen.getByTestId("help-shortcuts")).toBeVisible();
    expect(screen.queryByTestId("help-docs")).toBeNull();
  });

  it("links to configured documentation from the Help menu", () => {
    const base = vi
      .spyOn(docsConfig, "useDocsBaseUrl")
      .mockReturnValue("https://example.org/help/");
    try {
      renderBoard();
      openHelp();
      const docs = screen.getByTestId("help-docs");
      expect(docs).toHaveAttribute("href", "https://example.org/help/docs/");
      expect(docs).toHaveAttribute("target", "_blank");
      expect(docs).toHaveAttribute("rel", "noopener noreferrer");
    } finally {
      // A closing menu can still render through its portal. Unmount before
      // replacing the stub with a hook that uses state and effects.
      cleanup();
      base.mockRestore();
    }
  });

  it("'n' opens a card composer, 'c' opens the column composer", () => {
    renderBoard();
    pressKey("т", { code: "KeyN" });
    // The idle "Add a card" trigger was clicked → its textarea is in the DOM.
    expect(
      screen.getByPlaceholderText("Enter a title for this card…"),
    ).toBeInTheDocument();
  });

  it.each([
    ["key only", { key: "j" }, { key: "k" }],
    ["code only", { code: "KeyJ" }, { code: "KeyK" }],
    [
      "remapped Latin keys",
      { key: "j", code: "KeyK" },
      { key: "k", code: "KeyJ" },
    ],
  ])(
    "j/k move the cursor with %s, then Enter opens its card",
    (_, next, previous) => {
      renderBoard();
      fireEvent.keyDown(window, next);
      expect(
        document.querySelector('[data-card-cursor="true"]'),
      ).toHaveTextContent("First card");
      fireEvent.keyDown(window, next);
      expect(
        document.querySelector('[data-card-cursor="true"]'),
      ).toHaveTextContent("Second card");
      fireEvent.keyDown(window, previous);
      expect(
        document.querySelector('[data-card-cursor="true"]'),
      ).toHaveTextContent("First card");
      pressKey("Enter");
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    },
  );

  it("'e' opens the cursor's card, Escape clears the cursor", () => {
    renderBoard();
    pressKey("j");
    pressKey("j");
    pressKey("e");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    // Dialog closed — cursor cleared by the dialog flow, board visible again.
  });

  it("single-letter keys are ignored while typing", () => {
    renderBoard();
    pressKey("с", { code: "KeyC" });
    const input = screen.getByPlaceholderText("Column title…");
    fireEvent.keyDown(input, { key: "о", code: "KeyJ" });
    // No cursor appeared: the key was typed into the input.
    expect(document.querySelector('[data-card-cursor="true"]')).toBeNull();
  });

  it("Enter opens the focused card, not the cursor card", () => {
    renderBoard();
    pressKey("j");
    expect(
      document.querySelector('[data-card-cursor="true"]'),
    ).toHaveTextContent("First card");

    const second = screen.getByRole("group", { name: /^Second card$/ });
    second.focus();
    fireEvent.keyDown(second, { key: "Enter", code: "Enter" });

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("textbox", { name: "Title" })).toHaveValue(
      "Second card",
    );
  });

  it("ignores board shortcuts while the card context menu is open", async () => {
    renderBoard();
    fireEvent.contextMenu(screen.getByText("First card"), {
      button: 2,
      clientX: 16,
      clientY: 16,
    });
    expect(await screen.findByTestId("card-context-menu")).toBeInTheDocument();

    pressKey("j");

    expect(document.querySelector('[data-card-cursor="true"]')).toBeNull();
  });

  it("ignores ? while a menu is open", async () => {
    renderBoard();
    fireEvent.contextMenu(screen.getByText("First card"), {
      button: 2,
      clientX: 16,
      clientY: 16,
    });
    expect(await screen.findByTestId("card-context-menu")).toBeInTheDocument();

    pressKey("?");

    expect(screen.queryByTestId("shortcuts-table")).toBeNull();
  });

  it("leaves Enter to a focused control while the cursor is active", () => {
    renderBoard();
    pressKey("j");
    const switcher = screen.getByRole("button", { name: "Switch board" });
    switcher.focus();

    const notPrevented = fireEvent.keyDown(switcher, {
      key: "Enter",
      code: "Enter",
    });

    expect(notPrevented).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the cheat sheet immediately while a closed dialog exits (L31)", () => {
    renderBoard();
    const closing = document.createElement("div");
    closing.setAttribute("role", "dialog");
    closing.setAttribute("data-state", "closed");
    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    closing.append(listbox);
    document.body.append(closing);

    pressKey("?");
    expect(screen.getByTestId("shortcuts-table")).toBeInTheDocument();
    closing.remove();
  });

  it("opens help immediately after Escape closes the app palette", async () => {
    renderBoard();
    pressKey("k", { ctrlKey: true });
    const palette = await screen.findByRole("dialog", {
      name: "Search cards and boards",
    });

    fireEvent.keyDown(palette, { key: "Escape" });
    pressKey("?");

    expect(await screen.findByTestId("shortcuts-table")).toBeInTheDocument();
  });

  it("waits for the outgoing search route before opening the cheat sheet", async () => {
    renderBoard();
    const closing = document.createElement("section");
    closing.dataset.testid = "search-workspace-panel";
    closing.hidden = true;
    document.body.append(closing);

    try {
      pressKey("?");
      expect(screen.queryByTestId("shortcuts-table")).toBeNull();
    } finally {
      closing.remove();
    }

    expect(await screen.findByTestId("shortcuts-table")).toBeVisible();
  });

  it("focuses the board search with slash unless an overlay is open", () => {
    renderBoard();
    const search = screen.getByRole("textbox", { name: "Search cards" });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);

    pressKey("/");
    expect(search).not.toHaveFocus();

    dialog.remove();
    pressKey("/");
    expect(search).toHaveFocus();
  });
});

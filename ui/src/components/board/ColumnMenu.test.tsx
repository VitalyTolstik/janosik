import { fireEvent, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ColumnMenu } from "@/components/board/ColumnMenu";
import { I18nProvider } from "@/i18n";
import en from "@/locales/en/translation.json";
import ru from "@/locales/ru/translation.json";

afterEach(() => vi.unstubAllGlobals());

/** Make the column menu take its phone-width (inlined) branch. */
function mockNarrow() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function testI18n(lng: "en" | "ru") {
  const instance = createInstance();
  void instance.use(initReactI18next).init({
    resources: {
      en: { translation: en },
      ru: { translation: ru },
    },
    lng,
    fallbackLng: "en",
    defaultNS: "translation",
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
    initAsync: false,
  });
  return instance;
}

/** The sort sub-menu: one-shot criteria (no checked state — drag wins). */
describe("ColumnMenu — sort", () => {
  const setup = () => {
    const onSort = vi.fn();
    render(
      <I18nProvider>
        <ColumnMenu
          onRename={vi.fn()}
          onDuplicate={vi.fn()}
          onDelete={vi.fn()}
          onSort={onSort}
          onSetWipLimit={vi.fn()}
          onArchiveCards={vi.fn()}
        />
      </I18nProvider>,
    );
    return onSort;
  };

  // Radix DropdownMenu opens on pointerdown (not click).
  const openMenu = () => {
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Column options" }),
      { button: 0, ctrlKey: false },
    );
  };

  it("opens a sort sub-menu with all four criteria", async () => {
    setup();
    openMenu();
    fireEvent.click(await screen.findByText("Sort cards"));
    expect(await screen.findByText("By creation date")).toBeInTheDocument();
    expect(screen.getByText("By due date")).toBeInTheDocument();
    expect(screen.getByText("By title")).toBeInTheDocument();
    expect(screen.getByText("By priority")).toBeInTheDocument();
  });

  it("fires onSort with the picked criterion", async () => {
    const onSort = setup();
    openMenu();
    fireEvent.click(await screen.findByText("Sort cards"));
    fireEvent.click(await screen.findByText("By due date"));
    expect(onSort).toHaveBeenCalledWith("dueDate");
  });

  it("fires the priority criterion", async () => {
    const onSort = setup();
    openMenu();
    fireEvent.click(await screen.findByText("Sort cards"));
    fireEvent.click(await screen.findByText("By priority"));
    expect(onSort).toHaveBeenCalledWith("priority");
  });

  it("inlines the criteria at phone width instead of clipping a submenu", async () => {
    mockNarrow();
    const onSort = setup();
    openMenu();
    expect(await screen.findByText("Sort cards")).toBeInTheDocument();
    fireEvent.click(screen.getByText("By priority"));
    expect(onSort).toHaveBeenCalledWith("priority");
  });

  it("shows the Russian priority label", async () => {
    render(
      <I18nProvider i18n={testI18n("ru")}>
        <ColumnMenu
          onRename={vi.fn()}
          onDuplicate={vi.fn()}
          onDelete={vi.fn()}
          onSort={vi.fn()}
          onSetWipLimit={vi.fn()}
          onArchiveCards={vi.fn()}
        />
      </I18nProvider>,
    );
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Опции колонки" }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(await screen.findByText("Сортировать карточки"));
    expect(await screen.findByText("По приоритету")).toBeInTheDocument();
  });
});

describe("ColumnMenu — WIP limit (TASK-13)", () => {
  // Radix DropdownMenu opens on pointerdown (not click).
  const openMenu = () => {
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Column options" }),
      { button: 0, ctrlKey: false },
    );
  };

  it("shows the WIP limit item and fires onSetWipLimit", async () => {
    const onSetWipLimit = vi.fn();
    render(
      <I18nProvider>
        <ColumnMenu
          onRename={vi.fn()}
          onDuplicate={vi.fn()}
          onDelete={vi.fn()}
          onSort={vi.fn()}
          onSetWipLimit={onSetWipLimit}
          onArchiveCards={vi.fn()}
          wipLimit={3}
        />
      </I18nProvider>,
    );
    openMenu();
    // The current limit is previewed next to the item label (assert before
    // clicking — Radix unmounts the menu when the item activates).
    expect(await screen.findByText("3")).toBeInTheDocument();
    fireEvent.click(screen.getByText("WIP limit"));
    expect(onSetWipLimit).toHaveBeenCalledOnce();
  });
});

describe("ColumnMenu — duplicate column blocked at the board limit", () => {
  const openMenu = () => {
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Column options" }),
      { button: 0, ctrlKey: false },
    );
  };

  it("enables the item by default", async () => {
    render(
      <I18nProvider>
        <ColumnMenu
          onRename={vi.fn()}
          onDuplicate={vi.fn()}
          onDelete={vi.fn()}
          onSort={vi.fn()}
          onSetWipLimit={vi.fn()}
          onArchiveCards={vi.fn()}
        />
      </I18nProvider>,
    );
    openMenu();
    expect(await screen.findByText("Duplicate column")).toBeEnabled();
  });

  it("disables the item with a reason while the board is full", async () => {
    render(
      <I18nProvider>
        <ColumnMenu
          onRename={vi.fn()}
          onDuplicate={vi.fn()}
          onDelete={vi.fn()}
          onSort={vi.fn()}
          onSetWipLimit={vi.fn()}
          onArchiveCards={vi.fn()}
          duplicateDisabled
          duplicateDisabledReason="Column limit reached (12)"
        />
      </I18nProvider>,
    );
    openMenu();
    const item = await screen.findByText("Duplicate column");
    // Radix menu items signal via aria-disabled/data-disabled, not the
    // native attribute.
    expect(item.closest('[role="menuitem"]')).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(item.closest('[role="menuitem"]')).toHaveAttribute(
      "title",
      "Column limit reached (12)",
    );
  });
});

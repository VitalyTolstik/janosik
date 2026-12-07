import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ViewSwitcher } from "@/components/board/ViewSwitcher";
import { I18nProvider } from "@/i18n";

/**
 * JC-130 breakpoint ladder: below 480 px the switcher is a single
 * "current view" dropdown button, 480–1023 px the four 44 px icon segments,
 * from 1024 px segments with visible labels.
 */

function mockMedia(active: (query: string) => boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: active(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ViewSwitcher modes", () => {
  it("collapses to one dropdown button below 480 px", () => {
    mockMedia((query) => query === "(max-width: 479px)");
    const onChange = vi.fn();
    render(
      <I18nProvider>
        <ViewSwitcher value="board" onChange={onChange} />
      </I18nProvider>,
    );

    // No segments in the DOM; the trigger names the current view.
    expect(screen.queryByTestId("view-table")).toBeNull();
    const trigger = screen.getByRole("button", { name: "View: Board" });
    expect(screen.getByRole("group", { name: "View" })).toContainElement(
      trigger,
    );

    // Radix menus open on pointerdown; the four views live in the menu.
    fireEvent.pointerDown(trigger, { button: 0 });
    expect(screen.getByTestId("view-board")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("view-table"));
    expect(onChange).toHaveBeenCalledWith("table");
  });

  it("marks the current view inside the dropdown", () => {
    mockMedia((query) => query === "(max-width: 479px)");
    render(
      <I18nProvider>
        <ViewSwitcher value="calendar" onChange={vi.fn()} />
      </I18nProvider>,
    );
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "View: Calendar" }),
      {
        button: 0,
      },
    );
    // The check mark is the visible "current" marker; no other view has one.
    expect(
      screen.getByTestId("view-calendar").querySelector(".lucide-check"),
    ).not.toBeNull();
    for (const id of ["board", "table", "watch"]) {
      expect(
        screen.getByTestId(`view-${id}`).querySelector(".lucide-check"),
      ).toBeNull();
    }
  });

  it("renders icon segments between 480 and 1023 px", () => {
    mockMedia(() => false);
    render(
      <I18nProvider>
        <ViewSwitcher value="board" onChange={vi.fn()} />
      </I18nProvider>,
    );
    for (const id of ["board", "calendar", "table", "watch"]) {
      expect(screen.getByTestId(`view-${id}`)).toBeInTheDocument();
    }
    // Labels stay screen-reader-only in this mode.
    expect(screen.getByText("Calendar")).toHaveClass("sr-only");
  });

  it("shows visible labels from 1024 px", () => {
    mockMedia((query) => query === "(min-width: 1024px)");
    render(
      <I18nProvider>
        <ViewSwitcher value="board" onChange={vi.fn()} />
      </I18nProvider>,
    );
    expect(screen.getByText("Calendar")).not.toHaveClass("sr-only");
    expect(screen.getByRole("button", { name: "Watch" })).toBeInTheDocument();
  });
});

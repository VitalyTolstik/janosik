import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FilterBar, FilterExtras } from "@/components/board/FilterBar";
import { I18nProvider } from "@/i18n";
import type { Label } from "@janosik/shared";
import {
  EMPTY_FILTER,
  resolveFilterChange,
  type CardFilter,
} from "@/utils/filter";

/**
 * The faceted filters (due date, labels, creation date) live behind a single
 * "Filters" popover button; the due facet reuses the TASK-4 status model
 * (overdue / soon ≤24 h / no due date).
 */

const LABELS: Label[] = [
  { id: "l1", name: "Bug", color: "red" },
  { id: "l2", name: "Feature", color: "blue" },
];

function renderBar(filter: CardFilter = EMPTY_FILTER) {
  const onChange = vi.fn();
  render(
    <I18nProvider>
      <FilterBar filter={filter} labels={LABELS} onChange={onChange} />
      {/* JC-130: the result chrome (count, chips, hint) lives in FilterExtras,
          a sibling block below the toolbar row. */}
      <FilterExtras
        filter={filter}
        labels={LABELS}
        matchCount={3}
        onChange={onChange}
      />
    </I18nProvider>,
  );
  return onChange;
}

/** Pins matchMedia so the JC-130 breakpoint ladder renders one mode. */
function mockMedia(active: (query: string) => boolean) {
  return vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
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

/**
 * Apply the last change the bar emitted on top of `current` — the same way
 * BoardSection resolves it. The reducer form is what keeps two quick facet
 * picks from overwriting each other.
 */
function lastApplied(
  onChange: ReturnType<typeof vi.fn>,
  current: CardFilter = EMPTY_FILTER,
): CardFilter {
  const change = onChange.mock.lastCall?.[0];
  if (change === undefined) throw new Error("FilterBar emitted no change");
  return resolveFilterChange(change, current);
}

describe("FilterBar", () => {
  it("keeps rapid text edits while the filter navigation is still pending", async () => {
    const onChange = renderBar();
    const search = screen.getByTestId("filter-search-input");
    for (const value of ["N", "No", "Nor", "North", "North mapping"]) {
      fireEvent.change(search, { target: { value } });
      expect(search).toHaveValue(value);
    }
    await waitFor(() =>
      expect(lastApplied(onChange).query).toBe("North mapping"),
    );
    fireEvent.change(search, { target: { value: "North" } });
    expect(search).toHaveValue("North");
    await waitFor(() => expect(lastApplied(onChange).query).toBe("North"));
  });

  it("keeps composition local and applies the completed IME query once", async () => {
    const onChange = renderBar();
    const search = screen.getByTestId("filter-search-input");
    fireEvent.compositionStart(search);
    fireEvent.change(search, { target: { value: "東" } });
    fireEvent.change(search, { target: { value: "東京" } });
    expect(search).toHaveValue("東京");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.compositionEnd(search, { data: "東京" });
    await waitFor(() => expect(lastApplied(onChange).query).toBe("東京"));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("focuses the search only when the key types a slash (M38)", () => {
    renderBar();
    const search = screen.getByLabelText("Search cards", { selector: "input" });

    // AZERTY/QWERTZ/RU put `.`, `-` or `:` on the physical Slash key; those
    // characters must not steal focus from whatever the user is doing.
    fireEvent.keyDown(window, { key: ".", code: "Slash", shiftKey: false });
    expect(search).not.toHaveFocus();

    // The character wins even when it sits on a different physical key.
    fireEvent.keyDown(window, { key: "/", code: "Period" });
    expect(search).toHaveFocus();
  });

  it("keeps the active result/reset row mobile-safe under the saved-views trigger", () => {
    renderBar({ ...EMPTY_FILTER, due: "overdue" });
    const row = screen.getByTestId("filter-match-count").parentElement;
    // 390 px contract: the row takes the available width and wraps instead
    // of forcing the FilterBar past the card/board edge; desktop returns to
    // the inline right-aligned layout.
    expect(row).toHaveClass(
      "w-full",
      "flex-wrap",
      "justify-end",
      "gap-2",
      "sm:ml-auto",
      "sm:w-auto",
    );
    expect(screen.getByTestId("filter-reset")).toHaveClass("h-8");
    expect(screen.getByTestId("filter-bar")).toHaveClass("contents");
  });

  it("gives the filters trigger a 44px touch target on mobile", () => {
    renderBar();
    expect(screen.getByTestId("filter-facets-trigger")).toHaveClass(
      "max-lg:h-11",
    );
  });

  it("keeps the search input inline and the facets behind the popover", async () => {
    renderBar();
    expect(
      screen.getByLabelText("Search cards", { selector: "input" }),
    ).toBeInTheDocument();

    // Facet options are not rendered until the popover opens.
    expect(screen.queryByText("Overdue")).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    );
    expect(screen.getByText("Overdue")).toBeInTheDocument();
    expect(screen.getByText("Feature")).toBeInTheDocument();
  });

  it("keeps the popover scrollable so every facet stays reachable", async () => {
    renderBar();
    await userEvent.click(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    );

    // On short viewports the panel is capped to the available height and
    // scrolls as one surface (no nested label-list scroller).
    const popover = screen.getByTestId("filters-popover");
    expect(popover).toHaveClass("overflow-y-auto", "overscroll-contain");
    expect(
      screen.getByRole("checkbox", { name: "Bug" }).parentElement,
    ).not.toHaveClass("overflow-y-auto");
  });

  it("selects a due status from the popover", async () => {
    const onChange = renderBar();
    await userEvent.click(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    );
    await userEvent.click(screen.getByRole("radio", { name: "Overdue" }));
    expect(lastApplied(onChange)).toEqual({
      ...EMPTY_FILTER,
      due: "overdue",
    });
  });

  it("moves through a radio facet with arrow keys (TASK-152, C17)", async () => {
    const onChange = renderBar();
    await userEvent.click(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    );

    const checked = screen.getByRole("radio", { name: "Any due date" });
    checked.focus();
    fireEvent.keyDown(checked, { key: "ArrowDown" });

    expect(lastApplied(onChange)).toEqual({
      ...EMPTY_FILTER,
      due: "overdue",
    });
    expect(screen.getByRole("radio", { name: "Overdue" })).toHaveFocus();
  });

  it("toggles a label checkbox from the popover", async () => {
    const onChange = renderBar();
    await userEvent.click(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "Bug" }));
    // The click can arrive while the previous URL write is still in a router
    // transition. Resolving against that newer state must keep its facet;
    // the old object-shaped update dropped it.
    const newer = { ...EMPTY_FILTER, blocked: true };
    expect(lastApplied(onChange, newer)).toEqual({
      ...newer,
      labelIds: ["l1"],
    });
  });

  it("toggles a priority checkbox from the popover", async () => {
    const onChange = renderBar();
    await userEvent.click(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "Blocker" }));
    expect(lastApplied(onChange)).toEqual({
      ...EMPTY_FILTER,
      priorities: ["blocker"],
    });
  });

  it("switches the label match mode between any and all", async () => {
    const onChange = renderBar();
    await userEvent.click(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    );
    const group = screen.getByRole("radiogroup", { name: "Label match mode" });
    expect(group).toHaveTextContent("Any");
    expect(group).toHaveTextContent("All");
    await userEvent.click(screen.getByRole("radio", { name: "All" }));
    expect(lastApplied(onChange)).toEqual({
      ...EMPTY_FILTER,
      labelMatch: "all",
    });
  });

  it("shows the active facet count on the filters button", () => {
    renderBar({ ...EMPTY_FILTER, due: "soon", labelIds: ["l1"] });
    expect(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    ).toHaveTextContent("2");
  });

  it("renders removable chips for the active facets", async () => {
    const current: CardFilter = {
      ...EMPTY_FILTER,
      due: "overdue",
      noLabel: true,
    };
    const onChange = renderBar(current);

    expect(screen.getByText("Overdue")).toBeInTheDocument();
    await userEvent.click(
      screen.getAllByRole("button", { name: "Remove label" })[0],
    );
    expect(lastApplied(onChange, current)).toEqual({
      ...EMPTY_FILTER,
      due: "any",
      noLabel: true,
    });
  });

  it("renders a removable chip for the relative created window", async () => {
    const current = { ...EMPTY_FILTER, created: "7d" as const };
    const onChange = renderBar(current);

    // The window is a live facet like any other: visible and switchable
    // without reopening the popover.
    expect(screen.getByText("Last 7 days")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove label" }));
    expect(lastApplied(onChange, current)).toEqual({
      ...EMPTY_FILTER,
      created: "any",
    });
  });

  it("renders removable chips for priority, assignee and link facets", () => {
    const current = {
      ...EMPTY_FILTER,
      priorities: ["high" as const],
      assignees: ["u-1"],
      blocked: true,
      hasLinks: true,
    };
    const onChange = renderBar(current);

    // Every active facet is visible, not just the due/label/created trio.
    expect(screen.getAllByTestId("filter-chip")).toHaveLength(4);
    expect(screen.getByText("High")).toBeInTheDocument();
    // With no roster (request failed/not loaded) a preserved assignee keeps
    // its filter value but shows a friendly fallback, never the raw uuid.
    expect(screen.getByText("Unknown user")).toBeInTheDocument();
    expect(screen.queryByText("u-1")).not.toBeInTheDocument();
    expect(screen.getByText("Blocked")).toBeInTheDocument();
    expect(screen.getByText("Has links")).toBeInTheDocument();

    const chip = (facet: string) =>
      document.querySelector(
        `[data-testid="filter-chip"][data-facet="${facet}"]`,
      ) as HTMLElement;
    fireEvent.click(
      within(chip("priority")).getByRole("button", { name: "Remove label" }),
    );
    expect(lastApplied(onChange, current)).toEqual({
      ...EMPTY_FILTER,
      assignees: ["u-1"],
      blocked: true,
      hasLinks: true,
    });

    fireEvent.click(
      within(chip("links")).getByRole("button", { name: "Remove label" }),
    );
    // The second click composes on the first: both facets stay removed.
    expect(
      lastApplied(onChange, {
        ...EMPTY_FILTER,
        assignees: ["u-1"],
        blocked: true,
        hasLinks: true,
      }),
    ).toEqual({
      ...EMPTY_FILTER,
      assignees: ["u-1"],
      blocked: true,
    });
  });

  it("retires the relative window when a calendar day is picked", async () => {
    const onChange = renderBar();
    await userEvent.click(
      screen.getByRole("button", { name: /^Filters(?: \d+)?$/ }),
    );
    await userEvent.click(screen.getByRole("radio", { name: "Last 30 days" }));

    // Open the calendar and pick a day; the lazy chunk needs a longer wait.
    await userEvent.click(screen.getByRole("radio", { name: /On date/ }));
    await waitFor(
      () => {
        expect(
          document.querySelectorAll("button[data-day]").length,
        ).toBeGreaterThan(0);
      },
      { timeout: 15_000 },
    );
    await userEvent.click(
      [...document.querySelectorAll("button[data-day]")].find(
        (b) => b.textContent === "15",
      ) as HTMLElement,
    );

    expect(document.querySelector("[data-calendar-toggle]")).toHaveFocus();

    // The window must not survive as a dormant facet — otherwise it
    // resurrects when the exact-day chip is removed.
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    expect(lastApplied(onChange)).toEqual({
      ...EMPTY_FILTER,
      created: "any",
      createdOn: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-15`,
    });
  });
});

describe("FilterBar compact search (JC-130)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("collapses to a 44px icon below sm and expands in place", async () => {
    mockMedia((query) => query === "(max-width: 639px)");
    render(
      <I18nProvider>
        <FilterBar filter={EMPTY_FILTER} labels={LABELS} onChange={vi.fn()} />
      </I18nProvider>,
    );
    expect(screen.queryByTestId("filter-search-input")).toBeNull();
    await userEvent.click(screen.getByTestId("filter-search-expand"));
    expect(screen.getByTestId("filter-search-input")).toHaveFocus();
  });

  it("keeps the query when the expanded field folds back", async () => {
    mockMedia((query) => query === "(max-width: 639px)");
    const onChange = vi.fn();
    // The query arrives from the URL (BoardSection), not from this render.
    render(
      <I18nProvider>
        <FilterBar
          filter={{ ...EMPTY_FILTER, query: "checkout" }}
          labels={LABELS}
          onChange={onChange}
        />
      </I18nProvider>,
    );
    // The folded icon marks the running query with its dot, and the
    // accessible name tells screen readers a filter is active.
    expect(screen.getByTestId("filter-search-active-dot")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Search (filter active)" }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("filter-search-expand"));
    expect(screen.getByTestId("filter-search-input")).toHaveValue("checkout");
    // X folds the field back without clearing the query, and focus lands on
    // the expand button instead of dropping to <body>.
    await userEvent.click(
      screen.getByRole("button", { name: "Collapse search" }),
    );
    expect(screen.queryByTestId("filter-search-input")).toBeNull();
    expect(screen.getByTestId("filter-search-expand")).toHaveFocus();
    expect(screen.getByTestId("filter-search-active-dot")).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("folds the expanded search with Esc and expands it with /", async () => {
    mockMedia((query) => query === "(max-width: 639px)");
    render(
      <I18nProvider>
        <FilterBar filter={EMPTY_FILTER} labels={LABELS} onChange={vi.fn()} />
      </I18nProvider>,
    );
    await userEvent.click(screen.getByTestId("filter-search-expand"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("filter-search-input")).toBeNull();
    // `/` expands the collapsed search first, then focuses the field.
    fireEvent.keyDown(window, { key: "/", code: "Slash" });
    expect(screen.getByTestId("filter-search-input")).toHaveFocus();
  });
});

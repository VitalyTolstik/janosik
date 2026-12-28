import { test, expect } from "@/fixtures/board.js";

/**
 * JC-130 — the board toolbar (filters → board appearance) is exactly one row
 * from narrow phones to desktop: compact search, overflow when the board is
 * too narrow for every button, and filter results below the row.
 */

/** Clusters visible toolbar controls by vertical overlap and measures their heights. */
async function toolbarMetrics(
  page: import("@playwright/test").Page,
): Promise<{ rows: number; overflow: number; heights: number[] }> {
  return page.getByTestId("board-toolbar").evaluate((el) => {
    const bar = el as HTMLElement;
    const boxes: { t: number; b: number }[] = [];
    const walk = (node: Element): void => {
      for (const child of Array.from(node.children)) {
        const cs = getComputedStyle(child as HTMLElement);
        if (cs.display === "contents") {
          walk(child);
          continue;
        }
        const rect = (child as HTMLElement).getBoundingClientRect();
        if (cs.visibility !== "hidden" && rect.width > 0 && rect.height > 0) {
          boxes.push({ t: rect.y, b: rect.y + rect.height });
        }
      }
    };
    walk(bar);
    boxes.sort((a, b) => a.t - b.t);
    let rows = 0;
    let curB = -1;
    for (const box of boxes) {
      if (box.t >= curB) rows += 1;
      curB = Math.max(curB, box.b);
    }
    const segments = bar.querySelectorAll(
      '[data-testid="view-switcher"] button',
    );
    const heights = new Set([
      ...boxes.map(({ t, b }) => b - t),
      ...Array.from(
        segments,
        (segment) => segment.getBoundingClientRect().height,
      ),
    ]);
    return {
      rows: rows || 1,
      overflow: bar.scrollWidth - bar.clientWidth,
      heights: [...heights],
    };
  });
}

for (const width of [280, 301, 320, 390, 640, 1024, 1440]) {
  test(`the toolbar stays one row at ${width}px`, async ({ page, board }) => {
    await page.setViewportSize({ width, height: 900 });
    await board.open(page);
    const metrics = await toolbarMetrics(page);
    expect(metrics.rows, `${width}px toolbar rows`).toBe(1);
    expect(metrics.overflow).toBeLessThanOrEqual(0);
    expect(metrics.heights).toEqual([width < 1024 ? 44 : 32]);
  });
}

test("toolbar keeps every control in reach beside an open card", async ({
  page,
  board,
}) => {
  const column = await board.column("Open card");
  const card = await board.card(column, "Toolbar layout");
  await page.setViewportSize({ width: 1280, height: 900 });
  await board.open(page);
  const cardUrl = new URL(page.url());
  cardUrl.searchParams.set("card", card);
  await page.goto(cardUrl.href);
  await expect(page.getByTestId("card-dialog")).toBeVisible();
  await expect(page.getByTestId("saved-views-menu")).toBeVisible();

  const toolbar = page.getByTestId("board-toolbar");
  const search = toolbar.getByTestId("filter-search-expand");
  const facets = toolbar.getByTestId("filter-facets-trigger");
  const overflow = toolbar.getByTestId("board-toolbar-overflow");
  for (const width of [721, 768, 799, 1000, 1024, 1100, 1175]) {
    await page.setViewportSize({ width, height: 900 });
    const searchControl =
      width < 1152 ? search : toolbar.getByTestId("filter-search-input");
    await expect(searchControl).toBeVisible();
    await expect(
      width < 799 ? overflow : toolbar.getByTestId("board-toolbar-menu"),
    ).toBeVisible();
    await expect
      .poll(() => toolbarMetrics(page))
      .toEqual({ rows: 1, overflow: 0, heights: [width < 1024 ? 44 : 32] });

    if (width < 1152) {
      const searchBox = await search.boundingBox();
      const facetsBox = await facets.boundingBox();
      expect(searchBox?.width).toBe(facetsBox?.width);
    }
  }

  await page.setViewportSize({ width: 721, height: 900 });
  await expect(overflow).toBeVisible();
  await overflow.click({ timeout: 5000 });
  const savedViews = page.getByTestId("saved-views-panel");
  await page.getByTestId("saved-views-menu").click({ timeout: 5000 });
  await expect(savedViews).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(savedViews).toBeHidden();
  await expect(overflow).toHaveAttribute("aria-expanded", "true");
  const appearance = page.getByTestId("board-toolbar-menu");
  await expect(appearance).toBeInViewport();
  await appearance.click({ timeout: 5000 });
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByTestId("bulk-select-toggle").click();
  await expect(page.getByTestId("bulk-bar")).toBeVisible();
  await expect(overflow).toHaveAttribute("aria-expanded", "false");
  await search.click();
  await expect(toolbar.getByTestId("filter-search-input")).toBeFocused();
});

test("toolbar controls keep 44px touch targets below lg", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await board.open(page);
  // The compact search mounts its field only once expanded; expand first so
  // the field itself is part of the measurement below.
  await page.getByTestId("filter-search-expand").click();
  for (const width of [320, 390, 640, 1023]) {
    await page.setViewportSize({ width, height: 900 });
    const ids = [
      "filter-search-input",
      "filter-facets-trigger",
      "saved-views-menu",
      "view-switcher",
      "bulk-select-toggle",
      "board-toolbar-menu",
    ];
    const small = await page.evaluate((testIds) => {
      return testIds
        .map((id) => {
          const el = document.querySelector(`[data-testid="${id}"]`);
          if (!el) return `${id}:missing`;
          const r = el.getBoundingClientRect();
          return r.width >= 44 && r.height >= 44
            ? null
            : `${id}:${Math.round(r.width)}x${Math.round(r.height)}`;
        })
        .filter((entry): entry is string => entry !== null);
    }, ids);
    expect(small, `${width}px touch targets`).toEqual([]);
  }
});

test("compact search expands in place, keeps the query and folds back", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await board.open(page);

  // Below sm the search is a 44 px icon until tapped.
  await expect(page.getByTestId("filter-search-input")).toHaveCount(0);
  await page.getByTestId("filter-search-expand").click();
  const input = page.getByTestId("filter-search-input");
  await expect(input).toBeFocused();
  await input.fill("checkout");
  await expect(page).toHaveURL(/f\.q=checkout/);

  // X folds the field back and keeps the query (dot on the icon).
  await page.getByRole("button", { name: "Collapse search" }).click();
  await expect(input).toHaveCount(0);
  await expect(page.getByTestId("filter-search-active-dot")).toBeVisible();

  // `/` expands and focuses again; Esc folds without clearing.
  await page.keyboard.press("/");
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(page.getByTestId("filter-search-active-dot")).toBeVisible();

  expect((await toolbarMetrics(page)).rows).toBe(1);
});

test("the view dropdown switches the projection below 480px", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await board.open(page);

  const switcher = page.getByTestId("view-switcher");
  // Segments are not mounted; one button names the current view.
  await expect(switcher.getByTestId("view-table")).toHaveCount(0);
  await expect(
    switcher.getByRole("button", { name: "View: Board" }),
  ).toBeVisible();

  await switcher.getByRole("button").first().click();
  await page.getByTestId("view-table").click();
  await expect(
    switcher.getByRole("button", { name: "View: Table" }),
  ).toBeVisible();
});

test("filter chips render below the one-row toolbar at 390px", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await board.open(page);

  await page.getByTestId("filter-facets-trigger").click();
  await page.getByRole("radio", { name: "Overdue" }).click();
  await page.keyboard.press("Escape");

  await expect(page.getByTestId("filter-chip")).toHaveCount(1);
  // Chips live in the FilterExtras block, not inside the toolbar flex row.
  const chipsInToolbar = await page
    .getByTestId("board-toolbar")
    .evaluate(
      (el) => el.querySelectorAll('[data-testid="filter-chip"]').length,
    );
  expect(chipsInToolbar).toBe(0);
  expect((await toolbarMetrics(page)).rows).toBe(1);
});

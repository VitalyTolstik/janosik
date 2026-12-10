import type { Page } from "@playwright/test";

import { test, expect } from "@/fixtures/board.js";
import { dragCardToColumn } from "@/helpers/boards.js";
import { searchInput } from "@/helpers/filters.js";
import { boardMenuTrigger, openHelpMenu } from "@/helpers/header.js";
import { cardDialog, cardTitle, columnSection } from "@/helpers/history.js";
import { cursorCard } from "@/helpers/navigation.js";

const shortcutsPanel = (page: Page) =>
  page.getByRole("complementary", { name: "Keyboard shortcuts" });

test("opens the keyboard cheat sheet with ? and closes it with Escape", async ({
  page,
  board,
}) => {
  await board.open(page);

  await page.keyboard.press("?");

  const sheet = shortcutsPanel(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("heading")).toBeFocused();
  await expect(page.getByTestId("shortcuts-table")).toContainText("Ctrl+K");
  await expect(page.getByTestId("shortcuts-table")).toContainText("J");

  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
});

test("opens the keyboard cheat sheet from the Help menu", async ({
  page,
  board,
}) => {
  await board.open(page);

  await openHelpMenu(page);
  await page.getByTestId("help-shortcuts").click();

  const panel = shortcutsPanel(page);
  await expect(panel.getByRole("heading")).toBeFocused();
  await panel.getByRole("button", { name: "Close panel" }).click();
  await expect(boardMenuTrigger(page)).toBeFocused();
});

test("dismisses the panel on an outside click without stealing board focus", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const todo = await board.column("Todo");
  await board.card(todo, "Card to open");
  await board.open(page);

  await page.keyboard.press("?");
  const panel = shortcutsPanel(page);
  await panel.getByRole("heading").click();
  await expect(panel).toBeVisible();

  await page.getByTestId("board-main").click({ position: { x: 5, y: 5 } });
  await expect(panel).toBeHidden();

  await page.keyboard.press("?");
  await expect(panel).toBeVisible();
  const search = searchInput(page);
  await search.click();
  await expect(panel).toBeHidden();
  await expect(search).toBeFocused();
  await search.fill("Card to open");

  await search.fill("");
  await boardMenuTrigger(page).focus();
  await page.keyboard.press("?");
  await expect(panel).toBeVisible();
  await cardTitle(page, "Card to open").click();
  // RP-03: the card replaces the shortcuts panel in the same right-hand
  // slot rather than opening a centered modal on top of it.
  await expect(panel).toBeHidden();
  await expect(page.getByTestId("board-workspace")).toHaveAttribute(
    "data-panel-open",
    "true",
  );
  await expect(cardDialog(page)).toBeVisible();
});

test("dismisses column forms outside the panel on desktop", async ({
  page,
  board,
}) => {
  await board.column("Workspace");
  await board.open(page);
  for (const width of [768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const options = page.getByRole("button", {
      name: "Column options",
      exact: true,
    });
    for (const [action, field] of [
      ["Rename", "column-rename"],
      ["WIP limit", "wip-limit"],
    ]) {
      await options.click();
      await page.getByRole("menuitem", { name: action, exact: true }).click();
      const input = page.locator(`input[name="${field}"]`);
      await expect(input).toBeFocused();
      await page.getByTestId("board-main").click({ position: { x: 4, y: 5 } });
      await expect(input).toBeHidden();
    }
    await page.screenshot({
      path: test.info().outputPath(`column-outside-${width}.png`),
      animations: "disabled",
    });
  }
});

test("the desktop board stays live and keeps its scroll beside the panel", async ({
  page,
  board,
}) => {
  // The panel slides for 260ms. CI can start the drag or Escape while that
  // transition is still settling; reduced motion keeps the layout final.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const todo = await board.column("Todo");
  await board.column("Doing");
  for (const index of [1, 2, 3, 4, 5]) {
    await board.column(`More work ${index}`);
  }
  await board.card(todo, "Card to move");
  for (let index = 0; index < 12; index += 1) {
    await board.card(todo, `Task ${index}`);
  }
  await board.open(page);

  const main = page.getByTestId("board-main");
  // The columns scroller, named by its data attribute: the toolbar row also
  // carries overflow-x-auto (it scrolls horizontally in narrow containers),
  // so a bare class match would be a strict-mode violation.
  const boardScroll = main.locator('[data-workspace-scroll="columns"]');
  const columnScroll = columnSection(page, "Todo").getByTestId(
    "column-card-scroll",
  );
  await boardScroll.evaluate((element) => {
    element.scrollLeft = 120;
  });
  await columnScroll.evaluate((element) => {
    element.scrollTop = 90;
  });

  await page.keyboard.press("?");
  const panel = shortcutsPanel(page);
  await expect(panel.getByRole("heading")).toBeFocused();
  const geometry = () =>
    panel.evaluate((element) => {
      const { x, width, top } = element.getBoundingClientRect();
      const workspace = element.closest(".board-workspace")!;
      return {
        width,
        x,
        top,
        boardRight: workspace.firstElementChild!.getBoundingClientRect().right,
        workspaceTop: workspace.getBoundingClientRect().top,
      };
    });
  await expect.poll(async () => Math.round((await geometry()).width)).toBe(547);
  await expect.poll(async () => Math.round((await geometry()).x)).toBe(893);
  const settled = await geometry();
  expect(settled.boardRight).toBeCloseTo(settled.x, 0);
  expect((await geometry()).top).toBe((await geometry()).workspaceTop);
  expect(await boardScroll.evaluate((element) => element.scrollLeft)).toBe(120);
  expect(await columnScroll.evaluate((element) => element.scrollTop)).toBe(90);

  await page.getByTestId("filter-facets-trigger").press("Enter");
  const popup = page.getByTestId("filters-popover");
  await expect(popup).toBeVisible();
  // Filters occupy the same workspace slot and replace the shortcuts panel.
  await expect(panel).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await boardMenuTrigger(page).focus();
  await page.keyboard.press("?");
  await expect(panel).toBeVisible();

  const filter = searchInput(page);
  await filter.fill("Card to move");
  await filter.click();
  await expect(filter).toBeFocused();
  await filter.press("Escape");
  await expect(filter).toHaveValue("");
  // Escape belongs to the panel now: it clears the board filter and closes
  // the panel. Reopen it before checking the board stays live underneath.
  await expect(panel).toBeHidden();
  // Escape left focus in the filter; leave the text field before pressing ?.
  await boardMenuTrigger(page).focus();
  await page.keyboard.press("?");
  await expect(panel).toBeVisible();

  await boardScroll.evaluate((element) => {
    element.scrollLeft = 0;
  });
  await columnScroll.evaluate((element) => {
    element.scrollTop = 0;
  });
  await dragCardToColumn(page, "Card to move", "Doing");
  await expect(columnSection(page, "Doing")).toContainText("Card to move");
  await expect(panel).toBeVisible();
});

for (const width of [320, 390]) {
  test(`the ${width}px panel fills the workspace and keeps the board out of focus`, async ({
    page,
    board,
  }) => {
    await page.setViewportSize({ width, height: 600 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await board.open(page);
    // JC-130: the compact search must be expanded for the focus probe below.
    await page.getByTestId("filter-search-expand").click();
    await openHelpMenu(page);
    await page.getByTestId("help-shortcuts").click();

    const panel = shortcutsPanel(page);
    await expect(panel.getByRole("heading")).toBeFocused();
    const workspace = page.getByTestId("board-workspace");
    await expect(workspace.locator("[data-workspace-page]")).toHaveAttribute(
      "inert",
      "",
    );
    const bounds = await panel.boundingBox();
    expect(bounds?.x).toBe(0);
    expect(bounds?.width).toBe(width);
    expect(bounds?.y).toBe((await workspace.boundingBox())?.y);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    expect(
      await panel.evaluate(
        (element) =>
          getComputedStyle(element.parentElement!).transitionProperty,
      ),
    ).toBe("none");

    await page
      .getByTestId("filter-search-input")
      .evaluate((element) => element.focus());
    await expect(panel.getByRole("heading")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(
      workspace.locator("[data-workspace-page]"),
    ).not.toHaveAttribute("inert");
    await expect(boardMenuTrigger(page)).toBeFocused();
  });
}

test("keeps the ? shortcut out of text fields", async ({ page, board }) => {
  await board.open(page);
  const input = searchInput(page);
  await input.click();

  await page.keyboard.press("?");

  await expect(input).toHaveValue("?");
  await expect(shortcutsPanel(page)).toBeHidden();
});

test("moves the keyboard cursor through cards with j and k", async ({
  page,
  board,
}) => {
  const columnId = await board.column("Todo");
  await board.card(columnId, "First card");
  await board.card(columnId, "Second card");
  await board.card(columnId, "Third card");
  await board.open(page);

  await page.keyboard.press("k");
  await expect(cursorCard(page)).toContainText("Third card");

  await page.keyboard.press("k");
  await expect(cursorCard(page)).toContainText("Second card");

  await page.keyboard.press("j");
  await expect(cursorCard(page)).toContainText("Third card");

  await page.keyboard.press("j");
  await expect(cursorCard(page)).toContainText("Third card");
});

test("opens the selected card with e", async ({ page, board }) => {
  const columnId = await board.column("Todo");
  await board.card(columnId, "First card");
  const cardId = await board.card(columnId, "Second card");
  await board.open(page);

  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("e");

  const dialog = cardDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Second card",
  );
  await expect(page).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${cardId}$`),
  );
});

test("opens the focused card with Enter, not the cursor card", async ({
  page,
  board,
}) => {
  const columnId = await board.column("Todo");
  await board.card(columnId, "First card");
  const secondId = await board.card(columnId, "Second card");
  await board.open(page);
  await page.keyboard.press("j");
  await expect(cursorCard(page)).toContainText("First card");

  await page.getByRole("group", { name: "Second card", exact: true }).focus();
  await page.keyboard.press("Enter");

  const dialog = cardDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Second card",
  );
  await expect(page).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${secondId}$`),
  );
});

test("starts a new card in the cursor column with n", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Todo card");
  const doing = await board.column("Doing");
  await board.card(doing, "Doing card");
  await board.open(page);

  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("n");

  const doingSection = columnSection(page, "Doing");
  const composer = doingSection.locator('[name="card-composer"]');
  await expect(composer).toBeVisible();
  await expect(composer).toBeFocused();
  await composer.fill("Keyboard card");
  await composer.press("Enter");

  await expect(
    doingSection.getByTestId("card-title").filter({ hasText: "Keyboard card" }),
  ).toBeVisible();
});

test("opens the column composer with c", async ({ page, board }) => {
  await board.column("Todo");
  await board.open(page);

  await page.keyboard.press("c");

  const input = page.locator('[name="column-create"]');
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  await input.fill("Keyboard column");
  await input.press("Enter");

  await expect(
    page.getByRole("group", { name: "Keyboard column", exact: true }),
  ).toBeVisible();
});

test("clears the keyboard cursor with Escape", async ({ page, board }) => {
  const columnId = await board.column("Todo");
  await board.card(columnId, "First card");
  await board.open(page);
  await page.keyboard.press("j");
  await expect(cursorCard(page)).toBeVisible();

  await page.keyboard.press("Escape");

  await expect(cursorCard(page)).toHaveCount(0);
  await expect(cardDialog(page)).toBeHidden();
});

test("ignores single-letter shortcuts while typing", async ({
  page,
  board,
}) => {
  await board.column("Todo");
  await board.open(page);
  await page.keyboard.press("n");
  const composer = page.locator('[name="card-composer"]');
  await expect(composer).toBeFocused();

  await page.keyboard.type("j");

  await expect(composer).toHaveValue("j");
  await expect(cursorCard(page)).toHaveCount(0);
});

test("ignores board shortcuts while the card context menu is open", async ({
  page,
  board,
}) => {
  const columnId = await board.column("Todo");
  await board.card(columnId, "First card");
  await board.card(columnId, "Second card");
  await board.open(page);

  await cardTitle(page, "First card").click({ button: "right" });
  await expect(page.getByTestId("card-context-menu")).toBeVisible();

  await page.keyboard.press("j");

  await expect(cursorCard(page)).toHaveCount(0);
});

test("ignores the ? shortcut while the card context menu is open", async ({
  page,
  board,
}) => {
  const columnId = await board.column("Todo");
  await board.card(columnId, "First card");
  await board.open(page);

  await cardTitle(page, "First card").click({ button: "right" });
  await expect(page.getByTestId("card-context-menu")).toBeVisible();

  await page.keyboard.press("?");

  await expect(shortcutsPanel(page)).toBeHidden();
});

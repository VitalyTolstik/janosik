import { type Locator, type Page } from "@playwright/test";

import { expect, test } from "@/fixtures/board.js";
import { openDataMenu } from "@/helpers/data.js";
import {
  openBoardMenu,
  openBoardSettings,
  openCardArchive,
  openMembers,
  openShare,
} from "@/helpers/header.js";
import { columnSection, undo } from "@/helpers/history.js";
import {
  expectInsideViewport,
  expectNoOwnOverflow,
  expectNoPageOverflow,
  touchDoubleTap,
  touchSwipe,
} from "@/helpers/touch.js";
import { openView } from "@/helpers/views.js";

/**
 * 390 px layout and touch-gesture regression suite (TASK-31).
 *
 * The phone width is where the old chrome overflowed: the header packed two
 * icon rows, the calendar kept its 224 px unscheduled rail next to seven day
 * columns, and the table forced its four fixed-width columns into ~350 px.
 * Every dialog opened here must fit the viewport and scroll only vertically,
 * and the gestures that already existed (double-tap rename, touch card
 * creation, column scrolling, closing dialogs) must keep working.
 */

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});

test("the mobile context really emulates a touch device", async ({ page }) => {
  // Canary for browser-emulation regressions: Chrome stable >= 157 re-applies
  // its headless --blink-settings pointer flags over DevTools touch emulation
  // (chromium#581922008), silently flipping every `no-hover:` style off so the
  // touch tests below die on invisible targets with bare tap timeouts. Fail
  // loudly here with the actual reason instead.
  await page.setContent("<p>touch check</p>");
  const probe = await page.evaluate(() => ({
    hoverNone: matchMedia("(hover: none)").matches,
    touchPoints: navigator.maxTouchPoints,
  }));
  expect(probe.hoverNone, "hover: none must match under touch emulation").toBe(
    true,
  );
  expect(
    probe.touchPoints,
    "touch emulation must report touch points",
  ).toBeGreaterThan(0);
});

async function expectDialogFits(page: Page, locator: Locator, label: string) {
  await expect(locator).toBeVisible();
  await expectInsideViewport(locator, label);
  await expectNoOwnOverflow(locator, label);
  await expectNoPageOverflow(page, label);
}

/**
 * The house press affordance scales any button to 0.97 while it is `:active`,
 * so a tap followed by an immediate `boundingBox()` can read 42.68 px for a
 * real 44 px target. Wait for the press transition instead of failing the
 * target-size check mid-press.
 */
async function expectTouchTarget(locator: Locator) {
  await expect
    .poll(async () => {
      const box = await locator.boundingBox();
      return box ? Math.min(box.width, box.height) : 0;
    })
    .toBeGreaterThanOrEqual(44);
}

/**
 * The Data menu and dialogs are real phone controls (QA-02/H1): the card
 * archive is the only in-app recovery path for an archived card. Open it the
 * way a user would, with a tap.
 */

test("the notifications bell is reachable on the phone board", async ({
  page,
  board,
}) => {
  await board.open(page);

  const bell = page.getByTestId("notifications-bell");
  await expect(bell).toBeVisible();
  await expectInsideViewport(bell, "notifications bell");
  await expectNoPageOverflow(page, "phone board with the notifications bell");

  await bell.tap();
  const panel = page.getByTestId("inbox-workspace-panel");
  await expect(panel).toBeVisible();
  // The shared panel slides in; wait for the 260 ms motion before measuring.
  await expect
    .poll(async () => {
      const box = await panel.boundingBox();
      return box === null ? Number.POSITIVE_INFINITY : box.x + box.width;
    })
    .toBeLessThanOrEqual(390.5);
  await expectInsideViewport(panel, "notifications panel");

  // INBOX-12: the phone bell opens the same full inbox in the common
  // workspace panel, not a modal bottom sheet. The board page is inert while
  // the panel is open; Escape returns focus to the bell.
  await expect(page).toHaveURL(/\/inbox(?:\?|$)/);
  await expect(panel).toHaveRole("complementary");
  await expect(page.getByTestId("inbox-sheet-handle")).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Inbox" })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  // The one-row phone header keeps the account entry inside the Board burger
  // menu; the burger trigger is the right-side header control that must stay
  // reachable (and unobstructed by any leftover panel overlay) after Escape.
  await expect(page.getByTestId("board-menu-trigger")).toBeVisible();
  const reachable = await page
    .getByTestId("board-menu-trigger")
    .evaluate((trigger) => {
      const rect = trigger.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return hit !== null && (hit === trigger || trigger.contains(hit));
    });
  expect(reachable).toBe(true);
});

test("header, filters and view controls fit a phone without sideways scroll", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Mobile card");
  await board.open(page);

  await expectNoPageOverflow(page, "board");
  const header = page.locator("header").first();
  await expectInsideViewport(header, "header");
  await expectNoOwnOverflow(header, "header");
  await expect(
    page.getByRole("button", { name: "Switch board" }),
  ).toBeVisible();
  // The one-row phone header folds the account entry into the Board burger
  // menu; the burger trigger is the header control that keeps its slot.
  await expect(page.getByTestId("board-menu-trigger")).toBeVisible();
  await expect(page.getByTestId("filter-bar")).toBeVisible();

  // JC-130: below 480 px the switcher collapses into one dropdown trigger
  // naming the current view; the four projections keep their accessible
  // names inside its menu.
  const views = page.getByRole("group", { name: "View", exact: true });
  await expect(views).toBeVisible();
  await views.getByRole("button").first().tap();
  for (const name of ["Board", "Calendar", "Table", "Watch"]) {
    await expect(
      page.getByRole("menuitem", { name, exact: true }),
    ).toBeVisible();
  }
  await page.keyboard.press("Escape");

  const filters = page.getByRole("button", { name: /^Filters(?: \d+)?$/ });
  await filters.tap();
  const popover = page.getByTestId("filters-popover");
  await expectDialogFits(page, popover, "filters popover");
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();

  // Inline board-title editing replaces the truncated heading with a field
  // that must also fit the first header row.
  await page.locator("header h1").first().tap();
  const titleInput = page.locator('[name="board-title-edit"]');
  await expect(titleInput).toBeVisible();
  await expectNoPageOverflow(page, "board title editor");
  await expectInsideViewport(titleInput, "board title editor");
  await titleInput.press("Escape");
});

test("undo and the data menu are touch-reachable on the phone", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Delete from phone");
  await board.open(page);

  // The delete confirmation promises undo; the control must be there for a
  // touch-only user with no Ctrl+Z (QA-01). Both the phone and the tablet get
  // the house 44 px target (QA-10 UX review). The one-row phone header folds
  // undo/redo into the Board burger menu; from `sm` up they stay header
  // buttons.
  for (const width of [390, 768]) {
    await page.setViewportSize({
      width,
      height: width === 390 ? 844 : 1024,
    });
    const boardBox = await page
      .getByRole("button", { name: "Board menu" })
      .boundingBox();
    expect(boardBox).not.toBeNull();
    expect(boardBox!.width).toBeGreaterThanOrEqual(44);
    expect(boardBox!.height).toBeGreaterThanOrEqual(44);
    if (width === 768) {
      for (const name of ["Undo", "Redo"]) {
        const box = await page.getByRole("button", { name }).boundingBox();
        expect(box).not.toBeNull();
        expect(box!.width).toBeGreaterThanOrEqual(44);
        expect(box!.height).toBeGreaterThanOrEqual(44);
      }
    } else {
      await openBoardMenu(page);
      for (const testId of ["board-menu-undo", "board-menu-redo"]) {
        const item = page.getByTestId(testId);
        await expect(item).toBeVisible();
        const box = await item.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.height).toBeGreaterThanOrEqual(44);
      }
      await page.keyboard.press("Escape");
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });

  await expect(page.getByRole("button", { name: "Board menu" })).toBeVisible();

  await page
    .getByTestId("card-title")
    .filter({ hasText: "Delete from phone" })
    .tap();
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await dialog.getByRole("button", { name: "Card actions" }).tap();
  await page.getByRole("menuitem", { name: "Delete card", exact: true }).tap();
  await page.getByRole("button", { name: "Delete", exact: true }).tap();
  await expect(
    page.getByTestId("card-title").filter({ hasText: "Delete from phone" }),
  ).toHaveCount(0);

  await undo(page);
  await expect(
    page.getByTestId("card-title").filter({ hasText: "Delete from phone" }),
  ).toBeVisible();
});

test("Board menu Data, Help and Archive stay inside the phone viewport", async ({
  page,
  board,
}) => {
  await page.route("**/api/v1/auth/config", (route) =>
    route.fulfill({ json: { docsBaseUrl: "https://example.org/help/" } }),
  );
  await board.open(page);
  await openBoardMenu(page);

  // Below `sm` these groups are inline because a nested 256 px submenu
  // cannot fit beside the root menu; every row must be fully on screen.
  await expect(page.getByTestId("board-menu-data")).toHaveCount(0);
  await expect(page.getByTestId("board-menu-help")).toHaveCount(0);
  for (const [testId, label] of [
    ["data-export-board", "Data export"],
    ["data-deleted", "Recently deleted"],
    ["data-workflow-rules", "Workflow rules"],
    ["board-menu-archive", "Card archive"],
    ["help-shortcuts", "Keyboard shortcuts"],
    ["help-docs", "Documentation"],
  ] as const) {
    const item = page.getByTestId(testId);
    await expect(item, label).toBeVisible();
    await expectInsideViewport(item, label);
    await expectTouchTarget(item);
  }

  await page.getByTestId("data-deleted").tap();
  const dialog = page.getByRole("dialog", { name: "Recently deleted" });
  await expect(dialog).toBeVisible();
  await expectInsideViewport(dialog, "recently deleted");
  await dialog.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(dialog).toBeHidden();
});

test("the card archive is reachable on the phone and restores a card", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const cardId = await board.card(todo, "Archived on phone");
  await board.command({ type: "ARCHIVE_CARD", cardId });
  await board.open(page);

  await openCardArchive(page);
  const archive = page.getByRole("dialog");
  await expect(archive.getByTestId("archive-list")).toContainText(
    "Archived on phone",
  );
  for (const target of [
    archive.getByTestId("archive-restore"),
    archive.getByTestId("archive-delete"),
    archive.getByRole("checkbox", { name: "Select Archived on phone" }),
  ]) {
    await expectTouchTarget(target);
  }
  await archive.getByTestId("archive-delete").tap();
  for (const target of [
    archive.getByRole("button", { name: "Yes, delete" }),
    archive.getByRole("button", { name: "Cancel", exact: true }),
  ]) {
    await expectTouchTarget(target);
  }
  await archive.getByRole("button", { name: "Cancel", exact: true }).tap();
  await archive.getByTestId("archive-restore").tap();
  await page.getByRole("menuitem", { name: "Todo", exact: true }).tap();
  await expect(
    archive.getByTestId("archive-row").filter({ hasText: "Archived on phone" }),
  ).toHaveCount(0);
  await archive.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(
    page.getByTestId("card-title").filter({ hasText: "Archived on phone" }),
  ).toBeVisible();
});

test("board dialogs fit the phone and close by touch", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const cardId = await board.card(
    todo,
    "A long card title that would otherwise push dialog controls out of a 390 px viewport",
  );
  await board.command({ type: "ARCHIVE_CARD", cardId });
  await board.card(todo, "Visible mobile card");
  await board.open(page);

  // Card details.
  await page
    .getByTestId("card-title")
    .filter({ hasText: "Visible mobile card" })
    .tap();
  const cardDialog = page.getByRole("dialog", { name: "Card details" });
  await expectDialogFits(page, cardDialog, "card details");
  await cardDialog
    .getByRole("button", { name: "Close", exact: true })
    .first()
    .tap();
  await expect(cardDialog).toBeHidden();

  // Members.
  const members = await openMembers(page);
  await expectDialogFits(page, members, "members");
  await expect(page.getByTestId("board-members-box")).toBeVisible();
  await members.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(members).toBeHidden();

  // Closing Members returns focus to People; its tooltip must not swallow
  // the very next tap on the Board menu.
  const boardMenu = page.getByTestId("board-menu-trigger");
  const boardMenuHit = await boardMenu.evaluate((trigger) => {
    const rect = trigger.getBoundingClientRect();
    const hit = document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    return hit !== null && trigger.contains(hit);
  });
  expect(boardMenuHit).toBe(true);
  await boardMenu.tap();
  await expect(page.getByRole("menu").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu").first()).toBeHidden();

  // Share link.
  const share = await openShare(page);
  await expectDialogFits(page, share, "share");
  await share.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(share).toBeHidden();

  // Data → archive of the long archived title.
  await openCardArchive(page);
  const archive = page.getByRole("dialog");
  await expectDialogFits(page, archive, "archive");
  await expect(archive.getByTestId("archive-list")).toBeVisible();
  await archive.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(archive).toBeHidden();

  // Server mode deliberately hides the local-only backup entries (TASK-166
  // D21): Janosik does not create server backups. The local-mode backup
  // dialogs are covered by the DataMenu unit tests instead.
  await openDataMenu(page);
  await expect(page.getByTestId("data-backups")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Board settings (workflow editor) — admin only, now via the Board menu.
  const settings = await openBoardSettings(page);
  await expectDialogFits(page, settings, "board settings");
  await settings.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(settings).toBeHidden();

  // Column menu → rename and WIP limit dialogs.
  const column = columnSection(page, "Todo");
  await column.getByRole("button", { name: "Column options" }).tap();
  await page.getByRole("menuitem", { name: "Rename", exact: true }).tap();
  const rename = page.getByRole("dialog");
  await expectDialogFits(page, rename, "rename column");
  await expect(rename.locator('[name="column-rename"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(rename).toBeHidden();

  await column.getByRole("button", { name: "Column options" }).tap();
  await page.getByRole("menuitem", { name: "WIP limit" }).tap();
  const wip = page.getByRole("dialog");
  await expectDialogFits(page, wip, "wip limit");
  await expect(wip.locator('[name="wip-limit"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(wip).toBeHidden();
});

test("keeps double-tap rename, touch card creation and column scrolling", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  for (let index = 1; index <= 12; index += 1) {
    await board.card(todo, `Card ${index}`);
  }
  await board.open(page);
  const column = columnSection(page, "Todo");

  // Double-tap the header (pointer stream, not the synthetic dblclick).
  const heading = column.getByRole("heading", { name: "Todo" });
  await touchDoubleTap(page, heading);
  const rename = page.getByRole("dialog");
  await expect(rename).toBeVisible();
  const input = rename.locator('[name="column-rename"]');
  await input.fill("Renamed");
  await rename.getByRole("button", { name: "Save", exact: true }).tap();
  await expect(rename).toBeHidden();
  await expect(
    columnSection(page, "Renamed").getByRole("heading", { name: "Renamed" }),
  ).toBeVisible();

  // The touch-visible end zone opens the inline composer.
  const renamed = columnSection(page, "Renamed");
  await renamed.getByTestId("card-insert-12").tap();
  const composer = renamed.locator('[name="card-composer"]');
  await expect(composer).toBeVisible();
  await composer.fill("Touch created");
  await composer.press("Enter");
  await expect(
    renamed.getByTestId("card-title").filter({ hasText: "Touch created" }),
  ).toBeVisible();

  // A swipe over the card list still scrolls it (the long-press did not
  // steal the gesture before its activation delay).
  const scroller = renamed.getByTestId("column-card-scroll");
  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
  const before = await scroller.evaluate((element) => element.scrollTop);
  await touchSwipe(page, scroller, -220);
  await expect
    .poll(async () => scroller.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(before);
});

test.describe("390 mouse pointer", () => {
  test.use({
    hasTouch: false,
    isMobile: false,
    viewport: { width: 390, height: 844 },
  });

  test("a focus-return tooltip does not block the Board menu", async ({
    page,
    board,
  }) => {
    await board.open(page);
    const members = await openMembers(page);
    await members.getByRole("button", { name: "Close", exact: true }).click();
    await expect(members).toBeHidden();

    // The one-row phone header folds the People doorway into the Board
    // burger menu, so closing Members no longer leaves a People tooltip
    // hovering over the header. Whatever focus the dialog hands back, the
    // popper it opens must not swallow the very next click on the Board
    // menu — the click below fails if it does.
    const boardMenu = page.getByTestId("board-menu-trigger");
    await boardMenu.click({ timeout: 5_000 });
    await expect(page.getByRole("menu").first()).toBeVisible();
  });
});

test("calendar and table keep their content on screen at 390 px", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  for (let index = 1; index <= 30; index += 1) {
    await board.card(todo, `Responsive row ${index}`);
  }
  await board.open(page);

  await openView(page, "Calendar");
  await expect(page.getByTestId("calendar-day").first()).toBeVisible();
  await expectNoPageOverflow(page, "calendar");
  const grid = page.getByTestId("calendar-grid");
  await expect(grid).toBeVisible();
  const gridBox = await grid.boundingBox();
  expect(gridBox?.height ?? 0).toBeGreaterThan(200);
  // The month grid itself is the scroller on a short phone screen.
  await grid.evaluate((element) => {
    element.scrollTop = 0;
  });
  await touchSwipe(page, grid, -200);
  await expect
    .poll(async () => grid.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await page.keyboard.press("Escape");

  await openView(page, "Table");
  await expect(page.getByTestId("table-row").first()).toBeVisible();
  await expectNoPageOverflow(page, "table");
  const tableScroll = page.getByTestId("table-scroll");
  await expectNoOwnOverflow(tableScroll, "table scroller");
  await tableScroll.evaluate((element) => {
    element.scrollTop = 0;
  });
  await touchSwipe(page, tableScroll, -200);
  await expect
    .poll(async () => tableScroll.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  // The phone table keeps the working columns; secondary ones stay hidden
  // instead of forcing a horizontal scrollbar.
  await expect(
    page.getByRole("columnheader", { name: "Title", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("columnheader", { name: "Labels", exact: true }),
  ).toBeHidden();
});

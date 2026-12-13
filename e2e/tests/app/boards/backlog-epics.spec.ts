import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Locator, Page, TestInfo } from "@playwright/test";

import { test, expect, type BoardFixture } from "@/fixtures/board.js";
import { openBoardAppearance } from "@/helpers/header.js";
import { columnSection, undoButton } from "@/helpers/history.js";
import { appUrl } from "@/helpers/urls.js";

const axeSource = readFileSync(
  createRequire(import.meta.url).resolve("axe-core"),
  "utf8",
);
const visualDir = process.env.E2E_EPIC_VISUAL_DIR;
const labelName = "Release readiness";

function epic(
  title: string,
  position: number,
  fields?: { ownerId: string; dueDate: number },
) {
  return {
    id: randomUUID(),
    title,
    color: "rose",
    status: "active",
    position,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...fields,
  };
}

async function seedEpics(board: BoardFixture) {
  const profile = await board.api.patch("/api/v1/users/me", {
    data: { displayName: "Anna Kowalska" },
  });
  expect(profile.ok()).toBe(true);
  await board.command({ type: "RENAME_BOARD", title: "Release backlog" });
  const backlog = await board.column("Backlog");
  const doing = await board.column("Doing");
  const done = await board.column("Done");
  const label = await board.label(labelName, "blue");
  const active = epic("Checkout reliability and payment retries", 0, {
    ownerId: board.userId,
    dueDate: Date.UTC(2026, 11, 12, 12),
  });
  const completed = epic("Tax settings", 1);
  await board.command({ type: "ADD_EPIC", epic: active });
  await board.command({ type: "ADD_EPIC", epic: completed });
  const add = async (columnId: string, title: string, epicId?: string) => {
    const newCardId = randomUUID();
    await board.command({
      type: "ADD_CARD",
      columnId,
      title,
      newCardId,
      epicId,
      labelIds: epicId === active.id ? [label] : [],
    });
    return newCardId;
  };
  await add(backlog, "Retry declined payments", active.id);
  await add(backlog, "Add a checkout timeout", active.id);
  await add(doing, "Refresh retry metrics", active.id);
  await add(done, "Document retry policy", active.id);
  await add(backlog, "Update tax help text", completed.id);
  await board.command({
    type: "SET_EPIC_STATUS",
    epicId: completed.id,
    status: "completed",
  });
  await add(backlog, "Review confirmation copy");
  const incoming = await add(doing, "Indicate pending payments");
  return { active, completed, backlog, incoming };
}

function tile(page: Page, id: string) {
  return page.locator(`[data-epic-id="${id}"]`);
}

function disclosure(epicTile: Locator) {
  return epicTile.getByRole("button", { name: /^(Expand|Collapse) / });
}

function card(page: Page, title: string) {
  return page.locator("article[data-card-href]").filter({
    has: page
      .getByTestId("card-title")
      .and(page.getByText(title, { exact: true })),
  });
}

async function axeBoard(page: Page) {
  await page.evaluate(axeSource as unknown as () => void);
  const violations = await page.evaluate(async () => {
    const { axe } = window as unknown as { axe: typeof import("axe-core") };
    const { violations } = await axe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
      },
    });
    return violations.map(({ id, nodes }) => ({
      id,
      targets: nodes.map(({ target }) => target),
    }));
  });
  expect(violations).toEqual([]);
}

async function capture(page: Page, testInfo: TestInfo, filename: string) {
  if (!visualDir) return;
  mkdirSync(visualDir, { recursive: true });
  const path = join(visualDir, filename);
  await page.screenshot({ path, animations: "disabled" });
  await testInfo.attach(filename, { path, contentType: "image/png" });
}

for (const width of [390, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${width}px ${theme}: epic layout, persistence and axe`, async ({
      page,
      board,
    }, testInfo) => {
      const { active, completed } = await seedEpics(board);
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await board.open(page);
      const activeTile = tile(page, active.id);
      const toggle = disclosure(activeTile);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(activeTile).toContainText("1 of 4 done");
      await expect(
        activeTile.getByText(labelName, { exact: true }),
      ).toBeVisible();
      await expect(activeTile).toHaveCSS("height", "132px");
      expect(
        (
          await activeTile
            .getByRole("button", { name: /Epic menu/ })
            .boundingBox()
        )?.width,
      ).toBeGreaterThanOrEqual(44);
      await expect(page.getByText("Retry declined payments")).toHaveCount(0);
      await expect(page.getByText("Update tax help text")).toBeVisible();
      await expect(page.getByTestId("column-wip").first()).toHaveText("4");
      await expect(page.locator("html")).toHaveClass(
        new RegExp(`\\b${theme}\\b`),
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);

      await capture(page, testInfo, `backlog-${width}-${theme}-collapsed.png`);
      await axeBoard(page);
      await toggle.focus();
      await page.keyboard.press("Space");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      const children = page.getByRole("group", {
        name: `Subtasks of ${active.title}`,
      });
      await expect(toggle).toHaveAttribute(
        "aria-controls",
        (await children.getAttribute("id"))!,
      );
      await expect(page.getByText("Retry declined payments")).toBeVisible();
      await expect(page.getByText("Doing 1 · Done 1")).toBeVisible();
      const menu = activeTile.getByRole("button", { name: /Epic menu/ });
      await menu.click();
      const epicMenu = page.getByRole("dialog", { name: /Cards in Checkout/ });
      await expect(
        epicMenu.getByRole("link", { name: /Document retry policy$/ }),
      ).toBeVisible();
      await capture(page, testInfo, `backlog-${width}-${theme}-menu.png`);
      await page.keyboard.press("Escape");
      await expect(menu).toBeFocused();
      if (width === 1440) {
        const position = { x: 72, y: 24 };
        const tileBox = (await activeTile.boundingBox())!;
        await activeTile.click({ button: "right", position });
        await expect(epicMenu.getByTestId("epic-menu-open")).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        const menuBox = (await epicMenu.boundingBox())!;
        expect(menuBox.x).toBeCloseTo(tileBox.x + position.x, -1);
        expect(menuBox.y).toBeGreaterThan(tileBox.y + position.y);
        await page.keyboard.press("Escape");
        await expect(epicMenu).toBeHidden();
      }
      const add = page.getByRole("button", { name: "Add subtask" });
      const addCard = page.locator("footer [data-composer-trigger]").first();
      const newEpic = page.getByTestId("epic-new-trigger");
      for (const action of [add, addCard, newEpic]) {
        await expect(action).toHaveCSS(
          "height",
          width === 390 ? "44px" : "36px",
        );
        await expect(action).toHaveCSS("font-size", "14px");
        await expect(action).toHaveCSS("font-weight", "500");
        await expect(action).toHaveCSS("padding-inline-start", "8px");
      }
      const scroller = page.getByTestId("column-card-scroll").first();
      expect(await scroller.evaluate((el) => el.scrollWidth)).toBe(
        await scroller.evaluate((el) => el.clientWidth),
      );
      await capture(page, testInfo, `backlog-${width}-${theme}-expanded.png`);
      await axeBoard(page);
      await page.reload();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByText("Retry declined payments")).toBeVisible();
      await activeTile.getByText("1 of 4 done").click();
      await page.reload();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      const fold = page.getByRole("button", { name: "Completed epics (1)" });
      await fold.click();
      const completedTile = tile(page, completed.id);
      await expect(completedTile).toContainText("1 open");
      await expect(page.getByText("Update tax help text")).toBeVisible();
      if (width === 1440) {
        await completedTile.click({ button: "right" });
        await expect(page.getByTestId("epic-menu-reopen")).toBeVisible();
      }
    });
  }
}

async function hoverDrag(
  page: Page,
  source: Locator,
  target: Locator,
  targetHeightFraction = 0.5,
) {
  await target.scrollIntoViewIfNeeded();
  await source.hover({ position: { x: 32, y: 18 } });
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(from.x + 32, from.y + 26);
  await page.mouse.move(
    to.x + to.width / 2,
    to.y + to.height * targetHeightFraction,
    { steps: 16 },
  );
}

async function dragTo(
  page: Page,
  source: Locator,
  target: Locator,
  targetHeightFraction = 0.5,
) {
  await hoverDrag(page, source, target, targetHeightFraction);
  await page.mouse.up();
}

function nextCommand(page: Page, type: string) {
  return page.waitForResponse((response) => {
    const request = response.request();
    return (
      request.method() === "POST" &&
      response.url().endsWith("/commands") &&
      request.postDataJSON()?.action?.type === type
    );
  });
}

function watchCommands(page: Page) {
  const actions: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/commands")) {
      actions.push(request.postDataJSON()?.action);
    }
  });
  return actions;
}

test("drop on a tile, sort among siblings, drag out, and add a subtask in single commands", async ({
  page,
  board,
}) => {
  const { active, backlog, incoming } = await seedEpics(board);
  await page.setViewportSize({ width: 1440, height: 900 });
  await board.open(page);
  const activeTile = tile(page, active.id);

  const intoEpic = nextCommand(page, "MOVE_CARD");
  await dragTo(page, card(page, "Indicate pending payments"), activeTile);
  const moved = await intoEpic;
  expect(moved.ok()).toBe(true);
  expect(moved.request().postDataJSON().action).toMatchObject({
    cardId: incoming,
    toColumnId: backlog,
    epicId: active.id,
  });
  await expect(card(page, "Indicate pending payments")).toHaveCount(0);
  await disclosure(activeTile).click();
  const incomingCard = card(page, "Indicate pending payments");
  const rail = page.locator(`[data-epic-child="${active.id}"]`);
  await expect(rail).toHaveCount(3);

  const sort = nextCommand(page, "MOVE_CARD");
  await dragTo(page, incomingCard, card(page, "Retry declined payments"));
  const reordered = await sort;
  expect(reordered.ok()).toBe(true);
  expect(reordered.request().postDataJSON().action).not.toHaveProperty(
    "epicId",
  );
  await expect(rail.first()).toContainText("Indicate pending payments");

  const outOfEpic = nextCommand(page, "MOVE_CARD");
  await dragTo(page, incomingCard, page.getByTestId("backlog-other"));
  const detached = await outOfEpic;
  expect(detached.ok()).toBe(true);
  expect(detached.request().postDataJSON().action).toMatchObject({
    cardId: incoming,
    toColumnId: backlog,
    epicId: null,
  });
  await expect(rail).toHaveCount(2);
  await expect(incomingCard).toBeVisible();

  const reattach = nextCommand(page, "MOVE_CARD");
  await undoButton(page).click();
  const undone = await reattach;
  expect(undone.ok()).toBe(true);
  expect(undone.request().postDataJSON().action).toMatchObject({
    cardId: incoming,
    epicId: active.id,
  });
  await expect(rail.first()).toContainText("Indicate pending payments");
  await page.reload();
  await expect(rail).toHaveCount(3);
  await expect(rail.first()).toContainText("Indicate pending payments");

  await page.getByRole("button", { name: "Add subtask" }).click();
  const editor = page.getByRole("textbox", {
    name: /New subtask for Checkout/,
  });
  await editor.fill("Write a retry migration");
  const add = nextCommand(page, "ADD_CARD");
  await editor.press("Enter");
  const created = await add;
  expect(created.ok()).toBe(true);
  expect(created.request().postDataJSON().action).toMatchObject({
    title: "Write a retry migration",
    columnId: backlog,
    epicId: active.id,
  });
  await page.keyboard.press("Escape");
  await expect(rail).toHaveCount(4);
});

test("drop from another column into an expanded epic and back to ungrouped Backlog", async ({
  page,
  board,
}) => {
  const { active, backlog } = await seedEpics(board);
  const aborted = await board.column("Aborted");
  const title = "Retry a cancelled rollout";
  const incoming = await board.card(aborted, title);
  const secondTitle = "Check the rollback path";
  const secondCard = await board.card(aborted, secondTitle);
  await page.setViewportSize({ width: 1440, height: 1024 });
  await board.open(page);
  await disclosure(tile(page, active.id)).click();

  const intoEpic = nextCommand(page, "MOVE_CARD");
  await dragTo(page, card(page, title), card(page, "Retry declined payments"));
  const moved = await intoEpic;
  expect(moved.ok()).toBe(true);
  expect(moved.request().postDataJSON().action).toMatchObject({
    cardId: incoming,
    fromColumnId: aborted,
    toColumnId: backlog,
    epicId: active.id,
  });
  const children = page.locator(`[data-epic-child="${active.id}"]`);
  await expect(children.filter({ hasText: title })).toBeVisible();

  const intoFooter = nextCommand(page, "MOVE_CARD");
  await dragTo(
    page,
    card(page, secondTitle),
    page.getByRole("button", { name: "Add subtask" }),
  );
  const footerDrop = await intoFooter;
  expect(footerDrop.ok()).toBe(true);
  expect(footerDrop.request().postDataJSON().action).toMatchObject({
    cardId: secondCard,
    toColumnId: backlog,
    epicId: active.id,
  });
  await expect(children.filter({ hasText: secondTitle })).toBeVisible();

  const toBacklog = nextCommand(page, "MOVE_CARD");
  await dragTo(
    page,
    card(page, title),
    columnSection(page, "Backlog").getByTestId("column-card-scroll"),
    0.95,
  );
  const detached = await toBacklog;
  expect(detached.ok()).toBe(true);
  expect(detached.request().postDataJSON().action).toMatchObject({
    cardId: incoming,
    toColumnId: backlog,
    epicId: null,
  });

  await page.reload();
  await expect(children.filter({ hasText: title })).toHaveCount(0);
  await expect(card(page, title)).toBeVisible();
  await expect(children.filter({ hasText: secondTitle })).toBeVisible();
});

for (const sourceColumn of ["Backlog", "Doing"]) {
  test(`hovering an expanded epic from ${sourceColumn} keeps its rows in place until drop`, async ({
    page,
    board,
  }) => {
    const { active } = await seedEpics(board);
    const title =
      sourceColumn === "Backlog"
        ? "Review confirmation copy"
        : "Indicate pending payments";
    await page.setViewportSize({ width: 1440, height: 1024 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await board.open(page);
    await disclosure(tile(page, active.id)).click();
    const children = page.locator(`[data-epic-child="${active.id}"]`);
    const firstChild = card(page, "Retry declined payments");
    const secondChild = card(page, "Add a checkout timeout");
    const source = columnSection(page, sourceColumn)
      .locator("article")
      .filter({
        has: page.getByText(title, { exact: true }),
      });
    const positions = () =>
      Promise.all(
        [firstChild, secondChild, page.getByTestId("backlog-other")].map(
          async (row) => (await row.boundingBox())?.y,
        ),
      );

    const before = await positions();
    await hoverDrag(page, source, firstChild);
    try {
      await expect(page.getByTestId("card-drag-overlay")).toBeVisible();
      await expect(source).toHaveCount(1);
      await expect.poll(positions).toEqual(before);
    } finally {
      await page.mouse.up();
    }
    await expect(children.filter({ hasText: title })).toBeVisible();
  });
}

test("keyboard drag sorts epic siblings", async ({ page, board }) => {
  const { active } = await seedEpics(board);
  await board.open(page);
  await disclosure(tile(page, active.id)).click();
  const siblings = page.locator(`[data-epic-child="${active.id}"]`);
  const overlay = page.getByTestId("card-drag-overlay");
  // dnd-kit commits the keyboard move to its collision state a frame or two
  // after the visual preview settles; a drop pressed inside that window reads
  // `over` as the dragged card's own slot and the server receives a no-op
  // MOVE_CARD (fromIndex === toIndex). The payload is the only trustworthy
  // signal, so verify it and retry the whole lift/move/drop while it no-ops.
  for (let attempt = 0; attempt < 3; attempt++) {
    const source = siblings
      .first()
      .getByRole("group", { name: "Retry declined payments" });
    await source.focus();
    await page.keyboard.press("Space");
    await expect(overlay).toBeVisible();
    const firstTop = (await siblings.first().boundingBox())!.y;
    await page.keyboard.press("ArrowDown");
    // Wait until the sortable preview has committed the keyboard move: the
    // drop key reads the last rendered `over`, so ending too early would send
    // a move to the card's current slot.
    await expect
      .poll(async () => (await siblings.first().boundingBox())?.y)
      .toBeLessThan(firstTop - 20);
    const move = nextCommand(page, "MOVE_CARD");
    await page.keyboard.press("Space");
    const result = await move;
    expect(result.ok()).toBe(true);
    const action = result.request().postDataJSON().action as {
      fromIndex: number;
      toIndex: number;
    };
    expect(action).not.toHaveProperty("epicId");
    if (action.fromIndex !== action.toIndex) break;
    // No-op drop: the collision state had not caught up. Release the drag and
    // retry the sequence from a clean slate.
    await expect(overlay).toHaveCount(0);
  }
  await expect(siblings.first()).toContainText("Add a checkout timeout");
  await expect(siblings.last()).toContainText("Retry declined payments");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("an epic tile respects the Backlog WIP limit", async ({ page, board }) => {
  const { active, backlog } = await seedEpics(board);
  await board.command({
    type: "SET_COLUMN_WIP_LIMIT",
    columnId: backlog,
    wipLimit: 4,
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await board.open(page);
  const commands = watchCommands(page);
  await dragTo(
    page,
    card(page, "Indicate pending payments"),
    tile(page, active.id),
  );
  await expect(
    page.getByRole("status").filter({
      hasText: /“Backlog” is at its WIP limit \(4\)/,
    }),
  ).toBeVisible();
  await expect(
    columnSection(page, "Doing").getByText("Indicate pending payments", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(tile(page, active.id)).toContainText("1 of 4 done");
  expect(commands).toEqual([]);
});

for (const width of [390, 1440]) {
  test(`${width}px compact epic geometry`, async ({
    page,
    board,
  }, testInfo) => {
    const { active, completed } = await seedEpics(board);
    await page.setViewportSize({ width, height: 844 });
    await board.open(page);
    await openBoardAppearance(page);
    await page.getByTestId("density-toggle").click();
    await expect(page.locator("html")).toHaveAttribute(
      "data-density",
      "compact",
    );
    await page.keyboard.press("Escape");

    const activeTile = tile(page, active.id);
    await disclosure(activeTile).click();
    await page.getByRole("button", { name: "Completed epics (1)" }).click();
    await expect(activeTile.locator("..")).toHaveCSS("height", "64px");
    await expect(
      page.locator(`[data-epic-child="${active.id}"]`).first(),
    ).toHaveCSS("height", "72px");
    await expect(
      page.getByRole("button", { name: "Add subtask" }).locator(".."),
    ).toHaveCSS("height", "56px");
    await expect(tile(page, completed.id).locator("..")).toHaveCSS(
      "height",
      "56px",
    );

    const title = (await activeTile
      .getByText(active.title, { exact: true })
      .boundingBox())!;
    const progress = (await activeTile
      .getByText("1 of 4 done", { exact: true })
      .boundingBox())!;
    const bounds = (await activeTile.boundingBox())!;
    expect(title.height).toBeLessThanOrEqual(24);
    expect(title.y + title.height).toBeLessThanOrEqual(progress.y);
    expect(progress.y + progress.height).toBeLessThan(bounds.y + bounds.height);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await capture(page, testInfo, `backlog-${width}-compact.png`);
  });
}

test("a zero-result filter shows the normal empty state in Backlog", async ({
  page,
  board,
}) => {
  await seedEpics(board);
  await board.open(page);
  await page
    .getByTestId("filter-search-input")
    .fill("No epic or card has this title");
  const backlog = columnSection(page, "Backlog");
  await expect(backlog.getByText("No cards match the filter")).toBeVisible();
  await expect(backlog.getByTestId("column-wip")).toHaveText("0");
  await expect(backlog.getByTestId("backlog-epic")).toHaveCount(0);
  await expect(backlog.getByTestId("backlog-other")).toHaveCount(0);
  await expect(
    backlog.getByRole("button", { name: /add a card/i }),
  ).toHaveCount(0);
});

test("Backlog composers retain focus through rapid entry and keep drafts across scrolling", async ({
  page,
  board,
}) => {
  const { active, backlog } = await seedEpics(board);
  for (let index = 1; index <= 40; index++) {
    await board.card(backlog, `Filler card ${index}`);
  }
  await board.open(page);
  const backlogColumn = columnSection(page, "Backlog");
  const scroller = backlogColumn.getByTestId("column-card-scroll");
  const addCard = backlogColumn.locator("[data-composer-trigger]");
  const newEpic = backlogColumn.getByTestId("epic-new-trigger");
  await expect(addCard).toBeInViewport({ ratio: 1 });
  await expect(newEpic).toBeInViewport({ ratio: 1 });
  const addCardPosition = (await addCard.boundingBox())!;
  const newEpicPosition = (await newEpic.boundingBox())!;
  expect(addCardPosition.x).toBeLessThan(newEpicPosition.x);
  expect(addCardPosition.y).toBe(newEpicPosition.y);

  await disclosure(tile(page, active.id)).click();
  const addSubtask = page.getByRole("button", { name: "Add subtask" });
  await addSubtask.click();
  const subtask = page.getByRole("textbox", {
    name: /New subtask for Checkout/,
  });
  for (let index = 1; index <= 6; index++) {
    const title = `Rapid subtask ${index}`;
    await subtask.fill(title);
    const add = nextCommand(page, "ADD_CARD");
    await subtask.press("Enter");
    const result = await add;
    expect(result.ok()).toBe(true);
    expect(result.request().postDataJSON().action).toMatchObject({
      title,
      epicId: active.id,
    });
    await expect(subtask).toBeFocused();
    await expect(subtask).toHaveValue("");
  }
  await subtask.fill("Keep the subtask draft");
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(
    scroller.getByText("Filler card 40", { exact: true }),
  ).toBeInViewport();
  expect(await addCard.boundingBox()).toEqual(addCardPosition);
  expect(await newEpic.boundingBox()).toEqual(newEpicPosition);
  await expect(subtask).toHaveValue("Keep the subtask draft");
  await expect(subtask).toBeFocused();
  const subtaskAdd = nextCommand(page, "ADD_CARD");
  await subtask.press("Enter");
  expect((await subtaskAdd).ok()).toBe(true);
  await expect(subtask).toBeFocused();
  await expect(addSubtask).toBeInViewport();
  await subtask.press("Escape");
  await expect(subtask).toHaveCount(0);
  await expect(addSubtask).toBeFocused();
  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
  await disclosure(tile(page, active.id)).click();

  const gap = scroller.getByTestId("card-insert-zone-2");
  await gap.hover();
  await gap.getByRole("button", { name: /add a card/i }).click();
  const inline = page
    .getByRole("dialog", { name: "Add a card" })
    .locator("textarea");
  await inline.fill("Keep the inline draft");
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(
    scroller.getByText("Filler card 40", { exact: true }),
  ).toBeInViewport();
  await expect(gap).toHaveCount(1);
  await expect(inline).toHaveValue("Keep the inline draft");
  await expect(inline).toBeFocused();
  const inlineAdd = nextCommand(page, "ADD_CARD");
  await inline.press("Enter");
  const result = await inlineAdd;
  expect(result.ok()).toBe(true);
  expect(result.request().postDataJSON().action).toMatchObject({
    title: "Keep the inline draft",
    atIndex: 2,
  });
  await expect(inline).toBeFocused();
  await expect(card(page, "Update tax help text")).toBeInViewport();
  await inline.press("Escape");
  await expect(inline).toHaveCount(0);
  const created = scroller.getByText("Keep the inline draft", { exact: true });
  await created.scrollIntoViewIfNeeded();
  await expect(created).toBeInViewport();
});

test("Backlog gap ghost pushes the next card instead of covering it", async ({
  page,
  board,
}) => {
  const { backlog } = await seedEpics(board);
  await board.card(backlog, "Gap neighbour one");
  await board.card(backlog, "Gap neighbour two");
  await board.open(page);
  const scroller = columnSection(page, "Backlog").getByTestId(
    "column-card-scroll",
  );
  const target = scroller.getByText("Gap neighbour one", { exact: true });
  await target.scrollIntoViewIfNeeded();
  const cardLi = target.locator("xpath=ancestor::li[1]");
  const zone = cardLi.locator("xpath=preceding-sibling::li[1]");
  await expect(zone).toHaveAttribute("data-testid", /^card-insert-zone-/);
  const before = (await cardLi.boundingBox())!;
  await zone.hover();
  const ghost = zone.getByRole("button", { name: /add a card/i });
  await expect(ghost).toBeVisible();
  await expect(zone).toHaveCSS("height", "32px");
  const after = (await cardLi.boundingBox())!;
  const ghostBox = (await ghost.boundingBox())!;
  // The expanded gap pushes the card down; the ghost ends at its top edge
  // instead of covering the issue key and title.
  expect(after.y).toBeGreaterThan(before.y);
  expect(ghostBox.y + ghostBox.height).toBeLessThanOrEqual(after.y + 0.5);
});

test.describe("390px touch", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("long-press drag attaches, detaches and auto-scrolls", async ({
    page,
    board,
  }) => {
    const { active, backlog } = await seedEpics(board);
    for (let index = 1; index <= 24; index++) {
      await board.card(backlog, `Touch filler ${index}`);
    }
    await board.open(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    const source = card(page, "Review confirmation copy");
    const activeTile = tile(page, active.id);
    const scroller = columnSection(page, "Backlog").getByTestId(
      "column-card-scroll",
    );
    const overlay = page.getByTestId("card-drag-overlay");
    const commands = watchCommands(page);
    const session = await page.context().newCDPSession(page);

    async function lift() {
      const { x, y } = (await source.boundingBox())!;
      const start = { x: x + 32, y: y + 18 };
      await session.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [start],
      });
      await expect(overlay).toBeVisible();
      return start;
    }

    async function move(
      from: { x: number; y: number },
      to: { x: number; y: number },
    ) {
      for (let step = 1; step <= 8; step++) {
        await session.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            {
              x: from.x + ((to.x - from.x) * step) / 8,
              y: from.y + ((to.y - from.y) * step) / 8,
            },
          ],
        });
      }
    }

    async function drop(target: Locator) {
      // Backlog rows re-render while their counts settle; scrollIntoViewIfNeeded
      // waits for the row to stop moving and can hang until the whole test
      // times out. Scroll imperatively instead — it does not wait for
      // stability — and re-resolve the node when a re-render detaches it
      // mid-call.
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await card(page, "Review confirmation copy").evaluate((el) =>
            el.scrollIntoView({ block: "nearest" }),
          );
          break;
        } catch {
          // Node detached mid-render — retry with a fresh locator.
        }
      }
      const { x, y, width, height } = (await target.boundingBox())!;
      const start = await lift();
      await move(start, { x: x + width / 2, y: y + height / 2 });
      await expect(overlay).toBeVisible();
      const command = nextCommand(page, "MOVE_CARD");
      await session.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      const result = await command;
      expect(result.ok()).toBe(true);
      await expect(overlay).toHaveCount(0);
      return result.request().postDataJSON().action;
    }

    // Check cancelled gestures while the source is near the top. Dropping
    // onto Other cards can move it to the end of the virtualized list.
    await scroller.evaluate((element) => {
      element.scrollTop = 72;
    });
    await source.scrollIntoViewIfNeeded();
    const before = await scroller.evaluate((element) => element.scrollTop);
    const start = await lift();
    const scrollBox = (await scroller.boundingBox())!;
    await move(start, {
      x: scrollBox.x + scrollBox.width / 2,
      y: scrollBox.y + scrollBox.height - 16,
    });
    await expect(overlay).toBeVisible();
    await expect
      .poll(() => scroller.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(before + 100);
    await session.send("Input.dispatchTouchEvent", {
      type: "touchCancel",
      touchPoints: [],
    });
    await expect(overlay).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("menu")).toHaveCount(0);
    expect(commands).toEqual([]);
    await scroller.evaluate((element) => {
      element.scrollTop = 0;
    });
    await source.scrollIntoViewIfNeeded();
    await lift();
    const menu = page.getByTestId("card-context-menu");
    // Keep the finger down past Base UI's 500 ms context-menu delay.
    await page.evaluate(
      () => new Promise((resolve) => setTimeout(resolve, 600)),
    );
    await expect(overlay).toBeVisible();
    await expect(menu).toHaveCount(0);
    await session.send("Input.dispatchTouchEvent", {
      type: "touchCancel",
      touchPoints: [],
    });
    await expect(overlay).toHaveCount(0);
    await source.getByTestId("board-card-actions").tap();
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await source.tap();
    const dialog = page.getByRole("dialog", { name: "Card details" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    const attached = await drop(activeTile);
    expect(attached).toMatchObject({ toColumnId: backlog, epicId: active.id });
    await expect(activeTile).toContainText("1 of 5 done");
    await expect(source).toHaveCount(0);
    await disclosure(activeTile).tap();
    await expect(
      source.locator("xpath=ancestor::li[@data-epic-child]"),
    ).toHaveCount(1);

    const detached = await drop(page.getByTestId("backlog-other"));
    expect(detached).toMatchObject({
      cardId: attached.cardId,
      toColumnId: backlog,
      epicId: null,
    });
    await scroller.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(activeTile).toContainText("1 of 4 done");
    await expect(
      source.locator("xpath=ancestor::li[@data-epic-child]"),
    ).toHaveCount(0);
    await disclosure(activeTile).tap();
    expect(commands).toEqual([attached, detached]);
    expect(errors).toEqual([]);
  });
});

test("1,000 cards and 100 epics keep both ends reachable through the mixed window", async ({
  page,
  board,
}) => {
  const epics = Array.from({ length: 100 }, (_, index) =>
    epic(`Scale epic ${index + 1}`, index),
  );
  const cards = Array.from({ length: 1_000 }, (_, index) => ({
    id: randomUUID(),
    title: `Scale card ${index + 1}`,
    labelIds: [],
    ...(index < 400 ? { epicId: epics[0].id } : {}),
    createdAt: 1,
    updatedAt: 1,
  }));
  const snapshot = {
    id: randomUUID(),
    title: "Epic window scale",
    columns: [
      {
        id: randomUUID(),
        title: "Backlog",
        cardIds: cards.map(({ id }) => id),
        createdAt: 1,
      },
    ],
    cards: Object.fromEntries(cards.map((item) => [item.id, item])),
    epics,
    labels: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const response = await board.api.post("/api/v1/boards/import", {
    data: {
      app: "janosik",
      schemaVersion: 4,
      exportedAt: Date.now(),
      boards: [snapshot],
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  const [{ id }] = (await response.json()) as Array<{ id: string }>;
  await board.open(page);
  await page.goto(new URL(`board/${id}`, appUrl).href);

  const scroller = page.getByTestId("column-card-scroll");
  const first = page.getByRole("button", { name: /^Expand.*Scale epic 1\b/ });
  await expect(first).toBeVisible();
  await first.click();
  await expect(page.getByText("Scale card 1", { exact: true })).toBeVisible();
  const firstChild = card(page, "Scale card 1");
  await firstChild.hover({ position: { x: 32, y: 18 } });
  const childBox = (await firstChild.boundingBox())!;
  const scrollBox = (await scroller.boundingBox())!;
  const commands = watchCommands(page);
  await page.mouse.down();
  await page.mouse.move(childBox.x + 32, childBox.y + 26);
  await expect(page.getByTestId("card-drag-overlay")).toBeVisible();
  await page.mouse.move(
    scrollBox.x + 120,
    scrollBox.y + scrollBox.height - 15,
    { steps: 12 },
  );
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(100);
  await page.keyboard.press("Escape");
  // Release only after cancellation has unmounted the drag overlay.
  await expect(page.getByTestId("card-drag-overlay")).toHaveCount(0);
  await page.mouse.up();
  await expect(page.getByTestId("card-drag-overlay")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  for (const fraction of [0.2, 0.45, 0.8, 1]) {
    await scroller.evaluate((el, percent) => {
      el.scrollTop = (el.scrollHeight - el.clientHeight) * percent;
    }, fraction);
    await expect
      .poll(() =>
        scroller.evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          return [...el.querySelectorAll("article,[data-epic-id]")].some(
            (row) => {
              const rect = row.getBoundingClientRect();
              return rect.top < bounds.bottom && rect.bottom > bounds.top;
            },
          );
        }),
      )
      .toBe(true);
    expect(
      await scroller.locator("article,[data-epic-id]").count(),
    ).toBeLessThan(30);
  }
  await expect(
    page.getByText("Scale card 1000", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("[data-composer-trigger]")).toBeVisible();
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(
    page.getByRole("button", { name: /^Collapse.*Scale epic 1\b/ }),
  ).toBeVisible();
  await expect(page.getByText("Scale card 1", { exact: true })).toBeVisible();
  expect(commands).toEqual([]);
  await firstChild.click();
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Scale card 1",
  );
});

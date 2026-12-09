import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Locator, Page, TestInfo } from "@playwright/test";

import { expect, test } from "@/fixtures/collaboration.js";
import { login } from "@/fixtures/auth.js";
import type { BoardFixture } from "@/fixtures/board.js";
import { undo } from "@/helpers/history.js";
import { expectAppShell } from "@/helpers/header.js";
import { appUrl } from "@/helpers/urls.js";

const axeSource = readFileSync(
  createRequire(import.meta.url).resolve("axe-core"),
  "utf8",
);
const visualDir = process.env.E2E_E4_VISUAL_DIR;
const labelName = "Release readiness";
const mainTitle = "Checkout reliability";
const completedTitle = "Tax settings";

const CHILDREN = [
  "Child 1",
  "Child 2",
  "Child 3",
  "Child 4",
  "Child 5",
  "Child 6",
  "Child 7",
  "Child 8",
] as const;

function tile(page: Page, epicId: string) {
  return page.locator(`[data-epic-id="${epicId}"]`);
}

function disclosure(epicTile: Locator) {
  return epicTile.getByRole("button", { name: /^(Expand|Collapse) / });
}

async function prepareBoard(board: BoardFixture) {
  const profile = await board.api.patch("/api/v1/users/me", {
    data: { displayName: "Anna Kowalska" },
  });
  expect(profile.ok()).toBe(true);
  await board.command({ type: "RENAME_BOARD", title: "Release backlog" });
  const backlog = await board.column("Backlog");
  const doing = await board.column("Doing");
  const done = await board.column("Done");
  const label = await board.label(labelName, "blue");
  const completedId = randomUUID();
  await board.command({
    type: "ADD_EPIC",
    epic: {
      id: completedId,
      title: completedTitle,
      color: "rose",
      status: "active",
      position: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  });
  await board.command({
    type: "SET_EPIC_STATUS",
    epicId: completedId,
    status: "completed",
  });
  return { backlog, doing, done, label, completedId };
}

/**
 * E4 create flow: fill the shared form and return the tile's epic id. The
 * first subtask is created by the same dialog; the rest of the fixture is
 * added through the command API so the matrix stays focused on the UI.
 */
async function createEpic(
  page: Page,
  board: BoardFixture,
  title: string,
  description: string,
) {
  const trigger = page.getByTestId("epic-new-trigger");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "New epic" });
  await dialog.getByLabel("Epic title").fill(title);
  await dialog.getByLabel("Description").fill(description);
  await dialog.getByTestId("epic-form-owner").click();
  await page.getByTestId(`epic-form-owner-option-${board.userId}`).click();
  await dialog.getByLabel("First subtask (optional)").fill(CHILDREN[0]);
  await dialog.getByRole("button", { name: "Create epic" }).click();
  await expect(dialog).toBeHidden();
  // RP-07: a successful create replaces the create view with the new detail
  // in the same right panel; closing it returns to the board trigger.
  const detail = page.getByRole("dialog", { name: title });
  await expect(detail).toBeVisible();
  const epicId = await page.evaluate(
    () => new URL(window.location.href).searchParams.get("epic") ?? "",
  );
  expect(epicId).not.toBe("");
  await detail.getByRole("button", { name: "Close", exact: true }).click();
  await expect(detail).toBeHidden();
  await expect(trigger).toBeFocused();
  const created = page
    .getByTestId("backlog-epic")
    .filter({ has: page.getByText(title, { exact: true }) });
  await expect(created).toBeVisible();
  expect(await created.getAttribute("data-epic-id")).toBe(epicId);
  return epicId;
}

async function addChildren(
  board: BoardFixture,
  epicId: string,
  columns: { backlog: string; doing: string; done: string },
  labelId: string,
) {
  const add = async (
    columnId: string,
    title: string,
    labels: string[] = [],
  ) => {
    await board.command({
      type: "ADD_CARD",
      newCardId: randomUUID(),
      columnId,
      title,
      epicId,
      labelIds: labels,
    });
  };
  // Child 1 was created by the dialog. 3 open (2 backlog + 1 doing),
  // 5 done — the complete confirm must say “3 of 8”.
  await add(columns.backlog, CHILDREN[1], [labelId]);
  await add(columns.doing, CHILDREN[2], [labelId]);
  for (const title of CHILDREN.slice(3)) {
    await add(columns.done, title);
  }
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

async function expectNoHorizontalOverflow(page: Page, width: number) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(width);
  await expect(page.locator("html")).not.toHaveClass(/overflow-x/);
}

async function openDetail(page: Page, epicId: string, title: string) {
  const epicTile = tile(page, epicId);
  await epicTile.getByRole("button", { name: /Epic menu/ }).click();
  await page.getByTestId("epic-menu-open").click();
  const detail = page.getByRole("dialog", { name: title });
  await expect(detail).toBeVisible();
  return detail;
}

test("mobile epic detail keeps subtasks visible with many labels", async ({
  page,
  board,
}) => {
  const backlog = await board.column("Backlog");
  const epic = {
    id: randomUUID(),
    title: "Release planning",
    color: "rose",
    status: "active",
    position: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  await board.command({ type: "ADD_EPIC", epic });
  for (let child = 0; child < 3; child++) {
    const labelIds: string[] = [];
    for (let index = 1; index <= 14; index++) {
      const number = child * 14 + index;
      labelIds.push(
        await board.label(
          `Release planning and implementation review ${number}`,
        ),
      );
    }
    await board.command({
      type: "ADD_CARD",
      newCardId: randomUUID(),
      title: `Release subtask ${child + 1}`,
      columnId: backlog,
      epicId: epic.id,
      labelIds,
    });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await board.open(page);
  const detail = await openDetail(page, epic.id, epic.title);
  await expect(detail.getByTestId("epic-add-subtask")).toBeInViewport({
    ratio: 1,
  });
  const firstSubtask = detail.getByTestId("epic-detail-child").first();
  await expect(firstSubtask).toBeInViewport();
  const firstTitle = firstSubtask.getByText("Release subtask 1", {
    exact: true,
  });
  expect(
    await firstTitle.evaluate((title) => title.clientWidth),
  ).toBeGreaterThan(0);
  expect(
    await firstSubtask.evaluate((row) => row.scrollWidth <= row.clientWidth),
  ).toBe(true);

  const labels = detail.getByRole("list", { name: "Labels" });
  await expect(labels.getByRole("listitem")).toHaveCount(42);
  const lastLabel = labels.getByRole("listitem").last();
  await lastLabel.scrollIntoViewIfNeeded();
  await expect(lastLabel).toBeInViewport({ ratio: 1 });
});

for (const width of [1440, 1024, 768, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${width}px ${theme}: create, collapse, complete, reopen, edit, delete, popover and detail`, async ({
      page,
      board,
    }, testInfo) => {
      testInfo.setTimeout(120_000);
      const columns = await prepareBoard(board);
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await board.open(page);
      const firstChild = await createEpic(
        page,
        board,
        mainTitle,
        "Retry-safe payments across the checkout.",
      );
      await addChildren(board, firstChild, columns, columns.label);
      // Keep the shorter Backlog scrollable once the epic returns to the
      // active rows so the mobile focus check can restore a clipped tile.
      for (let index = 1; index <= 5; index++) {
        await board.card(columns.backlog, "Loose backlog card " + index);
      }
      await board.command({
        type: "UPDATE_EPIC",
        epicId: firstChild,
        startDate: Date.UTC(2026, 11, 1, 12),
        dueDate: Date.UTC(2026, 11, 12, 12),
      });

      await expect(page.locator("html")).toHaveClass(
        new RegExp(`\\b${theme}\\b`),
      );
      await page.reload();
      const epicTile = tile(page, firstChild);
      await expect(epicTile).toBeVisible();
      await expect(epicTile).toContainText("5 of 8 done");
      await expect(epicTile).toContainText(labelName);
      await capture(page, testInfo, `e4-${width}-${theme}-tile.png`);

      // Collapse hides the Backlog children; cards in other columns stay put.
      const toggle = disclosure(epicTile);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByText(CHILDREN[0], { exact: true })).toHaveCount(0);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByText(CHILDREN[0], { exact: true })).toBeVisible();
      expect(
        await page.locator(`[data-epic-child="${firstChild}"]`).count(),
      ).toBe(2);
      await toggle.click();
      await expect(page.getByText(CHILDREN[0], { exact: true })).toHaveCount(0);

      // Complete with three open children: never blocks, and no open card
      // may disappear when the tile moves into the Completed fold.
      await epicTile.getByRole("button", { name: /Epic menu/ }).click();
      await page.getByTestId("epic-menu-complete").click();
      const completePanel = page.getByRole("dialog", { name: mainTitle });
      const complete = completePanel.getByTestId("epic-confirm");
      await expect(complete).toContainText(
        "3 of 8 subtasks are not done. Complete anyway?",
      );
      await complete.getByTestId("epic-confirm-action").click();
      await expect(completePanel.getByTestId("epic-completed-open")).toHaveText(
        "Completed with 3 open subtasks",
      );
      await expect(epicTile).toHaveCount(0);
      await completePanel
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(completePanel).toBeHidden();
      for (const title of CHILDREN) {
        await expect(
          page.getByText(title, { exact: true }),
          `open work ${title} stays on the board`,
        ).toBeVisible();
      }
      // The completed fold sits below many full-size cards; scroll the
      // virtualized backlog so the fold/tile are mounted before clicking.
      const backlogScroll = page.getByTestId("column-card-scroll").first();
      await backlogScroll.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.getByRole("button", { name: "Completed epics (2)" }).click();
      await expect(page.getByTestId("epic-completed-fold")).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      await backlogScroll.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(epicTile).toHaveAttribute("data-epic-completed");
      await expect(epicTile).toContainText("3 open");
      await capture(page, testInfo, `e4-${width}-${theme}-completed.png`);

      // The 0-child completed epic opens its empty state from the same fold.
      const emptyTile = page
        .getByTestId("backlog-epic")
        .filter({ has: page.getByText(completedTitle, { exact: true }) });
      await emptyTile.getByRole("button", { name: /Epic menu/ }).click();
      await page.getByTestId("epic-menu-open").click();
      const emptyDetail = page.getByRole("dialog", { name: completedTitle });
      await expect(emptyDetail.getByText("0 of 0 done")).toBeVisible();
      await expect(
        emptyDetail.getByText("No subtasks yet").first(),
      ).toBeVisible();
      await expect(emptyDetail.getByTestId("epic-add-subtask")).toBeVisible();
      await capture(page, testInfo, `e4-${width}-${theme}-empty-detail.png`);
      await page.keyboard.press("Escape");
      await expect(emptyDetail).toBeHidden();

      // Detail from the completed tile: amber banner + real-column groups.
      const detail = await openDetail(page, firstChild, mainTitle);
      await expect(detail.getByTestId("epic-completed-open")).toHaveText(
        "Completed with 3 open subtasks",
      );
      await expect(detail.getByText("5 of 8 done")).toBeVisible();
      await expect(detail.getByText(labelName).first()).toBeVisible();
      const groups = detail.getByTestId("epic-column-group");
      await expect(groups).toHaveCount(3);
      await expect(groups.nth(0)).toContainText("Backlog");
      await expect(groups.nth(1)).toContainText("Doing");
      await expect(groups.nth(2)).toContainText("Done");
      if (width === 390) {
        const box = (await detail.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(380);
        expect(box.height).toBeGreaterThanOrEqual(700);
      }
      await axeBoard(page);
      await capture(page, testInfo, `e4-${width}-${theme}-detail.png`);

      // Reopening from the detail menu regroups the children.
      await detail.getByTestId("epic-detail-actions").click();
      await page.getByTestId("epic-reopen").click();
      await expect(detail.getByTestId("epic-completed-open")).toHaveCount(0);
      await expect(detail.getByText("Active")).toBeVisible();
      if (width === 390) {
        // The detail can close while the Backlog still sits on the Completed
        // fold offset: the restored active tile at the top is then above the
        // scrollport. Reproduce that retained offset before closing.
        const backlogScrollport = page
          .locator('[data-testid="column-card-scroll"]')
          .filter({ has: tile(page, firstChild) });
        await backlogScrollport.evaluate((element) => {
          element.scrollTop = 45;
        });
        expect(
          await backlogScrollport.evaluate((element) => element.scrollTop),
        ).toBeGreaterThan(0);
      }
      await page.keyboard.press("Escape");
      await expect(detail).toBeHidden();
      const restoredTile = tile(page, firstChild);
      const restoredMenu = restoredTile.getByRole("button", {
        name: /Epic menu/,
      });
      await expect(restoredMenu).toBeFocused();
      if (width === 390) {
        // Reopen restores the active tile above the completed fold. Focusing
        // with preventScroll left it clipped at the top of the backlog
        // scrollport; the whole tile and its focused menu must be revealed.
        const scrollport = page
          .locator('[data-testid="column-card-scroll"]')
          .filter({ has: restoredTile });
        const scrollBox = (await scrollport.boundingBox())!;
        const tileBox = (await restoredTile.boundingBox())!;
        const menuBox = (await restoredMenu.boundingBox())!;
        expect(tileBox.y).toBeGreaterThanOrEqual(scrollBox.y - 1);
        expect(tileBox.y + tileBox.height).toBeLessThanOrEqual(
          scrollBox.y + scrollBox.height + 1,
        );
        expect(menuBox.y).toBeGreaterThanOrEqual(scrollBox.y - 1);
        expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(
          scrollBox.y + scrollBox.height + 1,
        );
      }
      await capture(page, testInfo, `e4-${width}-${theme}-reopened.png`);
      await disclosure(restoredTile).click();
      expect(
        await page.locator(`[data-epic-child="${firstChild}"]`).count(),
      ).toBe(2);
      await disclosure(tile(page, firstChild)).click();

      // Edit is the same form in the detail modal, one UPDATE_EPIC.
      const editDetail = await openDetail(page, firstChild, mainTitle);
      await editDetail.getByTestId("epic-detail-actions").click();
      await page.getByTestId("epic-edit").click();
      await editDetail.getByLabel("Epic title").fill(`${mainTitle} updated`);
      await editDetail
        .getByLabel("Description")
        .fill("Retries everywhere, reviewed.");
      await capture(page, testInfo, `e4-${width}-${theme}-edit.png`);
      await editDetail.getByTestId("epic-form-submit").click();
      const updatedDetail = page.getByRole("dialog", {
        name: `${mainTitle} updated`,
      });
      await expect(
        updatedDetail.getByTestId("epic-detail-actions"),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(updatedDetail).toBeHidden();
      await expect(
        tile(page, firstChild).getByText(`${mainTitle} updated`, {
          exact: true,
        }),
      ).toBeVisible();
      await undo(page);
      await expect(
        tile(page, firstChild).getByText(mainTitle, { exact: true }),
      ).toBeVisible();

      // Epics N popover: All/Active/Completed, search, row -> detail, + New.
      const chip = page.getByTestId("epic-list-trigger");
      await chip.click();
      const list = page.getByRole("dialog", { name: "Epics" });
      await expect(list).toBeVisible();
      if (width === 390) {
        const box = (await list.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(380);
        expect(box.y + box.height).toBeGreaterThanOrEqual(840);
      }
      await expect(list.getByTestId("epic-list-row")).toHaveCount(2);
      await list.getByTestId("epic-tab-completed").click();
      await expect(list.getByTestId("epic-list-row")).toHaveCount(1);
      await expect(list.getByText(completedTitle)).toBeVisible();
      await list.getByTestId("epic-tab-active").click();
      await expect(list.getByTestId("epic-list-row")).toHaveCount(1);
      await expect(list.getByText(mainTitle)).toBeVisible();
      await list.getByTestId("epic-tab-all").click();
      await list.getByTestId("epic-list-search").fill("tax");
      await expect(list.getByTestId("epic-list-row")).toHaveCount(1);
      await expect(list.getByText(completedTitle)).toBeVisible();
      await list.getByTestId("epic-list-search").fill("");
      await expect(list.getByTestId("epic-list-new")).toBeVisible();
      await axeBoard(page);
      await capture(page, testInfo, `e4-${width}-${theme}-popover.png`);
      await page.keyboard.press("Escape");
      await expect(list).toBeHidden();
      await expect(chip).toBeFocused();
      await chip.click();
      await expect(list).toBeVisible();
      await list
        .getByTestId("epic-list-row")
        .filter({ hasText: mainTitle })
        .click();
      const fromList = page.getByRole("dialog", { name: mainTitle });
      await expect(fromList).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(fromList).toBeHidden();
      await expect(chip).toBeFocused();

      // Delete is a soft delete; every card stays and undo restores grouping.
      const activeTile = tile(page, firstChild);
      await activeTile.getByRole("button", { name: /Epic menu/ }).click();
      await page.getByTestId("epic-menu-delete").click();
      const removePanel = page.getByRole("dialog", { name: mainTitle });
      const remove = removePanel.getByTestId("epic-confirm");
      await expect(remove).toContainText(
        "8 cards stay in their columns and render as unassigned.",
      );
      await expect(remove).toContainText("3 of them are still open.");
      await remove.getByTestId("epic-confirm-action").click();
      // Deleting settles on the epic list in the same panel (no dangling
      // `?epic=` for a deleted entity).
      const listAfterDelete = page.getByRole("dialog", { name: "Epics" });
      await expect(listAfterDelete).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`[?&]epics=1`));
      await listAfterDelete
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(listAfterDelete).toBeHidden();
      await expect(tile(page, firstChild)).toHaveCount(0);
      for (const title of CHILDREN) {
        await expect(page.getByText(title, { exact: true })).toBeVisible();
      }
      await capture(page, testInfo, `e4-${width}-${theme}-deleted.png`);
      await undo(page);
      const restored = tile(page, firstChild);
      await expect(restored).toBeVisible();
      await disclosure(restored).click();
      expect(
        await page.locator(`[data-epic-child="${firstChild}"]`).count(),
      ).toBe(2);
      await expect(page.getByText(CHILDREN[0], { exact: true })).toBeVisible();
      await capture(page, testInfo, `e4-${width}-${theme}-undo.png`);
      await axeBoard(page);
      await expectNoHorizontalOverflow(page, width);
    });
  }
}

for (const width of [1440, 1024, 768, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${width}px ${theme}: a VIEWER opens the detail and list but cannot mutate`, async ({
      page,
      board,
      partner,
    }, testInfo) => {
      testInfo.setTimeout(120_000);
      const columns = await prepareBoard(board);
      const epicId = randomUUID();
      await board.command({
        type: "ADD_EPIC",
        epic: {
          id: epicId,
          title: mainTitle,
          description: "Retry-safe payments across the checkout.",
          color: "rose",
          status: "active",
          position: 0,
          ownerId: board.userId,
          createdAt: 1,
          updatedAt: 1,
        },
      });
      await board.command({
        type: "ADD_CARD",
        newCardId: randomUUID(),
        columnId: columns.backlog,
        title: CHILDREN[0],
        epicId,
      });
      await board.command({
        type: "ADD_CARD",
        newCardId: randomUUID(),
        columnId: columns.done,
        title: CHILDREN[1],
        epicId,
      });
      await partner.invite("VIEWER");
      await partner.accept();
      await partner.open(page);
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.goto(new URL(`board/${board.id}`, appUrl).href);
      await expect(
        page.getByRole("button", { name: "Switch board" }),
      ).toBeVisible();

      await expect(tile(page, epicId)).toBeVisible();
      await expect(page.getByTestId("epic-new-trigger")).toHaveCount(0);
      const menuTrigger = tile(page, epicId).getByRole("button", {
        name: /Epic menu/,
      });
      await menuTrigger.click();
      await expect(page.getByTestId("epic-menu-open")).toBeVisible();
      await expect(page.getByTestId("epic-menu-edit")).toHaveCount(0);
      await expect(page.getByTestId("epic-menu-complete")).toHaveCount(0);
      await expect(page.getByTestId("epic-menu-delete")).toHaveCount(0);
      await page.getByTestId("epic-menu-open").click();
      const detail = page.getByRole("dialog", { name: mainTitle });
      await expect(
        detail.getByText("Retry-safe payments across the checkout."),
      ).toBeVisible();
      await expect(detail.getByTestId("epic-detail-actions")).toHaveCount(0);
      await expect(detail.getByTestId("epic-add-subtask")).toHaveCount(0);
      await expect(detail.getByTestId("epic-complete")).toHaveCount(0);
      await expect(detail.getByTestId("epic-delete")).toHaveCount(0);
      await capture(page, testInfo, `e4-${width}-${theme}-viewer-detail.png`);
      await axeBoard(page);
      await page.keyboard.press("Escape");
      await expect(detail).toBeHidden();
      await expect(menuTrigger).toBeFocused();

      await page.getByTestId("epic-list-trigger").click();
      const list = page.getByRole("dialog", { name: "Epics" });
      await expect(list.getByTestId("epic-list-row")).toHaveCount(2);
      await expect(list.getByTestId("epic-list-new")).toHaveCount(0);
      await expect(list.getByTestId("epic-tab-all")).toBeVisible();
      await capture(page, testInfo, `e4-${width}-${theme}-viewer-list.png`);
      await axeBoard(page);
      await expectNoHorizontalOverflow(page, width);
    });
  }
}

test("390px ru: epic surfaces are localized", async ({
  page,
  board,
}, testInfo) => {
  const columns = await prepareBoard(board);
  const epicId = randomUUID();
  await board.command({
    type: "ADD_EPIC",
    epic: {
      id: epicId,
      title: mainTitle,
      description: "Retry-safe payments across the checkout.",
      color: "rose",
      status: "active",
      position: 0,
      ownerId: board.userId,
      createdAt: 1,
      updatedAt: 1,
    },
  });
  await board.command({
    type: "ADD_CARD",
    newCardId: randomUUID(),
    columnId: columns.backlog,
    title: CHILDREN[0],
    epicId,
  });
  await page.addInitScript(() => localStorage.setItem("janosik-lang", "ru"));
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, board.user);
  await expectAppShell(page);
  await page.goto(new URL(`board/${board.id}`, appUrl).href);
  // The one-row phone header folds the account entry into the Board burger
  // menu; the burger trigger marks the loaded board header at 390 px.
  await expect(page.getByTestId("board-menu-trigger")).toBeVisible();
  await expect(tile(page, epicId)).toBeVisible();
  await expect(page.getByTestId("epic-new-trigger")).toContainText("Эпик");
  await expect(page.getByTestId("epic-list-trigger")).toContainText("ЭПИК");
  await page.getByTestId("epic-list-trigger").click();
  const list = page.getByRole("dialog", { name: "Эпики" });
  await expect(list.getByTestId("epic-tab-all")).toHaveText("Все");
  await expect(list.getByTestId("epic-tab-completed")).toHaveText(
    "Завершённые",
  );
  await list
    .getByTestId("epic-list-row")
    .filter({ hasText: mainTitle })
    .click();
  const detail = page.getByRole("dialog", { name: mainTitle });
  await expect(
    detail.getByRole("heading", { level: 3, name: /Описание/ }),
  ).toBeVisible();
  await expect(
    detail.getByRole("heading", { level: 3, name: /Подзадачи/ }),
  ).toBeVisible();
  await detail.getByTestId("epic-detail-actions").click();
  await expect(page.getByTestId("epic-complete")).toContainText("Завершить");
  await page.keyboard.press("Escape");
  await capture(page, testInfo, "e4-390-ru-detail.png");
  await axeBoard(page);
});

import { expect, type Locator, type Page } from "@playwright/test";

/**
 * H1 header entry points. Members/Share now live under People; Board settings,
 * Data & backups, Card archive and Help live under the Board ⋯ menu. Tests
 * should use these helpers instead of the removed standalone triggers.
 */

export function peopleTrigger(page: Page): Locator {
  return page.getByTestId("people-trigger");
}

/**
 * The app shell is up after sign-in. Home always redirects to the first
 * board, and the one-row phone header hides the account entry on board
 * routes below `sm`, so either the account trigger or the Board burger
 * proves the shell rendered.
 */
export async function expectAppShell(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        (await page
          .getByTestId("account-trigger")
          .isVisible()
          .catch(() => false)) ||
        (await page
          .getByTestId("board-menu-trigger")
          .isVisible()
          .catch(() => false)),
      { timeout: 5_000 },
    )
    .toBe(true);
}

export function boardMenuTrigger(page: Page): Locator {
  return page.getByTestId("board-menu-trigger");
}

async function ensureOpen(page: Page, trigger: Locator): Promise<void> {
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click();
  }
}

export async function openPeople(page: Page): Promise<Locator> {
  await ensureOpen(page, peopleTrigger(page));
  const menu = page.getByRole("menu").first();
  await expect(menu).toBeVisible();
  return menu;
}

/**
 * The one-row phone header folds People, undo/redo and the account entry into
 * the Board burger menu below the `sm` breakpoint (640 px), mirroring the
 * UI's own `isPhone` / `max-sm:hidden` split. Routing on the viewport width
 * is deterministic: a one-shot visibility probe races the header's first paint
 * after a navigation and sends wide viewports down the burger path, where the
 * inline rows never render.
 */
export function isPhoneViewport(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) < 640;
}

export async function openMembers(page: Page): Promise<Locator> {
  if (isPhoneViewport(page)) {
    await openBoardMenu(page);
    await page.getByTestId("board-menu-members").click();
  } else {
    await openPeople(page);
    await page.getByRole("menuitem", { name: "Members", exact: true }).click();
  }
  const dialog = page
    .getByRole("dialog")
    .filter({ has: page.getByTestId("board-members-box") });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function openShare(page: Page): Promise<Locator> {
  if (isPhoneViewport(page)) {
    await openBoardMenu(page);
    await page.getByTestId("board-menu-share").click();
  } else {
    await openPeople(page);
    await page.getByRole("menuitem", { name: "Share", exact: true }).click();
  }
  const dialog = page.getByRole("dialog", { name: "Share this board" });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function openBoardMenu(page: Page): Promise<Locator> {
  await ensureOpen(page, boardMenuTrigger(page));
  const menu = page.getByRole("menu").first();
  await expect(menu).toBeVisible();
  return menu;
}

export async function openBoardSettings(page: Page): Promise<Locator> {
  await openBoardMenu(page);
  await page.getByRole("menuitem", { name: "Board settings" }).click();
  const dialog = page.getByTestId("board-settings-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Open the toolbar `...` overflow (Board appearance only). */
export async function openBoardAppearance(page: Page): Promise<Locator> {
  const trigger = page.getByTestId("board-toolbar-menu");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await trigger.getAttribute("aria-expanded")) !== "true") break;
    await page.keyboard.press("Escape");
  }
  if ((await trigger.getAttribute("aria-expanded")) === "true") {
    await trigger.click();
  }
  await trigger.click();
  const menu = page.getByRole("menu").last();
  await expect(menu).toBeVisible();
  return menu;
}

export async function openCardArchive(page: Page): Promise<Locator> {
  await openBoardMenu(page);
  await page.getByRole("menuitem", { name: /Card archive/ }).click();
  const dialog = page.getByRole("dialog", { name: /Card archive/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function openHelpMenu(page: Page): Promise<Locator> {
  await openBoardMenu(page);
  const trigger = page.getByTestId("board-menu-help");
  if ((await trigger.count()) === 0) {
    // Below `sm` the Help rows are inline in the Board menu.
    const menu = page.getByRole("menu").first();
    await expect(menu).toBeVisible();
    return menu;
  }
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click();
  }
  const menu = page.getByRole("menu").last();
  await expect(menu).toBeVisible();
  return menu;
}

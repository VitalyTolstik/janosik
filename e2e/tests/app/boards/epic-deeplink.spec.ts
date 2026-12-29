import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { signInThroughApi } from "@/fixtures/auth.js";
import type { BoardFixture } from "@/fixtures/board.js";
import { expect, test } from "@/fixtures/collaboration.js";
import { appUrl } from "@/helpers/urls.js";

const visualDir = process.env.E2E_JC092_VISUAL_DIR;
const copyLabel = { en: "Copy link", ru: "Скопировать ссылку" };
const success = { en: "Epic link copied", ru: "Ссылка на эпик скопирована" };
const failure = {
  en: "Could not copy the epic link",
  ru: "Не удалось скопировать ссылку на эпик",
};

async function seedEpic(board: BoardFixture, lang: "en" | "ru" = "en") {
  const isRu = lang === "ru";
  const title = isRu
    ? "Повтор платежа при временном сбое"
    : "Payment retries during a temporary outage";
  const description = isRu
    ? "Повторяем временно отклонённые платежи без повторного списания."
    : "Retry temporarily declined payments without charging the customer twice.";
  const profile = await board.api.patch("/api/v1/users/me", {
    data: { displayName: isRu ? "Анна Смирнова" : "Anna Smith", locale: lang },
  });
  expect(profile.ok()).toBe(true);
  await board.command({
    type: "RENAME_BOARD",
    title: isRu ? "Подготовка релиза" : "Release planning",
  });
  const backlog = await board.column(isRu ? "Бэклог" : "Backlog");
  const doing = await board.column(isRu ? "В работе" : "In progress");
  const epicId = randomUUID();
  await board.command({
    type: "ADD_EPIC",
    epic: {
      id: epicId,
      title,
      description,
      color: "rose",
      status: "active",
      position: 0,
      ownerId: board.userId,
      createdAt: 1,
      updatedAt: 1,
    },
  });
  const childId = randomUUID();
  await board.command({
    type: "ADD_CARD",
    newCardId: childId,
    columnId: backlog,
    title: isRu ? "Описать правила повторов" : "Document retry rules",
    epicId,
  });
  await board.command({
    type: "ADD_CARD",
    newCardId: randomUUID(),
    columnId: doing,
    title: isRu ? "Добавить счётчик повторов" : "Add a retry counter",
    epicId,
  });
  const boardUrl = new URL(`board/${board.id}`, appUrl).href;
  const detail = await board.api.get(
    `/api/v1/boards/${board.id}/epics/${epicId}`,
  );
  expect(detail.ok()).toBe(true);
  const {
    epic: { issueNumber },
  } = (await detail.json()) as {
    epic: { issueNumber: number };
  };
  const epicKey = `EP-${issueNumber}`;
  return {
    title,
    description,
    boardUrl,
    epicId,
    childId,
    epicKeyUrl: `${boardUrl}?epicKey=${epicKey}`,
    epicUrl: `${boardUrl}?epic=${epicId}`,
  };
}

test("announces an epic-only search result and opens the epic", async ({
  board,
  page,
}) => {
  const { title, epicUrl } = await seedEpic(board);
  await board.open(page);
  await page.getByTestId("global-search-trigger").click();
  await page.getByTestId("global-search-input").fill(title);
  const results = page.getByTestId("global-search-results");
  await expect(
    results.getByRole("option", { name: new RegExp(title) }),
  ).toBeVisible();
  await expect(page.getByTestId("search-results-status")).toHaveText(
    "Cards: 0; epics: 1; boards: 0.",
  );
  await results.getByRole("option", { name: new RegExp(title) }).click();
  await expect(page).toHaveURL(epicUrl);
});

test("opens both epic links after the board is archived", async ({
  board,
  page,
}) => {
  const { title, epicKeyUrl, epicUrl } = await seedEpic(board);
  await board.open(page);
  await board.command({ type: "ARCHIVE_BOARD" });
  for (const url of [epicKeyUrl, epicUrl]) {
    await page.goto(url);
    const panel = page.getByTestId("epic-detail-panel");
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(title);
    await expect(
      panel.getByRole("button", { name: "Add subtask" }),
    ).toHaveCount(0);
  }
});

test("copies the epic URL, opens a middle-click tab, and follows board history", async ({
  board,
  context,
  page,
}) => {
  const { title, description, boardUrl, epicUrl, epicKeyUrl } =
    await seedEpic(board);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await board.open(page);
  const filteredBoard = `${boardUrl}?f.hasEpic=1`;
  await page.goto(filteredBoard);
  const tile = page.getByTestId("backlog-epic").filter({ hasText: title });
  const name = tile.getByRole("button", { name: title, exact: true });

  // RP-07: the backlog chip opens the list in the workspace panel, and a
  // modifier click is the only way to get the list in a separate tab.
  const chip = page.getByTestId("epic-list-trigger");
  await chip.click();
  const list = page.getByRole("dialog", { name: "Epics" });
  await expect(list).toBeVisible();
  await expect(page).toHaveURL(new RegExp("[?&]epics=1"));
  const row = list.getByTestId("epic-list-row").filter({ hasText: title });
  await expect(row).toBeVisible();

  const rowTab = context.waitForEvent("page");
  await row.click({ modifiers: ["Control"] });
  const epicRowTab = await rowTab;
  await expect(epicRowTab).toHaveURL(epicUrl);
  await expect(epicRowTab.getByRole("dialog", { name: title })).toBeVisible();
  await epicRowTab.close();
  await expect(list).toBeVisible();
  await expect(page).toHaveURL(new RegExp("[?&]epics=1"));

  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(chip).toBeFocused();
  await expect(page).toHaveURL(filteredBoard);

  const listTab = context.waitForEvent("page");
  await chip.click({ modifiers: ["Control"] });
  const listPage = await listTab;
  await expect(listPage).toHaveURL(new RegExp("[?&]epics=1"));
  await expect(listPage.getByRole("dialog", { name: "Epics" })).toBeVisible();
  await listPage.close();

  await name.click({ button: "right" });
  const menu = page.getByRole("dialog", { name: `Cards in ${title}` });
  await expect(menu.getByRole("button", { name: "Copy epic key" })).toHaveCount(
    0,
  );
  await expect(
    menu.getByRole("button", { name: "Copy link with title" }),
  ).toHaveCount(0);
  await menu.getByRole("button", { name: copyLabel.en, exact: true }).click();
  await expect(page.getByTestId("toast")).toContainText(success.en);
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(epicKeyUrl);
  await expect(page).toHaveURL(filteredBoard);
  await expect(tile.getByTestId("epic-tile-menu")).toBeFocused();

  const newTab = context.waitForEvent("page");
  await name.click({ button: "middle" });
  const epicTab = await newTab;
  await expect(epicTab).toHaveURL(epicUrl);
  await expect(epicTab.getByRole("dialog", { name: title })).toBeVisible();
  await expect(page).toHaveURL(filteredBoard);
  await epicTab.close();

  const detail = page.getByRole("dialog", { name: title });
  await name.click();
  await expect(detail).toBeVisible();
  await page.goBack();
  await expect(detail).toBeHidden();
  await expect(name).toBeFocused();
  await page.goForward();
  await expect(detail).toBeVisible();
  await page.reload();
  await expect(detail.getByText(description)).toBeVisible();

  const header = detail.locator(".workspace-panel-header");
  await expect(header.getByRole("heading", { name: "EP-1" })).toBeVisible();
  const body = detail.locator('[data-workspace-scroll="self"]');
  await expect(body.getByText("Active", { exact: true })).toBeVisible();
  await expect(body.getByText("Anna Smith")).toBeVisible();
  await expect(body.getByText("No dates", { exact: true })).toBeVisible();
  await expect(detail.getByText("EP-1", { exact: true })).toHaveCount(1);
  const copy = header.getByRole("button", { name: copyLabel.en });
  await page.mouse.move(0, 0);
  await expect(copy).toHaveCSS("opacity", "1");
  // The header copy button remains reachable without a pointer.
  for (let step = 0; step < 10; step++) {
    if (await copy.evaluate((element) => element === document.activeElement))
      break;
    await page.keyboard.press("Tab");
  }
  await expect(copy).toBeFocused();
  await expect(copy).toHaveCSS("opacity", "1");
  await expect(page.getByRole("tooltip")).toHaveText(copyLabel.en);
  await page.evaluate(() => navigator.clipboard.writeText("before copy"));
  await page.keyboard.press("Enter");
  await expect(detail.getByRole("status")).toHaveText(success.en);
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(epicKeyUrl);
  await page.evaluate(() => navigator.clipboard.writeText("before menu copy"));
  await header.getByTestId("epic-detail-actions").click();
  const detailMenu = page.getByRole("menu");
  await expect(detailMenu.getByRole("menuitem", { name: /^Copy / })).toHaveText(
    [copyLabel.en],
  );
  await detailMenu
    .getByRole("menuitem", { name: copyLabel.en, exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(epicKeyUrl);
  await detail.getByRole("button", { name: "Close", exact: true }).click();
  await expect(detail).toBeHidden();
  await expect(page).toHaveURL(filteredBoard);
});

test("keeps a subtask key and due date visible on mobile and supports native tab navigation", async ({
  board,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { childId, epicUrl } = await seedEpic(board);
  const labelId = randomUUID();
  await board.command({
    type: "ADD_LABEL",
    label: { id: labelId, name: "Bug", color: "red" },
  });
  await board.command({
    type: "SET_CARD_LABEL",
    cardId: childId,
    labelId,
    on: true,
  });
  await board.command({
    type: "SET_CARD_DUE_DATE",
    cardId: childId,
    dueDate: Date.UTC(2026, 11, 19, 12),
  });
  const lookup = await board.api.get(
    `/api/v1/boards/${board.id}/cards/${childId}`,
  );
  expect(lookup.ok()).toBe(true);
  const {
    card: { issueKey },
  } = (await lookup.json()) as {
    card: { issueKey: string };
  };
  expect(issueKey).toMatch(/^[A-Z0-9]+-[0-9]+$/);

  await board.open(page);
  await page.goto(epicUrl);
  const epic = page.getByRole("dialog", {
    name: "Payment retries during a temporary outage",
  });
  const backlog = epic.getByRole("button", { name: /Backlog/ });
  if ((await backlog.getAttribute("aria-expanded")) === "false") {
    await backlog.click();
  }
  const child = epic.getByRole("link", {
    name: new RegExp(issueKey + ".*Document retry rules"),
  });
  const key = child.getByText(issueKey, { exact: true });
  await expect(key).toBeVisible();
  expect(await key.evaluate((node) => node.scrollWidth)).toBe(
    await key.evaluate((node) => node.clientWidth),
  );

  const due = child.getByText(/^Due /);
  await expect(child.getByText("Bug", { exact: true })).toHaveCount(0);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(due).toBeVisible();
    const [rowBounds, dateBounds] = await Promise.all([
      child.boundingBox(),
      due.boundingBox(),
    ]);
    expect(dateBounds!.x).toBeGreaterThanOrEqual(rowBounds!.x);
    expect(dateBounds!.x + dateBounds!.width).toBeLessThanOrEqual(
      rowBounds!.x + rowBounds!.width,
    );
    expect(await due.evaluate((node) => node.scrollWidth)).toBe(
      await due.evaluate((node) => node.clientWidth),
    );
  }
  await page.setViewportSize({ width: 390, height: 844 });

  const opened = page.context().waitForEvent("page");
  await child.click({ button: "middle" });
  const tab = await opened;
  await expect(tab.getByRole("dialog", { name: "Card details" })).toBeVisible();
  await tab.close();
  await expect(epic).toBeVisible();

  await child.focus();
  await child.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Card details" }),
  ).toBeVisible();
});

test("Back from a child restores its epic and Close dismisses both screens", async ({
  board,
  page,
}) => {
  const { boardUrl, epicUrl } = await seedEpic(board);
  await board.open(page);
  await page.goto(epicUrl);
  const detail = page.getByRole("dialog", {
    name: "Payment retries during a temporary outage",
  });
  await expect(detail).toBeVisible();
  // The default expanded group depends on the board's real columns; only
  // toggle when the seeded Backlog group is actually collapsed.
  const expandBacklog = async () => {
    const group = detail.getByRole("button", { name: /Backlog/ });
    if ((await group.getAttribute("aria-expanded")) === "false") {
      await group.click();
    }
  };
  await expandBacklog();
  const child = detail
    .getByTestId("epic-detail-child")
    .filter({ hasText: "Document retry rules" });
  await child.press("Enter");

  const card = page.getByRole("dialog", { name: "Card details" });
  await expect(card).toBeVisible();
  expect(page.url()).toContain("epic=");
  expect(page.url()).toContain("card=");
  // Card-over-epic URL precedence: the card is the active panel screen.
  await expect(detail).toHaveCount(0);

  await card.getByRole("button", { name: "Back", exact: true }).click();
  await expect(detail).toBeVisible();
  await expect(page).toHaveURL(epicUrl);
  await expect(child).toBeFocused();

  // Browser Back reaches the same epic screen and keeps the panel open.
  await child.press("Enter");
  await expect(card).toBeVisible();
  await page.goBack();
  await expect(detail).toBeVisible();
  await expect(page).toHaveURL(epicUrl);
  await expect(child).toBeFocused();

  await child.press("Enter");
  await card.getByRole("button", { name: "Close", exact: true }).click();
  await expect(card).toBeHidden();
  await expect(detail).toBeHidden();
  await expect(page).toHaveURL(boardUrl);

  await page.goto(epicUrl);
  await expandBacklog();
  await child.press("Enter");
  await card.getByTestId("card-task-spec-edit").click();
  const criteria = card.getByTestId("card-task-spec-criteria-input");
  await criteria.fill("Unsaved criterion");
  const confirm = page.getByRole("dialog", {
    name: "Discard changes to the task spec?",
  });
  const closeCard = card.getByRole("button", { name: "Close", exact: true });
  await closeCard.click();
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(criteria).toHaveValue("Unsaved criterion");
  const nativeWarning = page.waitForEvent("dialog");
  await page.evaluate(() => {
    window.setTimeout(() => window.location.reload(), 0);
  });
  const warning = await nativeWarning;
  expect(warning.type()).toBe("beforeunload");
  await warning.dismiss();
  await expect(criteria).toHaveValue("Unsaved criterion");
  await page.screenshot({
    path: test.info().outputPath("task-spec-kept-after-reload-cancel.png"),
    animations: "disabled",
  });
  await closeCard.click();
  await confirm.getByRole("button", { name: "Discard changes" }).click();
  await expect(card).toBeHidden();
  await expect(detail).toBeHidden();
  await expect(page).toHaveURL(boardUrl);
});

test("keeps epic details reachable with a long title on mobile", async ({
  board,
  page,
}) => {
  const { description, epicId, epicUrl } = await seedEpic(board);
  const title = "W".repeat(200);
  await board.command({ type: "UPDATE_EPIC", epicId, title });
  await page.setViewportSize({ width: 320, height: 470 });
  await board.open(page);
  await page.goto(epicUrl);

  const detail = page.getByRole("dialog", { name: title });
  const scroll = detail.locator("[data-workspace-scroll]");
  await expect(scroll.getByRole("heading", { name: title })).toBeVisible();
  const content = scroll.getByText(description, { exact: true });
  await content.scrollIntoViewIfNeeded();
  await expect(content).toBeInViewport();
  await expect(detail.getByRole("button", { name: "Close" })).toBeInViewport();
});

test("restores scroll and row focus for each historical visit to an epic", async ({
  board,
  page,
}) => {
  const { epicId, epicUrl, title } = await seedEpic(board);
  const column = await board.column("History");
  for (let index = 1; index <= 30; index++) {
    await board.command({
      type: "ADD_CARD",
      columnId: column,
      newCardId: randomUUID(),
      title: `History child ${index}`,
      epicId,
    });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await board.open(page);
  await page.goto(epicUrl);
  const epic = page.getByTestId("epic-detail-panel");
  const card = page.getByTestId("card-dialog");
  const scroll = epic.locator('[data-workspace-scroll="self"]');
  const group = epic.getByRole("button", { name: /^History 30/ });
  const child = (index: number) =>
    epic.getByRole("link", { name: new RegExp(`History child ${index}$`) });
  const position = async (index: number) => ({
    offset: await scroll.evaluate((element) => element.scrollTop),
    rowTop: Math.round((await child(index).boundingBox())!.y),
  });

  const openVisit = async (index: number) => {
    if ((await group.getAttribute("aria-expanded")) === "false")
      await group.click();
    const row = child(index);
    await row.scrollIntoViewIfNeeded();
    await row.focus();
    const savedPosition = await position(index);
    await page.keyboard.press("Enter");
    await expect(card).toBeVisible();
    return savedPosition;
  };
  const earlier = await openVisit(28);
  await page.keyboard.press("Control+k");
  const search = page.getByTestId("global-search-input");
  await search.fill(title);
  await page.getByRole("option", { name: new RegExp(title) }).click();
  await expect(epic).toBeVisible();
  const later = await openVisit(1);
  expect(earlier.offset).toBeGreaterThan(later.offset + 200);
  await page.goBack();
  await expect(child(1)).toBeFocused();
  await expect.poll(() => position(1)).toEqual(later);
  await page.goBack();
  await expect(search).toBeVisible();
  await page.goBack();
  await expect(card).toBeVisible();
  await page.goBack();
  await expect(child(28)).toBeFocused();
  await expect.poll(() => position(28)).toEqual(earlier);
  await page.screenshot({
    path: test.info().outputPath("epic-first-history-390.png"),
    animations: "disabled",
  });
});

test("uses board membership for direct links and lets a viewer copy", async ({
  board,
  partner,
  partnerBrowser,
}) => {
  const { title, epicUrl, description } = await seedEpic(board);
  const { page } = partnerBrowser;
  await expect(page.getByTestId("account-trigger")).toBeVisible();
  await page.goto(epicUrl);
  await expect(
    page.getByRole("heading", { name: "Board not found" }),
  ).toBeVisible();
  await expect(page.getByRole("dialog", { name: title })).toHaveCount(0);

  await partner.invite("VIEWER");
  await partner.accept();
  await page.reload();
  const detail = page.getByRole("dialog", { name: title });
  await expect(detail.getByText(description)).toBeVisible();
  await expect(
    detail.getByRole("button", { name: copyLabel.en }),
  ).toBeAttached();
  await expect(detail.getByTestId("epic-detail-actions")).toHaveCount(0);
});

test.describe("touch", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  test("keeps the copy button visible and tappable without hover", async ({
    board,
    context,
    page,
  }) => {
    const { title, epicUrl, childId } = await seedEpic(board);
    const longKey = "WWWWWWWW-1000";
    await page.route(
      `**/api/v1/boards/${board.id}/cards/${childId}`,
      async (route) => {
        const response = await route.fetch();
        const detail = await response.json();
        await route.fulfill({
          response,
          json: { ...detail, card: { ...detail.card, issueKey: longKey } },
        });
      },
    );
    const labelId = await board.label("Bug");
    await board.command({
      type: "SET_CARD_LABEL",
      cardId: childId,
      labelId,
      on: true,
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await board.open(page);
    await page.goto(epicUrl);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(
      true,
    );

    const detail = page.getByRole("dialog", { name: title });
    const copy = detail.getByRole("button", {
      name: copyLabel.en,
    });
    await expect(copy).toHaveCSS("opacity", "1");
    await expect(copy).toHaveCSS("width", "44px");
    await copy.tap();
    await expect(page.getByTestId("toast")).toContainText(success.en);

    await page.setViewportSize({ width: 320, height: 844 });
    const group = detail.getByRole("button", { name: /Backlog/ });
    if ((await group.getAttribute("aria-expanded")) === "false") {
      await group.tap();
    }
    await detail.getByRole("link", { name: /Document retry rules/ }).tap();
    const card = page.getByRole("dialog", { name: "Card details" });
    const header = card.locator(".workspace-panel-header");
    const key = header.getByRole("heading", { name: longKey, exact: true });
    await expect(key).toBeVisible();
    const copyCard = header.getByTestId("card-copy-link");
    const actions = header.getByRole("button", { name: "Card actions" });
    for (const width of [320, 360, 361, 375, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await key.evaluate((el) => el.scrollWidth)).toBe(
        await key.evaluate((el) => el.clientWidth),
      );
      await expect(copyCard).toHaveCSS("width", "44px");
      await expect(copyCard).toHaveCSS("height", "44px");
      const [copyBox, actionsBox] = await Promise.all([
        copyCard.boundingBox(),
        actions.boundingBox(),
      ]);
      expect(copyBox!.x + copyBox!.width).toBeLessThanOrEqual(actionsBox!.x);
    }
    await page.setViewportSize({ width: 320, height: 844 });
    await copyCard.tap();
    await expect(copyCard).toHaveAccessibleName("Card link copied");
    const body = card.locator('[data-workspace-scroll="self"]');
    const labels = body.getByRole("button", { name: "Labels", exact: true });
    await expect(body.getByRole("button", { name: "Bug" })).toBeVisible();
    await labels.tap();
    await expect(
      page.getByRole("button", { name: "Bug", pressed: true }),
    ).toBeVisible();
  });
});

if (visualDir) {
  for (const width of [320, 390, 768, 1440, 1920]) {
    for (const theme of ["light", "dark"] as const) {
      for (const lang of ["en", "ru"] as const) {
        test(`visual evidence at ${width}px / ${theme} / ${lang}`, async ({
          board,
          context,
          page,
        }) => {
          const height =
            width <= 390
              ? 844
              : width === 768
                ? 1024
                : width === 1440
                  ? 900
                  : 1080;
          const { title, boardUrl, epicUrl, epicId, childId } = await seedEpic(
            board,
            lang,
          );
          await board.command({
            type: "UPDATE_EPIC",
            epicId,
            startDate: Date.UTC(2026, 11, 12, 12),
            dueDate: Date.UTC(2026, 11, 19, 12),
          });
          const labelId = await board.label(lang === "ru" ? "Ошибка" : "Bug");
          await board.command({
            type: "SET_CARD_LABEL",
            cardId: childId,
            labelId,
            on: true,
          });
          await context.grantPermissions(["clipboard-read", "clipboard-write"]);
          await page.setViewportSize({ width, height });
          await page.emulateMedia({
            colorScheme: theme,
            reducedMotion: "reduce",
          });
          await page.addInitScript(
            (locale) => localStorage.setItem("janosik-lang", locale),
            lang,
          );
          await signInThroughApi(page, board.user);
          await page.goto(boardUrl);
          await expect(page.locator("html")).toHaveAttribute(
            "lang",
            new RegExp(`^${lang}`),
          );
          await expect(page.locator("html")).toHaveClass(
            new RegExp(`\\b${theme}\\b`),
          );
          await page.evaluate(() => document.fonts.ready);
          const shoot = async (scene: string) => {
            await page.screenshot({
              path: resolve(
                visualDir,
                `${scene}-${width}-${theme}-${lang}.png`,
              ),
              animations: "disabled",
            });
          };

          const name = page
            .getByTestId("backlog-epic")
            .getByRole("button", { name: title, exact: true });
          await name.click({ button: "right" });
          const menuCopy = page.getByRole("button", {
            name: copyLabel[lang],
            exact: true,
          });
          await menuCopy.hover();
          const menuBox = (await page.getByRole("dialog").boundingBox())!;
          expect(menuBox.x).toBeGreaterThanOrEqual(0);
          expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width);
          await shoot("menu");

          await page.goto(epicUrl);
          const detail = page.getByRole("dialog", { name: title });
          const header = detail.locator(".workspace-panel-header");
          const key = header.getByRole("heading", { name: "EP-1" });
          const copy = header.getByRole("button", { name: copyLabel[lang] });
          await expect(key).toBeVisible();
          await expect(copy).toHaveCSS("opacity", "1");
          expect(
            await header.evaluate((element) => element.scrollWidth),
          ).toBeLessThanOrEqual(
            await header.evaluate((element) => element.clientWidth),
          );
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          const iconBox = (await copy.boundingBox())!;
          const headerBox = (await header.boundingBox())!;
          expect(iconBox.y).toBeGreaterThanOrEqual(headerBox.y);
          expect(iconBox.y + iconBox.height).toBeLessThanOrEqual(
            headerBox.y + headerBox.height,
          );
          expect(iconBox.x).toBeGreaterThanOrEqual(0);
          expect(iconBox.x + iconBox.width).toBeLessThanOrEqual(width);
          await shoot("epic-header");

          await page.mouse.move(0, 0);
          for (let step = 0; step < 10; step++) {
            if (
              await copy.evaluate(
                (element) => element === document.activeElement,
              )
            )
              break;
            await page.keyboard.press("Tab");
          }
          await expect(copy).toBeFocused();
          const tooltip = page.getByRole("tooltip");
          await expect(tooltip).toHaveText(copyLabel[lang]);
          const tooltipBox = (await page
            .locator("[data-radix-popper-content-wrapper]")
            .filter({ has: tooltip })
            .boundingBox())!;
          const viewport = page.viewportSize()!;
          expect(tooltipBox.y).toBeGreaterThanOrEqual(0);
          expect(tooltipBox.y + tooltipBox.height).toBeLessThanOrEqual(
            viewport.height,
          );
          await shoot("focus");
          await page.keyboard.press("Enter");
          await expect(page.getByTestId("toast")).toContainText(success[lang]);
          await shoot("toast");

          if (
            (width === 390 && theme === "dark" && lang === "ru") ||
            (width === 1440 && theme === "light" && lang === "en")
          ) {
            await expect(page.getByTestId("toast")).toHaveCount(0);
            await page.evaluate(() => {
              navigator.clipboard.writeText = () =>
                Promise.reject(new Error("Clipboard unavailable"));
              document.execCommand = () => false;
            });
            await page.keyboard.press("Enter");
            const error = page
              .getByTestId("toast")
              .filter({ hasText: failure[lang] });
            await expect(error).toBeVisible();
            await expect(error).toHaveAttribute("data-variant", "error");
            await expect(copy).toBeFocused();
            await shoot("error");
          }

          await header.getByTestId("epic-detail-actions").click();
          await expect(
            page.getByRole("menuitem", {
              name: copyLabel[lang],
              exact: true,
            }),
          ).toBeVisible();
          await shoot("epic-header-menu");
          await page.keyboard.press("Escape");

          const group = detail.getByRole("button", {
            name: lang === "ru" ? /Бэклог/ : /Backlog/,
          });
          if ((await group.getAttribute("aria-expanded")) === "false") {
            await group.click();
          }
          await detail
            .getByRole("link", {
              name:
                lang === "ru"
                  ? /Описать правила повторов/
                  : /Document retry rules/,
            })
            .click();
          const card = page.getByTestId("card-dialog");
          const cardHeader = card.locator(".workspace-panel-header");
          await expect(
            cardHeader.getByRole("heading", { name: /^[A-Z0-9]+-[0-9]+$/ }),
          ).toBeVisible();
          await expect(cardHeader.getByTestId("card-copy-link")).toBeVisible();
          await expect(
            card.locator('[data-workspace-scroll="self"]').getByRole("button", {
              name: lang === "ru" ? "Ошибка" : "Bug",
            }),
          ).toBeVisible();
          await shoot("card-header");
          await cardHeader
            .getByRole("button", {
              name: lang === "ru" ? "Действия с карточкой" : "Card actions",
              exact: true,
            })
            .click();
          await expect(
            page.getByRole("menuitem", {
              name: lang === "ru" ? "Копировать ссылку" : "Copy card link",
              exact: true,
            }),
          ).toBeVisible();
          await shoot("card-header-menu");
        });
      }
    }
  }
}

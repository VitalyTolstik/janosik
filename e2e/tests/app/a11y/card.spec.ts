import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { type Page } from "@playwright/test";

import { expect, test, type BoardFixture } from "@/fixtures/board.js";
import { openBoardSettings } from "@/helpers/header.js";

/**
 * Card/board accessibility (U-04, TASK-177.15) in a real browser.
 *
 * The unit suite runs axe with `color-contrast` disabled (jsdom cannot paint)
 * and checks the token pairs arithmetically. This spec is the other half: axe
 * with colour contrast enabled, in light and dark, at phone, tablet and
 * desktop widths, across every board projection and the settings dialog.
 */

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve("axe-core"), "utf8");

type AxeNode = {
  target: Array<string | string[]>;
  html?: string;
};

type AxeResult = {
  id: string;
  nodes: AxeNode[];
};

type AxeResults = {
  violations: AxeResult[];
  incomplete: AxeResult[];
};

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8//8/AwAFAgEAmmHRGwAAAABJRU5ErkJggg==",
  "base64",
);

async function axeIssues(page: Page, context?: string) {
  // Evaluate the source through the DevTools protocol rather than injecting a
  // <script>: the app's CSP only allows same-origin scripts, while CDP
  // evaluation is not subject to it.
  await page.evaluate(axeSource as unknown as () => void);
  return page.evaluate(
    async ({ selector }) => {
      const axe = (
        window as unknown as {
          axe: {
            run: (
              context: Document | Element,
              options: unknown,
            ) => Promise<AxeResults>;
          };
        }
      ).axe;
      const target = selector ? document.querySelector(selector) : document;
      if (!target) throw new Error(`axe context not found: ${selector}`);
      const results = await axe.run(target, {
        rules: { "color-contrast": { enabled: true } },
      });
      const format = (result: AxeResult) =>
        `${result.id}: ${result.nodes
          .map((node) => {
            const nodeSelector = node.target[0];
            const element =
              typeof nodeSelector === "string"
                ? document.querySelector(nodeSelector)
                : null;
            return `${node.target.join(" ")} :: aria-label="${element?.getAttribute("aria-label") ?? ""}" text="${element?.textContent?.trim() ?? ""}" html="${node.html ?? ""}"`;
          })
          .join(", ")}`;
      const relevantIncomplete = results.incomplete
        .filter((result) =>
          ["color-contrast", "label-content-name-mismatch"].includes(result.id),
        )
        .map((result) => ({
          ...result,
          nodes: result.nodes.filter((node) => {
            const nodeSelector = node.target[0];
            const element =
              typeof nodeSelector === "string"
                ? document.querySelector(nodeSelector)
                : null;
            // Two decorative surfaces are not resolvable by axe:
            // - the glass header composites `bg-card/80` over the board
            //   background, so the paint colour is unknown to axe; its text
            //   uses the foreground/muted tokens checked against every
            //   surface by theme-contrast.test.ts;
            // - avatar initials are a name-bearing `role="img"` tile, not
            //   content text (the full user label is the accessible name).
            // Only punctuation (e.g. the table's "—" empty marker) has no
            // label to compare, so axe's incomplete is not actionable there.
            const visible = element?.textContent?.trim() ?? "";
            const hasWords = /[\p{L}\p{N}]/u.test(visible);
            return !(
              element?.closest("header") ||
              element?.closest('[data-testid="user-avatar"]') ||
              !hasWords
            );
          }),
        }))
        .filter((result) => result.nodes.length > 0);
      return [
        ...results.violations.map(format),
        ...relevantIncomplete.map((result) => `incomplete ${format(result)}`),
      ];
    },
    { selector: context },
  );
}

async function expectNoAxeIssues(page: Page, context?: string) {
  expect(await axeIssues(page, context)).toEqual([]);
}

async function setTheme(page: Page, theme: "light" | "dark") {
  // Axe must measure the settled surface, not an entry animation with a
  // transient opacity. The app honours the media query for every animation.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate((value) => {
    localStorage.setItem("janosik-theme", value);
  }, theme);
  await page.reload();
  await expect(page.locator("html")).toHaveClass(new RegExp(theme));
}

async function seedBoard(board: BoardFixture) {
  const todo = await board.column("Todo");
  const cardId = await board.card(todo, "A11y card");
  const labelId = await board.label("Yellow", "yellow");
  await board.command({ type: "SET_CARD_LABEL", cardId, labelId, on: true });
  await board.command({
    type: "UPDATE_CARD",
    cardId,
    description: "A unique accessibility description.",
  });
  await board.command({ type: "SET_CARD_PRIORITY", cardId, priority: "high" });

  const checklistId = randomUUID();
  await board.command({
    type: "ADD_CHECKLIST",
    cardId,
    newChecklistId: checklistId,
    title: "Launch checklist",
  });
  await board.command({
    type: "ADD_CHECKLIST_ITEM",
    cardId,
    checklistId,
    newItemId: randomUUID(),
    text: "Write the docs",
  });
  await board.command({
    type: "ADD_CHECKLIST_ITEM",
    cardId,
    checklistId,
    newItemId: randomUUID(),
    text: "Ship the release",
  });

  // Completed checklist state: the card-front badge switches to the success
  // tint when every item is done.
  const completed = await board.card(todo, "Completed card");
  const completedChecklist = randomUUID();
  await board.command({
    type: "ADD_CHECKLIST",
    cardId: completed,
    newChecklistId: completedChecklist,
    title: "Completed checklist",
  });
  for (const text of ["First done item", "Second done item"]) {
    const itemId = randomUUID();
    await board.command({
      type: "ADD_CHECKLIST_ITEM",
      cardId: completed,
      checklistId: completedChecklist,
      newItemId: itemId,
      text,
    });
    await board.command({
      type: "SET_CHECKLIST_ITEM_DONE",
      cardId: completed,
      checklistId: completedChecklist,
      itemId,
      done: true,
    });
  }

  // Due-date states: overdue, soon (<24 h) and later each have a text badge.
  const now = Date.now();
  const dueCards: Array<[string, number]> = [
    ["Overdue card", now - 3_600_000],
    ["Due soon card", now + 2 * 3_600_000],
    ["Due later card", now + 7 * 86_400_000],
  ];
  for (const [title, dueDate] of dueCards) {
    const dueCard = await board.card(todo, title);
    await board.command({
      type: "SET_CARD_DUE_DATE",
      cardId: dueCard,
      dueDate,
    });
  }

  // WIP state: a column above its limit paints the warning/danger badge.
  const doing = await board.column("Doing");
  await board.card(doing, "WIP one");
  await board.card(doing, "WIP two");
  await board.command({
    type: "SET_COLUMN_WIP_LIMIT",
    columnId: doing,
    wipLimit: 1,
  });

  return { todo, cardId };
}

/** Every projection plus the filter popover; each must be axe-clean. */
async function expectViewsClean(page: Page) {
  await page.getByRole("button", { name: "Board", exact: true }).click();

  await page.getByRole("button", { name: /^Filters(?: \d+)?$/ }).click();
  await page.getByRole("radio", { name: "All", exact: true }).click();
  await expect(page.getByRole("radio", { name: "All" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expectNoAxeIssues(page);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await expect(page.getByTestId("calendar-grid")).toBeVisible();
  await expectNoAxeIssues(page);
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await expectNoAxeIssues(page);

  await page.getByRole("button", { name: "Table", exact: true }).click();
  await expect(page.getByTestId("table-scroll")).toBeVisible();
  await expectNoAxeIssues(page);

  await page.getByRole("button", { name: "Watch", exact: true }).click();
  await expect(page.getByTestId("watch-view")).toBeVisible();
  await expectNoAxeIssues(page);
}

test.describe("card a11y", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("board page has no axe violations in light and dark", async ({
    page,
    board,
  }) => {
    await seedBoard(board);
    await board.open(page);
    await setTheme(page, "light");
    await expect(page.getByTestId("board-title")).toBeVisible();

    // One page heading, one main landmark and no li outside a list.
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator("main")).toHaveCount(1);
    const strayListItems = await page.evaluate(
      () =>
        [...document.querySelectorAll("li")].filter(
          (item) => !item.parentElement?.matches("ul, ol"),
        ).length,
    );
    expect(strayListItems).toBe(0);

    await expectNoAxeIssues(page);
    await setTheme(page, "dark");
    await expect(page.getByTestId("board-title")).toBeVisible();
    await expectNoAxeIssues(page);
  });

  test("card dialog has no axe violations in light and dark", async ({
    page,
    board,
  }) => {
    await seedBoard(board);
    await board.open(page);
    await setTheme(page, "light");
    await page.getByText("A11y card").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByTestId("comment-kind")).toBeVisible();

    await expectNoAxeIssues(page, '[role="dialog"]');
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await setTheme(page, "dark");
    await page.getByText("A11y card").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByTestId("comment-kind")).toBeVisible();
    await expectNoAxeIssues(page, '[role="dialog"]');
  });

  test("description match, calendar, table and watch are axe-clean", async ({
    page,
    board,
  }) => {
    await seedBoard(board);
    await board.open(page);
    await setTheme(page, "light");

    // A description-only match paints the highlighted description badge
    // (`CardItem` line 533) in addition to the active-filter chip.
    await page
      .getByRole("textbox", { name: "Search cards" })
      .fill("unique accessibility description");
    await expect(page.getByTestId("card-description-badge")).toHaveAttribute(
      "data-highlight",
      "description",
    );
    await expectNoAxeIssues(page);
    await page.getByRole("textbox", { name: "Search cards" }).fill("");

    await expectViewsClean(page);
    await setTheme(page, "dark");
    await expectViewsClean(page);
  });

  test("board settings keeps one main and no axe violations", async ({
    page,
    board,
  }) => {
    await seedBoard(board);
    await board.open(page);
    await setTheme(page, "light");

    const settings = await openBoardSettings(page);
    await expect(page.locator("main")).toHaveCount(1);
    await expectNoAxeIssues(page, '[role="dialog"]');
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
  });

  test("checklist toggle and progressbar are named", async ({
    page,
    board,
  }) => {
    await seedBoard(board);
    await board.open(page);
    await setTheme(page, "light");
    await page.getByText("A11y card").click();

    const release = page.getByRole("button", {
      name: "Toggle Ship the release",
    });
    await expect(release).toHaveAttribute("aria-pressed", "false");
    await expect(
      page.getByRole("button", { name: "Toggle Write the docs" }),
    ).toHaveAttribute("aria-pressed", "false");
    await release.click();
    await expect(release).toHaveAttribute("aria-pressed", "true");

    const progress = page.getByRole("progressbar", {
      name: "Launch checklist progress",
    });
    await expect(progress).toHaveAttribute("aria-valuenow", "1");
    await expect(progress).toHaveAttribute("aria-valuemax", "2");
    await expect(progress).toHaveAttribute("aria-valuetext", "1 of 2 done");
  });

  test("keyboard open then Escape returns focus to the card", async ({
    page,
    board,
  }) => {
    await seedBoard(board);
    await board.open(page);
    await setTheme(page, "light");

    const card = page.getByRole("group", { name: "A11y card" });
    await card.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(card).toBeFocused();
  });
});

test.describe("card a11y at 1024 px", () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test("board and dialog keep one main and no axe violations", async ({
    page,
    board,
  }) => {
    await seedBoard(board);
    await board.open(page);
    await setTheme(page, "light");
    await expect(page.getByTestId("board-main")).toBeVisible();
    await expect(page.getByRole("main")).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expectNoAxeIssues(page);

    await page.getByText("A11y card").click();
    await expect(page.getByTestId("card-dialog")).toBeVisible();
    await expect(page.getByRole("main")).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expectNoAxeIssues(page, '[data-testid="card-dialog"]');
  });
});

test.describe("card a11y at 390 px", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("board and dialog keep one main and no axe violations", async ({
    page,
    board,
  }) => {
    await seedBoard(board);
    await board.open(page);
    await setTheme(page, "light");
    await expect(page.getByTestId("board-title")).toBeVisible();
    await expect(page.getByText("A11y card")).toBeVisible();
    await expect(page.locator("main")).toHaveCount(1);
    await expectNoAxeIssues(page);

    await page.getByText("A11y card").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.locator("main")).toHaveCount(1);
    await expectNoAxeIssues(page, '[role="dialog"]');
  });
});

test("card actions return focus after cancelling deletion and restoring from archive", async ({
  page,
  board,
}) => {
  const column = await board.column("Original column");
  await board.card(column, "Focus after card actions");
  await board.open(page);
  await page
    .getByTestId("card-title")
    .filter({ hasText: "Focus after card actions" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Card details" });
  const actions = dialog.getByRole("button", { name: "Card actions" });
  await actions.click();
  await page.getByRole("menuitem", { name: "Delete card" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete this card?" });
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(actions).toBeFocused();
  await page.keyboard.press("Tab");
  await expect
    .poll(() =>
      dialog.evaluate((surface) => surface.contains(document.activeElement)),
    )
    .toBe(true);

  await actions.click();
  await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
  await dialog.getByRole("button", { name: "Send back to board" }).click();
  await page.getByRole("menuitem", { name: "Original column" }).click();
  await expect(
    dialog.getByRole("button", { name: "Original column" }),
  ).toBeFocused();
});

test("Tab and Shift+Tab leave the empty description editor", async ({
  page,
  board,
}) => {
  const column = await board.column("Planned");
  await board.card(column, "Keyboard description");
  await board.open(page);
  await page
    .getByTestId("card-title")
    .filter({ hasText: "Keyboard description" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Card details" });
  const editor = dialog
    .locator(".janosik-md-content[contenteditable=true]")
    .first();
  for (const key of ["Tab", "Shift+Tab"]) {
    await editor.focus();
    await expect(editor).toBeFocused();
    await page.keyboard.press(key);
    await expect(editor).not.toBeFocused();
    await expect
      .poll(() =>
        dialog.evaluate((surface) => surface.contains(document.activeElement)),
      )
      .toBe(true);
  }
});

test("Control+A replaces only the focused code block", async ({
  page,
  board,
}) => {
  const column = await board.column("Planned");
  const cardId = await board.card(column, "Keyboard code");
  await board.command({
    type: "UPDATE_CARD",
    cardId,
    description: "Before code\n\n```js\nconst before = 1;\n```\n\nAfter code",
  });
  await board.open(page);
  await page
    .getByTestId("card-title")
    .filter({ hasText: "Keyboard code" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Card details" });
  const code = dialog.getByRole("textbox", { name: "Code block (js)" });
  await code.focus();
  await code.press("Control+End");
  await code.press("Control+a");
  await page.keyboard.insertText("const after = 2;");
  await expect(code).toHaveValue("const after = 2;");
  await expect(dialog.getByText("Before code", { exact: true })).toBeVisible();
  await expect(dialog.getByText("After code", { exact: true })).toBeVisible();
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes(`/boards/${board.id}/commands`) &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  expect((await saved).status()).toBe(200);
  await page.reload();
  await page
    .getByTestId("card-title")
    .filter({ hasText: "Keyboard code" })
    .click();
  await expect(code).toHaveValue("const after = 2;");
});

test.describe("attachment preview at 390 px", () => {
  // A short viewport guarantees the preview + metadata overflow even for a
  // 1 px image, so keyboard scrolling is exercised.
  test.use({ viewport: { width: 390, height: 400 }, hasTouch: true });

  test("scrollport is keyboard-focusable, scrolls and has no axe issues", async ({
    page,
    board,
  }) => {
    const column = await board.column("Files");
    const cardId = await board.card(column, "Preview scroll");
    const uploaded = await board.api.post(
      `/api/v1/cards/${cardId}/attachments`,
      {
        multipart: {
          file: { name: "pixel.png", mimeType: "image/png", buffer: PNG },
        },
      },
    );
    expect(uploaded.status(), await uploaded.text()).toBe(201);

    await board.open(page);
    await page
      .getByTestId("card-title")
      .filter({ hasText: "Preview scroll" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Card details" });
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("card-attachment-open").click();

    const panel = page.getByTestId("attachment-panel");
    await expect(panel).toBeVisible();
    const scroll = panel.locator('[data-workspace-scroll="self"]');
    await expect(scroll).toBeFocused();
    await expect(panel.getByRole("img", { name: "pixel.png" })).toBeVisible();
    await expect
      .poll(() =>
        scroll.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(0);
    await page.keyboard.press("PageDown");
    await expect
      .poll(() => scroll.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await expect(scroll).toBeFocused();
    await page.keyboard.press("PageUp");
    await expect
      .poll(() => scroll.evaluate((element) => element.scrollTop))
      .toBe(0);
    await expectNoAxeIssues(page, '[data-testid="attachment-panel"]');
  });
});

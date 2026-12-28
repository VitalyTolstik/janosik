import { test, expect } from "@/fixtures/board.js";
import { getBoard } from "@/helpers/boards.js";
import { cardByTitle, resetFilters, search } from "@/helpers/filters.js";
import { openTable, openView, tableRow } from "@/helpers/views.js";

test("create and rename a card in the table and retain it in other views", async ({
  page,
  board,
}) => {
  await board.column("Todo");
  await board.open(page);
  await openTable(page);
  await page.getByTestId("table-add-card").click();
  const composer = page.getByTestId("table-composer-input");
  await composer.fill("Table task");
  await composer.press("Enter");
  await page.keyboard.press("Escape");
  const row = tableRow(page, "Table task");
  await expect(row).toBeVisible();
  await row.getByText("Table task", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await dialog
    .getByRole("textbox", { name: "Title" })
    .fill("Renamed table task");
  await dialog
    .getByRole("button", { name: "Close", exact: true })
    .first()
    .click();
  await expect(tableRow(page, "Renamed table task")).toBeVisible();
  await openView(page, "Board");
  await expect(
    page.getByTestId("card-title").filter({ hasText: "Renamed table task" }),
  ).toBeVisible();
  await page.reload();
  await openTable(page);
  await expect(tableRow(page, "Renamed table task")).toBeVisible();
});

test("sets and removes a due date inline and reflects it in the board", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const cardId = await board.card(todo, "Inline due");
  await board.open(page);
  await openTable(page);
  const row = tableRow(page, "Inline due");
  const dayLabel = await page.evaluate(() => new Date().toLocaleDateString());

  await row.getByTestId("table-due-cell").click();
  await page.locator(`button[data-day="${dayLabel}"]`).click();
  await expect(row.getByTestId("card-due-badge")).toBeVisible();
  await expect
    .poll(
      async () => (await getBoard(board.api, board.id)).cards[cardId]?.dueDate,
    )
    .toBeDefined();
  let due = new Date(
    (await getBoard(board.api, board.id)).cards[cardId]?.dueDate as number,
  );
  const today = new Date();
  expect([
    due.getFullYear(),
    due.getMonth(),
    due.getDate(),
    due.getHours(),
    due.getMinutes(),
  ]).toEqual([today.getFullYear(), today.getMonth(), today.getDate(), 12, 0]);

  // Picking a day keeps the popover open; remove right away, then close it.
  await page.getByTestId("due-date-remove").click();
  await expect(row.getByTestId("card-due-badge")).toHaveCount(0);
  await expect
    .poll(
      async () => (await getBoard(board.api, board.id)).cards[cardId]?.dueDate,
    )
    .toBeUndefined();
  await page.keyboard.press("Escape");

  await row.getByTestId("table-due-cell").click();
  await page.locator(`button[data-day="${dayLabel}"]`).click();
  await expect(row.getByTestId("card-due-badge")).toBeVisible();
  await page.keyboard.press("Escape");

  await openView(page, "Board");
  await expect(
    cardByTitle(page, "Inline due").getByTestId("card-due-badge"),
  ).toBeVisible();
  await page.reload();
  await openTable(page);
  await expect(row.getByTestId("card-due-badge")).toBeVisible();
  due = new Date(
    (await getBoard(board.api, board.id)).cards[cardId]?.dueDate as number,
  );
  expect(due.getDate()).toBe(today.getDate());
});

test("edits a title, labels and column inline", async ({ page, board }) => {
  const todo = await board.column("Todo");
  const doing = await board.column("Doing");
  const bug = await board.label("Bug", "red");
  const cardId = await board.card(todo, "Old inline title");
  await board.open(page);
  await openTable(page);
  const row = tableRow(page, "Old inline title");

  await row.getByText("Old inline title", { exact: true }).dblclick();
  const titleInput = page.getByTestId("table-title-input");
  await titleInput.fill("Renamed inline");
  await titleInput.press("Enter");
  const renamed = tableRow(page, "Renamed inline");
  await expect(
    renamed.getByText("Renamed inline", { exact: true }),
  ).toBeVisible();

  await renamed.getByTestId("table-labels-cell").click();
  await page.getByRole("button", { name: "Bug", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(renamed.getByText("Bug", { exact: true })).toBeVisible();

  await renamed.getByTestId("table-column-cell").click();
  await page.getByRole("menuitem", { name: "Doing", exact: true }).click();
  await expect(renamed.getByTestId("table-column-cell")).toHaveText("Doing");

  await expect
    .poll(async () =>
      (await getBoard(board.api, board.id)).columns
        .find((column) => column.id === doing)
        ?.cardIds.includes(cardId),
    )
    .toBe(true);
  const committed = await getBoard(board.api, board.id);
  expect(committed.cards[cardId]?.title).toBe("Renamed inline");
  expect(committed.cards[cardId]?.labelIds).toContain(bug);
  expect(
    committed.columns.find((column) => column.id === doing)?.cardIds,
  ).toContain(cardId);
  expect(
    committed.columns.find((column) => column.id === todo)?.cardIds,
  ).not.toContain(cardId);

  await openView(page, "Board");
  const doingSection = page
    .locator("section")
    .filter({ has: page.getByRole("group", { name: "Doing", exact: true }) });
  await expect(doingSection.getByTestId("card-title")).toHaveText(
    "Renamed inline",
  );
  await expect(
    cardByTitle(page, "Renamed inline").getByText("Bug", { exact: true }),
  ).toBeVisible();
  await page.reload();
  await openTable(page);
  await expect(tableRow(page, "Renamed inline")).toContainText("Bug");
});

test("sorts by every header asc, desc and back to board order", async ({
  page,
  board,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "janosik-table-columns",
      JSON.stringify(["priority", "assignee", "createdAt"]),
    );
  });
  const backlog = await board.column("Backlog");
  const doing = await board.column("Doing");
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;

  const alpha = await board.card(doing, "Alpha");
  const bravo = await board.card(backlog, "Bravo");
  const charlie = await board.card(doing, "Charlie");
  await board.card(backlog, "Delta");
  for (const [cardId, offset] of [
    [alpha, day],
    [bravo, 2 * day],
    [charlie, 3 * day],
  ] as const) {
    await board.command({
      type: "SET_CARD_DUE_DATE",
      cardId,
      dueDate: now + offset,
    });
  }
  for (const [cardId, priority] of [
    [alpha, "low"],
    [bravo, "high"],
    [charlie, "medium"],
  ] as const) {
    await board.command({ type: "SET_CARD_PRIORITY", cardId, priority });
  }
  // Delta has no priority/due/assignee: it exercises the "unset = medium"
  // and "undated last" rules.
  for (const cardId of [alpha, bravo]) {
    await board.command({
      type: "SET_CARD_ASSIGN",
      cardId,
      assigneeId: board.userId,
    });
  }

  await board.open(page);
  await openTable(page);
  const boardOrder = ["Bravo", "Delta", "Alpha", "Charlie"];
  const titles = () =>
    page
      .getByTestId("table-row")
      .getByTestId("card-reference-title")
      .allTextContents();
  const header = (key: string) =>
    page.locator("th", { has: page.getByTestId(`table-sort-${key}`) });

  await expect.poll(titles).toEqual(boardOrder);

  const expectations: [string, string[], string[]][] = [
    [
      "title",
      ["Alpha", "Bravo", "Charlie", "Delta"],
      ["Delta", "Charlie", "Bravo", "Alpha"],
    ],
    [
      "column",
      ["Bravo", "Delta", "Alpha", "Charlie"],
      ["Alpha", "Charlie", "Bravo", "Delta"],
    ],
    [
      "due",
      ["Alpha", "Bravo", "Charlie", "Delta"],
      ["Charlie", "Bravo", "Alpha", "Delta"],
    ],
    [
      "priority",
      ["Bravo", "Delta", "Charlie", "Alpha"],
      ["Alpha", "Delta", "Charlie", "Bravo"],
    ],
    [
      "assignee",
      ["Bravo", "Alpha", "Delta", "Charlie"],
      ["Bravo", "Alpha", "Delta", "Charlie"],
    ],
  ];

  for (const [key, ascending, descending] of expectations) {
    const button = page.getByTestId(`table-sort-${key}`);
    await button.click();
    await expect(header(key)).toHaveAttribute("aria-sort", "ascending");
    await expect.poll(titles).toEqual(ascending);
    await button.click();
    await expect(header(key)).toHaveAttribute("aria-sort", "descending");
    await expect.poll(titles).toEqual(descending);
    await button.click();
    await expect(header(key)).toHaveAttribute("aria-sort", "none");
    await expect.poll(titles).toEqual(boardOrder);
  }

  // Creation date is timestampless in assertions: compare asc and desc with
  // each other, then confirm the third click returns the stored board order.
  const created = page.getByTestId("table-sort-createdAt");
  await created.click();
  await expect(header("createdAt")).toHaveAttribute("aria-sort", "ascending");
  const createdAsc = await titles();
  await created.click();
  await expect(header("createdAt")).toHaveAttribute("aria-sort", "descending");
  await expect.poll(titles).toEqual([...createdAsc].reverse());
  await created.click();
  await expect(header("createdAt")).toHaveAttribute("aria-sort", "none");
  await expect.poll(titles).toEqual(boardOrder);
});

test("shows optional columns and remembers the choice", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const cardId = await board.card(todo, "Detailed card");
  await board.command({
    type: "UPDATE_CARD",
    cardId,
    description: "Has a description",
  });
  await board.open(page);
  await openTable(page);

  await page.getByTestId("table-columns-settings").click();
  await page.getByRole("menuitemcheckbox", { name: "Priority" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Description" }).click();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("columnheader", { name: "Priority", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("columnheader", { name: "Description", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("table-priority")).toBeVisible();
  await expect(page.getByTestId("table-description")).toBeVisible();

  await page.reload();
  await openTable(page);
  await expect(
    page.getByRole("columnheader", { name: "Priority", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("columnheader", { name: "Description", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("columnheader", { name: "Assignee", exact: true }),
  ).toBeVisible();

  await page.getByTestId("table-columns-settings").click();
  await page.getByRole("menuitemcheckbox", { name: "Assignee" }).click();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("columnheader", { name: "Assignee", exact: true }),
  ).toHaveCount(0);

  await page.reload();
  await openTable(page);
  await expect(
    page.getByRole("columnheader", { name: "Assignee", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("columnheader", { name: "Priority", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("columnheader", { name: "Description", exact: true }),
  ).toBeVisible();
});

test("shows the filtered empty state", async ({ page, board }) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Visible card");
  await board.open(page);
  await search(page, "no-such-card");
  await openTable(page);

  await expect(
    page.getByText("No cards match the filter", { exact: true }),
  ).toHaveCount(1);
  await expect(page.getByTestId("table-row")).toHaveCount(0);

  await resetFilters(page);

  await expect(page.getByTestId("table-row")).toHaveCount(1);
  await expect(tableRow(page, "Visible card")).toBeVisible();
});

test.describe("Tablet deadlines", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    timezoneId: "UTC",
    reducedMotion: "reduce",
    viewport: { width: 768, height: 1024 },
  });
  for (const lang of ["en", "ru"]) {
    test(`shows the full date and time between adjacent actions (${lang})`, async ({
      board,
      page,
    }) => {
      const columnId = await board.column("Todo");
      const cardId = await board.card(columnId, "Tablet deadline");
      const labelId = await board.label("Design", "blue");
      await board.command({
        type: "SET_CARD_LABEL",
        cardId,
        labelId,
        on: true,
      });
      await board.command({
        type: "SET_CARD_DUE_DATE",
        cardId,
        dueDate: Date.UTC(2030, 11, 19, 23, 45),
      });
      await board.open(page);
      if (lang === "ru") await page.goto(new URL("?lng=ru", page.url()).href);
      await page.getByTestId("view-table").tap();
      const row = tableRow(page, "Tablet deadline");
      const cell = row.getByTestId("table-due-cell");
      const badge = cell.getByTestId("card-due-badge");
      await expect(badge).toHaveText(
        lang === "ru" ? /19 дек\.? · 23:45/ : /Dec 19 · 11:45\s?PM/,
      );
      await page.evaluate(() => document.fonts.ready);
      for (const width of [
        639, 640, 720, 767, 768, 800, 860, 861, 1023, 1024,
      ]) {
        await test.step(`${width} px`, async () => {
          await page.setViewportSize({ width, height: 1024 });
          for (const element of [cell, badge]) {
            const overflow = await element.evaluate((el) =>
              Math.max(
                el.scrollWidth - el.clientWidth,
                el.scrollHeight - el.clientHeight,
              ),
            );
            expect(overflow).toBeLessThanOrEqual(1);
          }
          const [move, due, labels] = await Promise.all([
            row.getByTestId("table-column-cell").boundingBox(),
            cell.boundingBox(),
            row.getByTestId("table-labels-cell").boundingBox(),
          ]);
          if (!move || !due) throw new Error("Missing column or deadline");
          expect(move.x + move.width).toBeLessThanOrEqual(due.x);
          if (width >= 640) {
            expect(labels).not.toBeNull();
            expect(due.x + due.width).toBeLessThanOrEqual(labels!.x);
          }
        });
      }
    });
  }
});

test("keeps the title readable at 768 with a long assignee e-mail", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const cardId = await board.card(
    todo,
    "A title that must stay readable on a portrait tablet",
  );
  await board.command({
    type: "SET_CARD_ASSIGN",
    cardId,
    assigneeId: board.userId,
  });
  const labelId = await board.label("Design", "blue");
  await board.command({
    type: "SET_CARD_LABEL",
    cardId,
    labelId,
    on: true,
  });
  await page.setViewportSize({ width: 768, height: 1024 });
  await board.open(page);
  await openTable(page);

  const row = tableRow(
    page,
    "A title that must stay readable on a portrait tablet",
  );
  await expect(row).toBeVisible();

  // Labels stay in the tablet projection, and this width offers priority
  // among the columns that fit.
  await expect(
    page.getByRole("columnheader", { name: "Labels", exact: true }),
  ).toBeVisible();
  await expect(row.getByTestId("table-labels-cell")).toContainText("Design");
  await expect(page.getByTestId("table-columns-settings")).toBeVisible();

  // The title is the dominant column again: the long fixture e-mail is
  // truncated inside its bounded assignee cell instead of widening it
  // (QA-06).
  const titleBox = await row.getByTestId("table-title-cell").boundingBox();
  const assigneeBox = await row.getByTestId("table-assignee").boundingBox();
  expect(titleBox).not.toBeNull();
  expect(assigneeBox).not.toBeNull();
  expect(titleBox!.width).toBeGreaterThan(180);
  expect(assigneeBox!.width).toBeLessThan(200);
  const assigneeName = row
    .getByTestId("table-assignee")
    .getByTitle(board.email, { exact: true });
  await expect(assigneeName).toHaveText(board.email);
  await expect(assigneeName).toHaveAttribute("title", board.email);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(768);
});

test("sorts by priority in both directions at 768 pixels", async ({
  page,
  board,
}) => {
  const column = await board.column("Todo");
  const low = await board.card(column, "Low task");
  const high = await board.card(column, "High task");
  await board.command({
    type: "SET_CARD_PRIORITY",
    cardId: low,
    priority: "low",
  });
  await board.command({
    type: "SET_CARD_PRIORITY",
    cardId: high,
    priority: "high",
  });
  await page.setViewportSize({ width: 768, height: 900 });
  await board.open(page);
  await openTable(page);
  await page.getByTestId("table-columns-settings").click();
  const setting = page.getByRole("menuitemcheckbox", {
    name: "Priority",
    exact: true,
  });
  if ((await setting.getAttribute("aria-checked")) !== "true")
    await setting.click();
  await page.keyboard.press("Escape");

  const sort = page.getByTestId("table-sort-priority");
  const header = page.locator("th").filter({ has: sort });
  const titles = page
    .getByTestId("table-row")
    .getByTestId("card-reference-title");
  await sort.click();
  await expect(header).toHaveAttribute("aria-sort", "ascending");
  await expect(titles).toHaveText(["High task", "Low task"]);
  await sort.click();
  await expect(header).toHaveAttribute("aria-sort", "descending");
  await expect(titles).toHaveText(["Low task", "High task"]);
});

test("keeps the title column when every optional column is enabled", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Every optional column still leaves a readable title");
  await page.setViewportSize({ width: 1280, height: 900 });
  await board.open(page);
  await openTable(page);

  await page.getByTestId("table-columns-settings").click();
  for (const name of [
    "Priority",
    "Assignee",
    "Checklists",
    "Description",
    "Created",
    "Updated",
    "Activity",
  ]) {
    const item = page.getByRole("menuitemcheckbox", { name, exact: true });
    if ((await item.getAttribute("aria-checked")) !== "true") {
      await item.click();
    }
  }
  await page.keyboard.press("Escape");

  for (const width of [1280, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const title = tableRow(
      page,
      "Every optional column still leaves a readable title",
    ).getByTestId("table-title-cell");
    const box = await title.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(180);
    const metrics = await page.getByTestId("table-scroll").evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    // The fixed columns may exceed the viewport; the table scrolls, but the
    // title keeps its explicit width instead of collapsing to zero.
    expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
});

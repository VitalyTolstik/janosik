import { test, expect } from "@/fixtures/board.js";
import { openCardArchive } from "@/helpers/header.js";

test("removes an archived card from the archive", async ({ page, board }) => {
  const column = await board.column("Archive");
  const cardId = await board.card(column, "Delete forever");
  await board.command({ type: "ARCHIVE_CARD", cardId });
  await page.setViewportSize({ width: 1440, height: 900 });
  await board.open(page);

  await openCardArchive(page);
  const row = page
    .getByTestId("archive-row")
    .filter({ hasText: "Delete forever" });
  await expect(row).toBeVisible();
  const search = page.getByTestId("archive-search");
  await search.fill("Delete forever");
  await row.getByTestId("archive-delete").click();
  await expect(row).toContainText("Delete?");
  const confirm = row.getByRole("button", { name: "Yes, delete" });
  const title = row.getByTestId("card-reference-title");
  await expect(title).toHaveText("Delete forever");
  await expect(title).toBeInViewport();
  expect((await confirm.boundingBox())!.y).toBeGreaterThan(
    (await title.boundingBox())!.y,
  );
  await confirm.click();
  await expect(row).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect
    .poll(async () => {
      const response = await board.api.get(`/api/v1/boards/${board.id}`);
      const aggregate = (await response.json()) as {
        cards: Record<string, unknown>;
      };
      return cardId in aggregate.cards;
    })
    .toBe(false);
  await expect(page.getByTestId("archive-list")).toContainText(
    "The archive is empty.",
  );

  await page.reload();
  await openCardArchive(page);
  await expect(
    page.getByTestId("archive-row").filter({ hasText: "Delete forever" }),
  ).toHaveCount(0);
  await expect(page.getByTestId("archive-list")).toContainText(
    "The archive is empty.",
  );

  const snapshot = await board.api.get(`/api/v1/boards/${board.id}`);
  expect(snapshot.ok()).toBeTruthy();
  const aggregate = (await snapshot.json()) as {
    cards: Record<string, { title: string }>;
  };
  expect(Object.keys(aggregate.cards)).not.toContain(cardId);
});

test("keeps the archive row and inline confirm usable at 768", async ({
  page,
  board,
}) => {
  const column = await board.column("Archive tablet");
  // The archive is newest-first and the tablet page holds 17 rows. Create and
  // archive the extras first so the target stays on page one.
  for (let index = 0; index < 20; index += 1) {
    const extra = await board.card(column, `Archive tablet extra ${index}`);
    await board.command({ type: "ARCHIVE_CARD", cardId: extra });
  }
  const cardId = await board.card(column, "Tablet archive row");
  await board.command({ type: "ARCHIVE_CARD", cardId });
  await page.setViewportSize({ width: 768, height: 1024 });
  await board.open(page);

  await openCardArchive(page);
  const row = page
    .getByTestId("archive-row")
    .filter({ hasText: "Tablet archive row" });
  await expect(row).toBeVisible();
  const trigger = row.getByTestId("archive-delete");
  const triggerBox = await trigger.boundingBox();
  expect(triggerBox).not.toBeNull();
  expect(triggerBox!.width).toBeGreaterThanOrEqual(44);
  expect(triggerBox!.height).toBeGreaterThanOrEqual(44);
  const selectAll = page.getByRole("checkbox", {
    name: "Select all matching cards",
  });
  const selectAllBox = await selectAll.boundingBox();
  expect(selectAllBox).not.toBeNull();
  expect(selectAllBox!.width).toBeGreaterThanOrEqual(44);
  expect(selectAllBox!.height).toBeGreaterThanOrEqual(44);

  await selectAll.click();
  const pagination = page.getByTestId("archive-pagination");
  await expect(pagination).toBeVisible();
  for (const control of [
    page.getByRole("button", { name: "Clear", exact: true }),
    page.getByRole("button", { name: "Restore selected" }),
    page.getByRole("button", { name: "Delete selected" }),
    pagination.getByRole("button", { name: "Previous page" }),
    pagination.getByRole("button", { name: "Next page" }),
  ]) {
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }

  await trigger.click();
  await expect(row).toContainText("Delete?");
  for (const button of [
    row.getByRole("button", { name: "Yes, delete" }),
    row.getByRole("button", { name: "Cancel", exact: true }),
  ]) {
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  const rowBox = await row.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(768);
  await row.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(row.getByTestId("archive-delete")).toBeFocused();
});

test("keeps the archive inline confirm readable at 390", async ({
  page,
  board,
}) => {
  const column = await board.column("Archive phone");
  const cardId = await board.card(column, "Phone archive row");
  await board.command({ type: "ARCHIVE_CARD", cardId });
  await page.setViewportSize({ width: 390, height: 844 });
  await board.open(page);

  await openCardArchive(page);
  const row = page
    .getByTestId("archive-row")
    .filter({ hasText: "Phone archive row" });
  await expect(row).toBeVisible();
  await row.getByTestId("archive-delete").click();
  await expect(row).toContainText("administrator can restore");
  const buttons = [
    row.getByRole("button", { name: "Yes, delete" }),
    row.getByRole("button", { name: "Cancel", exact: true }),
  ];
  for (const button of buttons) {
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
  const rowBox = await row.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(rowBox!.x).toBeGreaterThanOrEqual(0);
  expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(390);
  await expect(buttons[1]!).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(row.getByTestId("archive-delete")).toBeFocused();
});

for (const width of [390, 1440]) {
  test(`reveals archive bulk delete confirmation at ${width}px`, async ({
    page,
    board,
  }) => {
    const column = await board.column("Archive bulk delete");
    for (let index = 0; index < 8; index += 1) {
      const cardId = await board.card(column, `Bulk archive row ${index}`);
      await board.command({ type: "ARCHIVE_CARD", cardId });
    }
    await page.setViewportSize({ width, height: 600 });
    await board.open(page);

    const archive = await openCardArchive(page);
    await archive
      .getByRole("checkbox", {
        name: "Select all matching cards",
      })
      .click();
    const deleteSelected = archive.getByRole("button", {
      name: "Delete selected",
      exact: true,
    });
    await deleteSelected.click();
    const confirmation = archive.getByRole("group", {
      name: "Delete 8 selected cards from the archive?",
    });
    await expect(confirmation).toBeInViewport({ ratio: 1 });
    await expect(
      confirmation.getByRole("button", { name: "Cancel" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(confirmation).toHaveCount(0);
    await expect(deleteSelected).toBeFocused();
    await expect(
      archive.getByRole("checkbox", {
        name: "Select all matching cards",
      }),
    ).toBeChecked();
  });
}

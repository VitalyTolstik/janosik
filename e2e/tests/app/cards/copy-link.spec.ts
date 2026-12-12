import { test, expect } from "../../../fixtures/board.js";

test("copy a card link from its details and open it in another tab", async ({
  page,
  context,
  board,
}) => {
  const column = await board.column("Tasks");
  await board.card(column, "Linked task");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await board.open(page);
  await page
    .getByTestId("card-title")
    .filter({ hasText: "Linked task" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await dialog.getByTestId("card-copy-link").click();
  await expect(dialog.getByTestId("card-copy-link")).toHaveAccessibleName(
    "Card link copied",
  );
  await expect(
    dialog.getByTestId("card-copy-link").locator(".card-copy-success"),
  ).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const url = new URL(copied);
  expect(url.pathname).toContain(`/board/${board.id}`);
  const issueKey = await dialog
    .locator(".workspace-panel-header")
    .getByRole("heading")
    .textContent();
  expect(issueKey).toMatch(/^[A-Z0-9]+-[0-9]+$/);
  expect(url.searchParams.get("cardKey")).toBe(issueKey);

  await page.evaluate(() => navigator.clipboard.writeText("before menu copy"));
  await dialog.getByRole("button", { name: "Card actions" }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: /^Copy / })).toHaveText([
    "Copy card link",
  ]);
  await menu
    .getByRole("menuitem", { name: "Copy card link", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(copied);

  const newTab = await context.newPage();
  await newTab.goto(copied);
  await expect(
    newTab.getByRole("dialog", { name: "Card details" }),
  ).toBeVisible();
  await expect(newTab.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Linked task",
  );
});

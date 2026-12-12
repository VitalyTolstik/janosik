import { test, expect } from "@/fixtures/board.js";
import { cardOrder, columnSection } from "@/helpers/history.js";

test("keeps the composer open for rapid entry with multiline titles and labels", async ({
  page,
  board,
}) => {
  await board.column("Todo");
  await board.label("Bug");
  await board.open(page);
  const column = columnSection(page, "Todo");
  await column.locator("[data-composer-trigger]").click();
  const composer = column.locator('[name="card-composer"]');

  await composer.fill("Line one");
  await composer.press("Shift+Enter");
  await composer.pressSequentially("Line two");
  await column
    .getByTestId("composer-labels")
    .getByRole("button", { name: "Bug", exact: true })
    .click();
  await expect(
    column
      .getByTestId("composer-labels")
      .getByRole("button", { name: "Bug", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await composer.press("Enter");

  // Enter commits and clears, but the composer stays open for the next card.
  await expect(composer).toBeVisible();
  await expect(composer).toHaveValue("");
  await composer.fill("Second");
  await composer.press("Enter");
  await composer.fill("Third");
  await composer.press("Enter");
  await composer.press("Escape");
  await expect(composer).toHaveCount(0);

  const order = await cardOrder(page, "Todo");
  expect(order).toHaveLength(3);
  expect(order[0]).toContain("Line one");
  expect(order[0]).toContain("Line two");
  expect(order.slice(1)).toEqual(["Second", "Third"]);
  await expect(column.getByTestId("card-labels").first()).toContainText("Bug");
});

test("keeps the draft and the remaining labels when a label disappears in flight", async ({
  page,
  board,
}) => {
  await board.column("Todo");
  const stale = await board.label("To remove");
  const live = await board.label("Keep me", "blue");
  await board.open(page);
  const column = columnSection(page, "Todo");
  await column.locator("[data-composer-trigger]").click();
  const composer = column.locator('[name="card-composer"]');
  const label = (name: string) =>
    column
      .getByTestId("composer-labels")
      .getByRole("button", { name, exact: true });
  await composer.fill("Preserve my draft");
  await label("To remove").click();
  await label("Keep me").click();

  const requests: string[][] = [];
  const path = `/api/v1/boards/${board.id}/commands`;
  await page.route(`**${path}`, async (route) => {
    const { action } = route.request().postDataJSON();
    if (action.type === "ADD_CARD") {
      requests.push(action.labelIds);
      // The form already submitted its original selection. Commit the
      // deletion first to exercise the actual API response and sync rollback.
      if (requests.length === 1)
        await board.command({ type: "DELETE_LABEL", labelId: stale });
    }
    await route.continue();
  });
  const denied = page.waitForResponse(
    (r) => r.url().endsWith(path) && r.status() === 400,
  );
  await composer.press("Enter");
  await denied;
  await expect(
    page.getByText(/a selected label is no longer available/i).first(),
  ).toBeVisible();
  await expect(composer).toHaveValue("Preserve my draft");
  await expect(label("Keep me")).toHaveAttribute("aria-pressed", "true");
  await expect(column.getByTestId("card-title")).toHaveCount(0);

  await composer.press("Enter");
  await expect(composer).toHaveValue("");
  await expect(column.getByTestId("card-title")).toHaveText(
    "Preserve my draft",
  );
  expect(requests).toEqual([[stale, live], [live]]);
});

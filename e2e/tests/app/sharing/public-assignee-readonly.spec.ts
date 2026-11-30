import { test, expect, publicUrl } from "@/fixtures/sharing.js";

test.describe.configure({ timeout: 60_000 });

test("a public share never renders the empty assignee control", async ({
  page,
  sharing,
}) => {
  const share = await sharing.createShare("live");
  await page.goto(publicUrl(share.token));
  await expect(page.getByTestId("public-board-main")).toBeVisible();

  const tile = page.locator("article").filter({
    has: page.getByTestId("card-title").filter({ hasText: "Original card" }),
  });
  await expect(tile).toBeVisible();
  await expect(tile.getByTestId("card-empty-assignee")).toHaveCount(0);

  // The dialog on the public contour is a readout too: no picker trigger.
  await tile.getByTestId("card-title").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("card-empty-assignee")).toHaveCount(0);
  await expect(dialog.getByTestId("card-assignee-trigger")).toHaveCount(0);
});

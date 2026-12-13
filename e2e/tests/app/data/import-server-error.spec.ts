import { test, expect } from "@/fixtures/data.js";
import { chooseImportFile } from "@/helpers/data.js";

// Only this failure case depends on Playwright intercepting the import POST.
// Keep the worker enabled for the separate real-server import scenarios.
test.use({ serviceWorkers: "block" });

test("reports a server failure without a success toast", async ({
  page,
  board,
  data,
}) => {
  const importable = await data.importableBoard({
    columns: ["Todo"],
    cards: [{ column: "Todo", title: "Never lands" }],
  });
  let posts = 0;
  await page.route("**/api/v1/boards/import", async (route) => {
    posts += 1;
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ message: "Internal server error" }),
    });
  });

  await board.open(page);
  const before = (await data.listBoards()).map((entry) => entry.id);
  const [rejected] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/boards/import" &&
        response.request().method() === "POST",
    ),
    chooseImportFile(page, importable.file),
  ]);
  expect(rejected.status()).toBe(500);

  await expect(
    page.getByRole("status").filter({ hasText: "Import failed" }),
  ).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Board imported" }),
  ).toHaveCount(0);
  expect(posts).toBe(1);
  const after = (await data.listBoards()).map((entry) => entry.id);
  expect(after).toEqual(before);
});

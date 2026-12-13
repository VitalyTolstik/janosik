import { expect, test } from "@/fixtures/account.js";

test("Help keeps shortcuts and omits docs by default, even with a query override", async ({
  page,
  account,
}) => {
  await account.open(page);
  await page.evaluate(() =>
    history.replaceState(null, "", "?docsBaseUrl=https://other.example/"),
  );
  await page.getByTestId("help-trigger").click();
  await expect(page.getByTestId("help-shortcuts")).toBeVisible();
  await expect(page.getByTestId("help-docs")).toHaveCount(0);
  await page.getByTestId("help-shortcuts").press("Enter");
  await expect(page.getByTestId("shortcuts-table")).toBeVisible();
});

test("Help opens only the configured HTTPS path and sends no referrer", async ({
  page,
  context,
  account,
}) => {
  const requests: string[] = [];
  await context.route("https://example.org/**", async (route) => {
    requests.push(route.request().url());
    await route.fulfill({
      contentType: "text/html",
      body: "<title>Help</title>",
    });
  });
  await page.route("**/api/v1/auth/config", (route) =>
    route.fulfill({ json: { docsBaseUrl: "https://example.org/help" } }),
  );
  await account.open(page);
  await page.getByTestId("help-trigger").click();
  const link = page.getByTestId("help-docs");
  const target = "https://example.org/help/docs/";
  await expect(link).toHaveAttribute("href", target);
  expect(requests).toEqual([]);
  const [popup] = await Promise.all([
    page.waitForEvent("popup"),
    link.press("Enter"),
  ]);
  await expect(popup).toHaveURL(target);
  await expect(popup).toHaveTitle("Help");
  expect(await popup.evaluate(() => document.referrer)).toBe("");
  expect(await popup.evaluate(() => window.opener === null)).toBe(true);
  expect(requests).toEqual([target]);
});

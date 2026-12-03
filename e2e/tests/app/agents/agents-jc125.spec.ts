import { test, expect } from "@/fixtures/board.js";
import { appUrl } from "@/helpers/urls.js";

/**
 * JC-125: the refresh control keeps its right gutter in all three tabs, and a
 * hung `/runs` request leaves the skeleton for the existing retry state.
 */

test("keeps the agents refresh control inside the panel at every width", async ({
  page,
  board,
}) => {
  await board.open(page);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(new URL("agents", appUrl).href);
    await expect(page.getByTestId("agents-page")).toBeVisible();
    const panel = page.getByRole("complementary", { name: "All agents" });
    const panelBox = await panel.boundingBox();
    expect(panelBox).not.toBeNull();

    for (const section of ["attention", "sessions", "runs"] as const) {
      await page.getByTestId(`agents-section-${section}`).click();
      await expect(
        page.getByTestId(`agents-section-${section}`),
      ).toHaveAttribute("aria-selected", "true");
      const refresh = page.getByTestId("agents-refresh");
      await expect(refresh).toBeVisible();
      const box = await refresh.boundingBox();
      expect(box, `${width}:${section}`).not.toBeNull();
      const panelRight = panelBox!.x + panelBox!.width;
      expect(
        panelRight - (box!.x + box!.width),
        `${width}:${section} right gutter`,
      ).toBeGreaterThanOrEqual(8);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
        `${width}:${section} horizontal overflow`,
      ).toBe(true);
    }
  }
});

test("clears the runs skeleton when the first /runs request hangs", async ({
  page,
  board,
}) => {
  await board.open(page);
  await page.route(/\/api\/v1\/boards\/[^/]+\/runs(?:\?|$)/, async (route) => {
    // Longer than the client's 15s bounded request; the test asserts the
    // error/retry state before this fulfill is reached.
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "[]",
    });
  });

  await page.goto(new URL("agents?section=runs", appUrl).href);
  await expect(page.getByTestId("agents-page")).toBeVisible();
  await expect(page.getByTestId("agents-runs-loading")).toBeVisible();
  await expect(page.getByTestId("agents-runs-error")).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    page.getByTestId("agents-runs-error").getByRole("button", {
      name: "Retry",
    }),
  ).toBeVisible();
  await expect(page.getByTestId("agents-runs-loading")).toHaveCount(0);
});

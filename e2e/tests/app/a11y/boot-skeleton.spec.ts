import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { type Page } from "@playwright/test";

import { expect, test } from "@/fixtures/board.js";

/**
 * JC-023 boot surfaces in a real browser.
 *
 * The unit axe run cannot paint, so it disables `color-contrast`; this spec
 * keeps the production app and checks the boot skeleton and the offline boot
 * state with axe's real layout/paint pass in both themes.
 */

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve("axe-core"), "utf8");
const REFRESH_ROUTE = "**/api/v1/auth/refresh";

// The boot states are network behaviour, not PWA behaviour: keep the worker
// out of the route interception so a delayed/aborted refresh is deterministic.
test.use({ serviceWorkers: "block" });

async function axeViolations(page: Page, selector: string) {
  // Evaluate through the DevTools protocol: the app's CSP blocks an injected
  // <script>, while CDP evaluation is not subject to it.
  await page.evaluate(axeSource as unknown as () => void);
  return page.evaluate(
    async ({ targetSelector }) => {
      const axe = (
        window as unknown as {
          axe: {
            run: (
              context: Element,
              options: unknown,
            ) => Promise<{ violations: Array<{ id: string }> }>;
          };
        }
      ).axe;
      const target = document.querySelector(targetSelector);
      if (target === null)
        throw new Error(`axe target missing: ${targetSelector}`);
      const results = await axe.run(target, {
        rules: { "color-contrast": { enabled: true } },
      });
      return results.violations.map((violation) => violation.id);
    },
    { targetSelector: selector },
  );
}

for (const theme of ["dark", "light"] as const) {
  test(`boot skeleton and offline boot are axe clean (${theme})`, async ({
    page,
    board,
  }) => {
    await board.open(page);
    await page.evaluate(
      (nextTheme) => localStorage.setItem("janosik-theme", nextTheme),
      theme,
    );

    // The refresh cookie is still valid; hold the check so the skeleton stays
    // on screen long enough for the browser paint/axe pass.
    let releaseRefresh!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    await page.route(REFRESH_ROUTE, async (route) => {
      await held;
      await route.continue();
    });

    const reloading = page.reload({ waitUntil: "domcontentloaded" });
    const skeleton = page.getByTestId("app-boot-skeleton");
    await expect(skeleton).toBeVisible();
    await expect(skeleton).toHaveAttribute("data-variant", "app");
    await expect(page.getByTestId("app-boot-skeleton-region")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await expect(page.getByTestId("app-boot-splash")).toHaveCount(0);
    await expect(page.getByTestId("login-email")).toHaveCount(0);
    expect(
      await axeViolations(page, '[data-testid="app-boot-skeleton"]'),
    ).toEqual([]);

    releaseRefresh();
    await reloading;
    await expect(page.getByTestId("board-title")).toBeVisible({
      timeout: 15_000,
    });
    await page.unroute(REFRESH_ROUTE);

    // A transport failure is an offline state, not a fake sign-out.
    await page.route(REFRESH_ROUTE, (route) => route.abort("failed"));
    await page.reload({ waitUntil: "domcontentloaded" });
    const unavailable = page.getByTestId("app-boot-unavailable");
    await expect(unavailable).toBeVisible({ timeout: 15_000 });
    await expect(
      unavailable.getByRole("heading", { name: "Can't reach the server" }),
    ).toBeVisible();
    await expect(page.getByTestId("app-boot-retry")).toBeVisible();
    await expect(page.getByTestId("login-email")).toHaveCount(0);
    await expect(page.getByTestId("account-trigger")).toHaveCount(0);
    await expect(page.getByTestId("board-title")).toHaveCount(0);
    expect(
      await axeViolations(page, '[data-testid="app-boot-unavailable"]'),
    ).toEqual([]);
    await page.unroute(REFRESH_ROUTE);
  });
}

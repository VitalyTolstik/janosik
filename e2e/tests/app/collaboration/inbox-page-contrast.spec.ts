import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import type { Page } from "@playwright/test";

import { test, expect } from "@/fixtures/board.js";
import { appUrl } from "@/helpers/urls.js";

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve("axe-core"), "utf8");

const TABS = ["all", "mentions", "invitations", "approvals", "system"] as const;

async function colorViolations(page: Page): Promise<string[]> {
  await page.evaluate(axeSource as unknown as () => void);
  return page.evaluate(async () => {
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
    const target = document.querySelector('[data-testid="inbox-page"]');
    if (target === null) throw new Error("inbox page is not mounted");
    const results = await axe.run(target, {
      runOnly: { type: "rule", values: ["color-contrast"] },
    });
    return results.violations.map((violation) => violation.id);
  });
}

for (const locale of ["en", "ru"] as const) {
  test(`dark /inbox empty states and approval banner pass contrast (${locale})`, async ({
    page,
    board,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem("janosik-theme", "dark");
    });
    // Login/board helpers use English test ids; switch language after the
    // authenticated shell is up, then load the page with the handoff query.
    await board.open(page);
    const url = new URL("inbox", appUrl);
    if (locale === "ru") {
      await page.evaluate(() => localStorage.setItem("janosik-lang", "ru"));
      url.searchParams.set("lng", "ru");
    }
    await page.goto(url.href);
    await expect(page.getByTestId("inbox-page")).toBeVisible();
    await expect(
      page.getByRole("heading", {
        name: locale === "ru" ? "Входящие" : "Inbox",
      }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveClass(/dark/);

    for (const tab of TABS) {
      await page.getByTestId(`inbox-tab-${tab}`).click();
      await expect(page.getByTestId("inbox-empty")).toBeVisible();
      expect(await colorViolations(page), `${locale}:${tab}`).toEqual([]);
    }

    await page.getByTestId("inbox-tab-approvals").click();
    await expect(
      page.getByText(
        locale === "ru"
          ? "Решения по согласованиям принимаются в «Агентах»"
          : "Approval decisions happen in Agents",
      ),
    ).toBeVisible();
    expect(await colorViolations(page), `${locale}:approvals-banner`).toEqual(
      [],
    );
  });
}

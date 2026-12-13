import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import type { Page } from "@playwright/test";

import { test, expect } from "@/fixtures/board.js";
import { appUrl } from "@/helpers/urls.js";

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve("axe-core"), "utf8");

const TABS = ["all", "mentions", "invitations", "approvals", "system"] as const;

const EMPTY_TITLES = {
  en: {
    all: "You’re all caught up",
    mentions: "No mentions yet",
    invitations: "No pending invitations",
    approvals: "No approval updates",
    system: "Nothing here",
  },
  ru: {
    all: "Вы всё прочитали",
    mentions: "Упоминаний пока нет",
    invitations: "Ожидающих приглашений нет",
    approvals: "Обновлений по согласованиям нет",
    system: "Здесь пока пусто",
  },
} as const;

async function tabLabels(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[role="tab"]')].map((tab) => {
      const labels = [
        ...tab.querySelectorAll<HTMLElement>(
          '[data-testid^="inbox-tab-label-"]',
        ),
      ].filter((span) => span.offsetParent !== null);
      if (labels.length !== 1) {
        throw new Error(
          `expected one visible tab label, found ${labels.length}`,
        );
      }
      const label = labels[0];
      return {
        text: label.textContent?.trim() ?? "",
        scrollWidth: label.scrollWidth,
        clientWidth: label.clientWidth,
        tabScrollWidth: tab.scrollWidth,
        tabClientWidth: tab.clientWidth,
      };
    }),
  );
}

const TAB_LABELS = {
  en: ["All", "Tags / @", "Access", "Changes", "System"],
  ru: ["Все", "Теги / @", "Доступ", "Правки", "Система"],
} as const;

async function expectTabLabelsFit(
  page: Page,
  width: number,
  locale: "en" | "ru",
) {
  const labels = await tabLabels(page);
  expect(labels).toHaveLength(5);
  expect(labels.map((label) => label.text)).toEqual([...TAB_LABELS[locale]]);
  for (const label of labels) {
    expect(label.text.length, `${width}: empty tab label`).toBeGreaterThan(0);
    expect(
      label.scrollWidth,
      `${width}:${label.text} clipped (${label.scrollWidth}/${label.clientWidth})`,
    ).toBeLessThanOrEqual(label.clientWidth + 1);
    expect(label.tabScrollWidth).toBeLessThanOrEqual(label.tabClientWidth + 1);
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
}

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

async function emptyIconTop(page: Page, title: string): Promise<number> {
  const icon = page
    .getByTestId("inbox-empty")
    .filter({ has: page.getByRole("heading", { name: title, exact: true }) })
    .getByTestId("inbox-empty-icon");
  // A refresh can replace the empty state between reads. Keep the y coordinate
  // from the same layout measurement that proved the current tab was ready.
  let top = NaN;
  await expect
    .poll(async () => {
      const box = await icon.boundingBox();
      if (!box || box.height <= 0) return false;
      top = Math.round(box.y);
      return true;
    })
    .toBe(true);
  return top;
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

    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(url.href);
      await expect(page.getByTestId("inbox-page")).toBeVisible();
      await expect(
        page.getByRole("heading", {
          name: locale === "ru" ? "Входящие" : "Inbox",
        }),
      ).toBeVisible();
      await expect(page.locator("html")).toHaveClass(/dark/);

      const iconTops: number[] = [];
      for (const tab of TABS) {
        const button = page.getByTestId(`inbox-tab-${tab}`);
        await button.click();
        await expect(button).toHaveAttribute("aria-selected", "true");
        await expect(page.getByTestId("inbox-empty")).toBeVisible();
        await expect(page.getByText(EMPTY_TITLES[locale][tab])).toBeVisible();
        await expect(page.getByTestId("inbox-empty-action")).toHaveText(
          locale === "ru" ? "Открыть доску" : "Open board",
        );
        await expect(
          page.getByText(
            locale === "ru"
              ? "Отдельно от уведомлений"
              : "Separate from notifications",
          ),
        ).toHaveCount(0);
        iconTops.push(await emptyIconTop(page, EMPTY_TITLES[locale][tab]));
        expect(
          await colorViolations(page),
          `${locale}:${width}:${tab}`,
        ).toEqual([]);
      }
      expect(
        new Set(iconTops).size,
        `${locale}:${width}: empty-state icon tops ${iconTops.join(", ")}`,
      ).toBe(1);

      await page.getByTestId("inbox-tab-approvals").click();
      await expect(
        page.getByText(
          locale === "ru"
            ? "Решения по согласованиям принимаются в «Агентах»"
            : "Approval decisions happen in Agents",
        ),
      ).toBeVisible();
      expect(
        await colorViolations(page),
        `${locale}:${width}:approvals-banner`,
      ).toEqual([]);
    }
  });
}

for (const locale of ["en", "ru"] as const) {
  for (const width of [390, 768, 1024, 1440]) {
    test(`full tab labels fit at ${width}px (${locale})`, async ({
      page,
      board,
    }) => {
      await board.open(page);
      await page.setViewportSize({ width, height: 900 });
      if (locale === "ru") {
        await page.evaluate(() => localStorage.setItem("janosik-lang", "ru"));
      }
      await page.goto(new URL(`inbox?lng=${locale}`, appUrl).href);
      await expect(page.getByTestId("inbox-page")).toBeVisible();
      await expect(
        page.getByRole("heading", {
          name: locale === "ru" ? "Входящие" : "Inbox",
        }),
      ).toBeVisible();
      await expect(page.getByTestId("inbox-empty")).toBeVisible();
      await expect(page.getByTestId("inbox-empty-action")).toHaveText(
        locale === "ru" ? "Открыть доску" : "Open board",
      );
      await expectTabLabelsFit(page, width, locale);
    });
  }
}

test("empty-state top offset is identical in all five light-mode tabs", async ({
  page,
  board,
}) => {
  await board.open(page);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(new URL("inbox?lng=en", appUrl).href);
    await expect(page.getByTestId("inbox-page")).toBeVisible();
    await expect(page.getByTestId("inbox-empty")).toBeVisible();

    const iconTops: number[] = [];
    for (const tab of TABS) {
      const button = page.getByTestId(`inbox-tab-${tab}`);
      await button.click();
      await expect(button).toHaveAttribute("aria-selected", "true");
      iconTops.push(await emptyIconTop(page, EMPTY_TITLES.en[tab]));
    }
    expect(
      new Set(iconTops).size,
      `${width}: empty-state icon tops ${iconTops.join(", ")}`,
    ).toBe(1);
  }
});

test("compact tabs keep every label visible with a 3-digit count", async ({
  page,
  board,
}) => {
  await board.open(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/\/api\/v1\/users\/me\/notifications\?/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [],
        nextCursor: null,
        unreadCount: 120,
        counts: { all: 120, mentions: 120, approvals: 120, system: 120 },
      }),
    });
  });
  await page.goto(new URL("inbox", appUrl).href);
  await expect(page.getByTestId("inbox-page")).toBeVisible();
  await expect(page.getByTestId("inbox-tab-count-all")).toHaveText("120");
  await expectTabLabelsFit(page, 390, "en");
});

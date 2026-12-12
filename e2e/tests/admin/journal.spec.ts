import { test, expect, type Page } from "@playwright/test";
import { adminPath } from "@/helpers/admin.js";

// Fixed timestamps keep the fractional seconds visible across clock changes.
const time = Date.UTC(2026, 11, 12, 14, 53, 47, 123);
const record = {
  id: "8:6",
  time,
  event: "move_card",
  level: "info",
  source: "api",
  status: 200,
  durationMs: 42,
  requestId: "journal-request",
  commandId: "journal-command",
  context: {
    method: "POST",
    route: "boards/:id/cards/:cardId/move",
    actor: "human",
    response: "complete",
  },
};
const logs = {
  historyCapacity: {
    historyBytes: 4096,
    queueBytes: 8192,
    budgetBytes: 1048576,
    sampledAt: time,
    change: { since: time - 300000, bytes: 1024 },
  },
  records: [record],
  nextCursor: null,
  rejected: 0,
  storage: {
    files: [],
    usedBytes: 0,
    maxBytes: 1048576000,
    maxFiles: 10,
    oldestAt: time,
    latestAt: time,
    rotatedAt: null,
  },
};

async function operator(page: Page) {
  await page.route("**/api/v1/admin/auth/refresh", (route) =>
    route.fulfill({
      json: {
        admin: {
          id: "test-operator",
          role: "OPERATOR",
          displayName: "Operator",
          email: "operator@example.test",
        },
        accessToken: "fixture",
      },
    }),
  );
}

for (const lang of ["en", "ru"]) {
  for (const theme of ["dark", "light"] as const) {
    for (const clock of ["12h", "24h"]) {
      test.describe(`journal ${lang} ${theme} ${clock}`, () => {
        test.use({
          locale: clock === "12h" ? "en-US" : "ru-RU",
          colorScheme: theme,
        });
        test("nearby range and keyboard return", async ({ page }, testInfo) => {
          await page.addInitScript(
            ({ lang, theme, clock }) => {
              localStorage.setItem("janosik-theme", theme);
              localStorage.setItem("janosik-lang", lang);
              localStorage.setItem("janosik-time-format", clock);
            },
            { lang, theme, clock },
          );
          const queries: URLSearchParams[] = [];
          await operator(page);
          await page.route("**/api/v1/admin/observability/logs?*", (route) => {
            queries.push(new URL(route.request().url()).searchParams);
            return route.fulfill({ json: logs });
          });
          await page.goto(adminPath("settings?tab=observability&view=logs"));
          const panel = page.getByTestId("admin-journal");
          const entry = panel.locator("li > details > summary").first();
          await expect(entry).toBeVisible({ timeout: 30000 });
          await entry.press("Enter");
          await panel
            .getByRole("button", {
              name: lang === "ru" ? "События рядом" : "Events around this time",
            })
            .click();
          const range = panel.locator("input[type=datetime-local]");
          const apply = panel.getByRole("button", {
            name: lang === "ru" ? "Применить" : "Apply",
            exact: true,
          });
          await expect(apply).toBeEnabled();
          await expect(page.locator("html")).toHaveClass(new RegExp(theme));
          for (const width of [320, 375, 640, 669, 768, 2560]) {
            await page.setViewportSize({ width, height: 900 });
            await expect(range).toHaveCount(2);
            for (const field of await range.all()) {
              expect(await field.inputValue()).toMatch(/:47\.123$/);
              expect(
                await field.evaluate((e) => e.scrollWidth - e.clientWidth),
              ).toBeLessThanOrEqual(1);
            }
            await apply.focus();
            await expect(apply).toBeFocused();
            const fields = panel
              .locator("form")
              .filter({ has: page.locator("input[type=datetime-local]") });
            await fields.screenshot({
              path: testInfo.outputPath(`range-${width}.png`),
              animations: "disabled",
            });
            expect(
              await page
                .locator("#admin-main")
                .evaluate((e) => e.scrollWidth - e.clientWidth),
            ).toBeLessThanOrEqual(1);
          }
          const before = queries.length;
          await apply.press("Enter");
          await expect.poll(() => queries.length).toBeGreaterThan(before);
          expect(queries.at(-1)?.get("since")).toBe(String(time - 300000));
          expect(queries.at(-1)?.get("until")).toBe(String(time + 300000));
          if (!(await entry.evaluate((node) => node.closest("details")?.open)))
            await entry.press("Enter");
          const command = panel.getByRole("button", {
            name: lang === "ru" ? "Искать по ID команды" : "Find by command ID",
          });
          await expect(command).toBeEnabled();
          await command.press("Enter");
          await panel
            .getByRole("button", {
              name: lang === "ru" ? "К списку событий" : "Back to events",
            })
            .press("Enter");
          await expect(entry).toBeFocused();
          await expect(entry).toBeInViewport();
          await expect(range).toHaveCount(2);
        });
      });
    }
  }
}

for (const lang of ["en", "ru"]) {
  for (const theme of ["light", "dark"] as const) {
    test(`journal history with a rate limited lookup · ${lang} ${theme}`, async ({
      page,
    }, testInfo) => {
      const ru = lang === "ru";
      await page.setViewportSize({ width: 320, height: 900 });
      await page.addInitScript(
        ({ lang, theme }) => {
          localStorage.setItem("janosik-lang", lang);
          localStorage.setItem("janosik-theme", theme);
        },
        { lang, theme },
      );
      await operator(page);
      const boardId = "ref_" + "b".repeat(40);
      let attempts = 0;
      await page.route("**/api/v1/admin/observability/logs?*", (route) =>
        route.fulfill({ json: logs }),
      );
      await page.route(
        "**/api/v1/admin/observability/logs/history?*",
        (route) => {
          const query = new URL(route.request().url()).searchParams;
          attempts++;
          if (attempts === 1)
            return route.fulfill({
              status: 429,
              headers: { "Retry-After": "2" },
              json: { code: "rate_limited", message: "private" },
            });
          if (!query.has("boardId"))
            return route.fulfill({
              json: {
                records: [],
                boards: [boardId, "ref_" + "d".repeat(40)],
                nextCursor: null,
                incomplete: false,
              },
            });
          return route.fulfill({
            json: {
              records: [
                ...Array.from({ length: 9 }, (_, i) => ({
                  ...record,
                  id: String(i + 1),
                  outcome: "accepted",
                  delivery: "sent",
                  entities: [],
                  steps: [],
                })),
                {
                  ...record,
                  id: "42",
                  outcome: "changed",
                  delivery: "sent",
                  context: {
                    ...record.context,
                    authMethod: "password",
                    change: "updated",
                    operationId: "99caaa6d-59ca-41eb-914c-c5d08a6848fb",
                    batchSize: 1,
                    changedFields: ["columnId", "private"],
                  },
                  steps: [
                    {
                      type: "MOVE_CARD",
                      outcome: "changed",
                      command: "cmd:" + "a".repeat(40),
                      version: 3,
                      expected: 2,
                      body: "private",
                    },
                  ],
                  entities: [
                    {
                      kind: "user",
                      role: "actor",
                      ref: "ref_" + "c".repeat(40),
                    },
                    {
                      kind: "card",
                      role: "target",
                      ref: "ref_" + "a".repeat(40),
                      key: "JC-129",
                      boardId,
                    },
                  ],
                },
              ],
              boards: [],
              nextCursor: null,
              incomplete: true,
              observedSince: time - 7200000,
              pendingDeliveries: 3,
            },
          });
        },
      );
      await page.goto(adminPath("settings?tab=observability&view=logs"));
      const panel = page.getByTestId("admin-journal");
      await expect(panel.locator("li > details > summary").first()).toBeVisible(
        {
          timeout: 30000,
        },
      );
      await panel
        .getByRole("combobox", { name: ru ? "Искать по" : "Search by" })
        .selectOption("card");
      const key = panel.getByRole("textbox", {
        name: ru ? "Ключ или ID" : "Key or ID",
      });
      await key.fill("JC-129");
      await key.press("Enter");
      const alert = panel.getByRole("alert");
      await expect(alert).toContainText(
        ru ? "Слишком много запросов" : "Too many requests",
      );
      await expect(alert).toBeInViewport();
      await expect(alert).toBeFocused();
      await expect(alert).not.toContainText(/private|disk|диск/);
      const retry = alert.getByRole("button");
      await expect(retry).toBeDisabled();
      await key.press("Enter");
      expect(attempts).toBe(1);
      await expect(retry).toBeEnabled();
      await retry.press("Enter");
      const board = panel.getByRole("button", { name: boardId });
      await expect(board).toBeEnabled();
      await board.press("Enter");
      const row = panel
        .locator("li > details > summary")
        .filter({ hasText: "JC-129" });
      await expect(row).toBeVisible();
      for (const width of [320, 375, 500, 669, 768, 1024, 1440, 2560]) {
        await page.setViewportSize({ width, height: 800 });
        const fields = panel.locator("select:visible");
        expect(await fields.count()).toBeGreaterThanOrEqual(4);
        const clipped = await fields.evaluateAll((nodes) => {
          const ctx = document.createElement("canvas").getContext("2d")!;
          return nodes.flatMap((node) => {
            const select = node as HTMLSelectElement;
            const style = getComputedStyle(select);
            ctx.font = style.font;
            const width =
              select.clientWidth -
              parseFloat(style.paddingLeft) -
              parseFloat(style.paddingRight) -
              18;
            return Array.from(select.options)
              .filter((opt) => !select.closest("form") || opt.selected)
              .map((opt) => opt.label)
              .filter((text) => ctx.measureText(text).width > width);
          });
        });
        expect(clipped, "journal filters at " + width).toEqual([]);
        if (width === 320 || width === 669)
          await panel
            .locator("fieldset")
            .first()
            .screenshot({
              path: testInfo.outputPath("filters-" + width + ".png"),
            });
      }
      await row.press("Enter");
      await expect(page.locator("html")).toHaveClass(new RegExp(theme));
      await expect(panel).toContainText(
        ru ? "История ведётся с" : "History tracked since",
      );
      await expect(panel).toContainText(
        ru ? "Ожидают отправки в журнал 3" : "Pending delivery to the log 3",
      );
      const detail = row.locator("..");
      await detail
        .getByText(ru ? "Что отправили" : "What was sent", { exact: true })
        .press("Enter");
      await detail
        .getByText(ru ? "Что ответил сервер" : "Server response", {
          exact: true,
        })
        .press("Enter");
      await expect(panel).toContainText("MOVE_CARD");
      await expect(panel).not.toContainText("private");
      for (const width of [320, 375, 640, 669, 768, 2560]) {
        await page.setViewportSize({ width, height: 900 });
        await row.evaluate((node) => node.scrollIntoView({ block: "start" }));
        await page.screenshot({
          path: testInfo.outputPath(`history-${width}.png`),
          animations: "disabled",
        });
        expect(
          await page
            .locator("#admin-main")
            .evaluate((e) => e.scrollWidth - e.clientWidth),
        ).toBeLessThanOrEqual(1);
      }
      await detail
        .getByRole("button", {
          name: ru ? "Найти связанные записи" : "Find related records",
        })
        .press("Enter");
      const back = panel.getByRole("button", {
        name: ru ? "Вернуться к истории" : "Back to history",
      });
      await expect(back).toBeEnabled();
      await back.press("Enter");
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
      await page.setViewportSize({ width: 320, height: 640 });
      await row.scrollIntoViewIfNeeded();
      if (
        !(await row.evaluate((summary) =>
          summary.parentElement?.hasAttribute("open"),
        ))
      )
        await row.press("Enter");
      await detail
        .getByRole("button", {
          name: ru ? "Найти связанные записи" : "Find related records",
        })
        .press("Enter");
      await expect(back).toBeEnabled();
      await back.press("Enter");
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
    });
  }
}

test("a mobile search reveals a failure, then its empty retry", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await operator(page);
  await page.addInitScript(() => localStorage.setItem("janosik-lang", "en"));
  let fail = true;
  await page.route("**/api/v1/admin/observability/logs?*", (route) => {
    if (!new URL(route.request().url()).searchParams.has("requestId"))
      return route.fulfill({ json: logs });
    if (fail)
      return route.fulfill({ status: 503, json: { code: "unavailable" } });
    return route.fulfill({ json: { ...logs, records: [] } });
  });
  await page.goto(adminPath("settings?tab=observability&view=logs"));
  const field = page.locator("#journal-support-code");
  await field.fill("test-lookup-abc");
  await field.press("Enter");
  const error = page.locator("#journal-read-error");
  await expect(error).toBeInViewport();
  await expect(error.getByRole("button")).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("mobile-error.png") });
  fail = false;
  await error.getByRole("button").click();
  await expect(page.locator("#journal-empty")).toBeInViewport();
  await expect(page.locator("#journal-empty")).toBeFocused();
  await expect(field).toHaveValue("test-lookup-abc");
});

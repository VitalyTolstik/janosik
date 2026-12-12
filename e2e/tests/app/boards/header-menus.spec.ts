import type { Page } from "@playwright/test";

import { signInThroughApi } from "@/fixtures/auth.js";
import type { BoardFixture } from "@/fixtures/board.js";
import { expect, test } from "@/fixtures/collaboration.js";
import { expectInsideViewport, expectNoOwnOverflow } from "@/helpers/touch.js";
import { appUrl } from "@/helpers/urls.js";

async function openBoard(
  page: Page,
  board: BoardFixture,
  locale: "ru" | "en",
  displayName?: string,
) {
  const profile = await board.api.patch("/api/v1/users/me", {
    data: { displayName, locale },
  });
  expect(profile.ok()).toBe(true);
  await signInThroughApi(page, board.user);
  await page.goto(new URL(`board/${board.id}?lng=${locale}`, appUrl).href);
  await expect(page.getByTestId("board-switcher-trigger")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await page.evaluate(() => document.fonts.ready);
}

for (const locale of ["ru", "en"] as const) {
  test(`People keeps long names inside their own clickable rows (${locale})`, async ({
    board,
    page,
    partner,
    partnerBrowser,
  }) => {
    const owner = "Александра Константиновна Преображенская-Соловьёва";
    const member = "Константин Александрович Петров-Воскресенский";
    const profile = await partner.api.patch("/api/v1/users/me", {
      data: { displayName: member },
    });
    expect(profile.ok()).toBe(true);
    await partner.invite();
    await partner.accept();
    await openBoard(page, board, locale, owner);
    await partner.openBoard(partnerBrowser.page);
    await expect(page.getByTestId("people-avatar")).toHaveCount(2, {
      timeout: 15_000,
    });

    const trigger = page.getByTestId("people-trigger");
    const rows = page.getByTestId("people-presence-row");
    for (const width of [640, 721, 768, 1023, 1024, 1440]) {
      await test.step(`${width}px`, async () => {
        await page.setViewportSize({ width, height: 900 });
        await trigger.click();
        await expect(rows).toHaveCount(2);
        const menu = page.getByRole("menu").filter({ has: rows });
        await expectInsideViewport(menu, "People");
        await expectNoOwnOverflow(menu, "People");
        for (const name of [owner, member]) {
          const label = rows.getByTitle(name);
          await expect(label).toHaveText(name);
          const fits = await label.evaluate((element) => {
            const text = element.getBoundingClientRect();
            const row = element
              .closest('[role="menuitem"]')!
              .getBoundingClientRect();
            return (
              text.top >= row.top &&
              text.bottom <= row.bottom &&
              element.scrollWidth <= element.clientWidth &&
              element.scrollHeight <= element.clientHeight
            );
          });
          expect(fits, name).toBe(true);
        }
        await rows.filter({ hasText: member }).click();
        await expect(page.getByTestId("user-profile-name")).toContainText(
          member,
        );
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
      });
    }
  });
}

test.describe("Board switcher on touch screens", () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const locale of ["ru", "en"] as const) {
    test(`all actions fit and Leave accepts a tap (${locale})`, async ({
      board,
      page,
    }) => {
      await openBoard(page, board, locale);
      const trigger = page.getByTestId("board-switcher-trigger");
      const leave = page.getByTestId("board-switcher-leave");
      const panel = page.getByRole("dialog").filter({ has: leave });
      for (const [width, height] of [
        [320, 568],
        [375, 667],
        [1440, 900],
      ]) {
        await test.step(`${width}px`, async () => {
          await page.setViewportSize({ width, height });
          await trigger.tap();
          await expect(leave).toBeVisible();
          await expectInsideViewport(panel, "Board switcher");
          await expectNoOwnOverflow(panel, "Board switcher");
          const box = (await panel.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(12);
          expect(box.x + box.width).toBeLessThanOrEqual(width - 12);
          const buttons = panel.getByRole("button");
          await expect(buttons).toHaveCount(4);
          for (const button of await buttons.all()) {
            await expect(button).toBeInViewport({ ratio: 1 });
            await button.tap({ trial: true });
          }
          await leave.tap();
          const confirm = page.getByTestId("board-switcher-leave-confirm");
          await confirm
            .getByRole("button", {
              name: locale === "ru" ? "Отмена" : "Cancel",
            })
            .tap();
          await expect(leave).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(panel).toBeHidden();
        });
      }
    });
  }
});

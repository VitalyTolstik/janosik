import { test, expect } from "@/fixtures/board.js";
import { signInThroughApi } from "@/fixtures/auth.js";
import { appUrl } from "@/helpers/urls.js";

test.use({ hasTouch: true, isMobile: true, reducedMotion: "reduce" });

for (const locale of ["ru", "en"] as const) {
  test(`long workflow destinations keep the direction and action accessible (${locale})`, async ({
    page,
    board,
  }) => {
    const ru = locale === "ru";
    expect(
      (await board.api.patch("/api/v1/users/me", { data: { locale } })).ok(),
    ).toBe(true);
    await board.column(ru ? "В работе" : "In progress");
    const longTitle = ru
      ? "Ожидает подтверждения отдела тестирования"
      : "Waiting for quality assurance approval";
    const destination = await board.column(longTitle);
    const ordinary = await board.column(ru ? "Готово" : "Done");
    await page.setViewportSize({ width: 320, height: 568 });
    await page.addInitScript(
      (lang) => localStorage.setItem("janosik-lang", lang),
      locale,
    );
    await signInThroughApi(page, board.user);
    await page.goto(new URL("board/" + board.id, appUrl).href);
    await expect(page.locator("html")).toHaveAttribute(
      "lang",
      new RegExp("^" + locale),
    );
    await page.getByTestId("board-menu-trigger").tap();
    await page.getByTestId("board-settings-trigger").tap();
    for (const width of [320, 375, 390, 768, 1440, 2560]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
      for (const id of [destination, ordinary]) {
        const row = page.getByTestId("workflow-row-main-" + id);
        const allow = page.getByTestId("workflow-allow-" + id);
        await expect(row).toBeVisible();
        await allow.scrollIntoViewIfNeeded();
        await expect(allow).toBeInViewport();
        await expect
          .poll(() =>
            row.evaluate((button) => {
              const main = button.getBoundingClientRect();
              const action = button.nextElementSibling!.getBoundingClientRect();
              const [name, direction] = Array.from(button.children).slice(1, 3);
              return (
                main.right <= action.left &&
                action.right <= innerWidth &&
                [name, direction].every((part) => {
                  const rect = part.getBoundingClientRect();
                  return (
                    rect.width > 0 &&
                    rect.left >= main.left &&
                    rect.right <= main.right + 1 &&
                    part.scrollWidth <= part.clientWidth + 1
                  );
                })
              );
            }),
          )
          .toBe(true);
      }
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByTestId("workflow-allow-" + destination).tap();
    const toggle = page.getByTestId("workflow-row-switch-" + destination);
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await toggle.tap();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
  });
}

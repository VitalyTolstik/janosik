import { signInThroughApi } from "@/fixtures/auth.js";
import { expect, test } from "@/fixtures/board.js";
import { getBoard } from "@/helpers/boards.js";
import { appUrl } from "@/helpers/urls.js";

test.use({ timezoneId: "UTC", reducedMotion: "reduce" });

for (const locale of ["ru", "en"]) {
  for (const width of [1023, 1024, 1440, 1920, 2560]) {
    test(`context menu edits deadline time at both edges (${locale}, ${width}px)`, async ({
      board,
      page,
    }) => {
      const ru = locale === "ru";
      const profile = await board.api.patch("/api/v1/users/me", {
        data: { locale },
      });
      expect(profile.ok()).toBe(true);

      // Make the board wider than the viewport so the last card can be
      // scrolled flush to the right, even on a wide desktop.
      const left = await board.column("Left");
      for (let i = 0; i < Math.ceil(width / 280); i++) {
        await board.column(`Work ${i + 1}`);
      }
      const right = await board.column("Right");
      const cards = {
        left: await board.card(left, "Left task"),
        right: await board.card(right, "Right task"),
      };
      const due = new Date();
      for (const cardId of Object.values(cards)) {
        await board.command({
          type: "SET_CARD_DUE_DATE",
          cardId,
          dueDate: due.setUTCHours(13, 20, 0, 0),
        });
      }
      await page.setViewportSize({ width, height: 900 });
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

      for (const edge of ["left", "right"] as const) {
        await test.step(`Pick and persist hours and minutes on the ${edge}`, async () => {
          const title = page
            .getByTestId("card-title")
            .filter({ hasText: edge === "left" ? "Left task" : "Right task" });
          const position = await title.evaluate((el, side) => {
            el.scrollIntoView({
              inline: side === "left" ? "start" : "end",
              block: "nearest",
              behavior: "instant",
            });
            return { x: side === "left" ? 5 : el.clientWidth - 5, y: 8 };
          }, edge);
          await title.click({ button: "right", position });
          await page.getByTestId("ctx-due-trigger").hover();
          const submenu = page.getByTestId("ctx-due-content");
          await expect(submenu).toHaveAttribute(
            "data-side",
            edge === "left" ? "right" : "left",
          );
          await expect(submenu.getByRole("grid")).toBeVisible();
          const trigger = submenu.getByTestId("due-date-time");
          const panel = submenu.getByTestId("due-time-panel");
          const hours = panel.getByRole("listbox").first();
          const minutes = panel.getByRole("listbox").last();
          const savedDue = async () =>
            (await getBoard(board.api, board.id)).cards[cards[edge]].dueDate;

          await trigger.click();
          await expect(panel).toBeInViewport({ ratio: 1 });
          await hours.locator('[data-value="14"]').click();
          await minutes.locator('[data-value="21"]').click();
          await expect(trigger).toHaveText(ru ? "14:21" : /2:21\s?PM/);
          await expect.poll(savedDue).toBe(due.setUTCHours(14, 21));

          await expect(trigger).toBeFocused();
          await page.keyboard.press("Enter");
          await expect(
            hours.getByRole("option", { selected: true }),
          ).toBeFocused();
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Tab");
          await expect(
            minutes.getByRole("option", { selected: true }),
          ).toBeFocused();
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Enter");
          await expect(trigger).toHaveAttribute("aria-expanded", "false");
          await expect(trigger).toBeFocused();
          await expect.poll(savedDue).toBe(due.setUTCHours(15, 22));
          await page.reload();
          await expect(
            title
              .locator("xpath=ancestor::article")
              .getByTestId("card-due-badge"),
          ).toContainText(ru ? "15:22" : /3:22\s?PM/);
        });
      }
    });
  }
}

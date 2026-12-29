import { expect, test } from "@playwright/test";
import { adminPath } from "@/helpers/admin.js";

test("closes a sandboxed email preview with Escape after interacting with it", async ({
  page,
}) => {
  await page.route("**/api/v1/admin/auth/refresh", (route) =>
    route.fulfill({
      json: {
        accessToken: "fixture",
        admin: {
          id: "test-owner",
          role: "OWNER",
          displayName: "Owner",
          email: "owner@example.test",
        },
      },
    }),
  );
  await page.route("**/api/v1/admin/email-templates", (route) =>
    route.fulfill({
      json: [
        {
          key: "weekly_digest",
          label: "Weekly digest",
          subject: "Digest for {{board}}",
          bodyHtml: "<p>{{count}} tasks this week</p>",
          placeholders: ["board", "count"],
          custom: false,
        },
      ],
    }),
  );
  await page.goto(adminPath("comms"));

  const bodyInput = page.getByTestId("admin-template-body-weekly_digest");
  const draft =
    '<p><span id="preview-text">Selectable</span> text</p>' +
    "<p>A long email can scroll.</p>".repeat(40);
  await bodyInput.fill(draft);
  const opener = page.getByTestId("admin-template-preview-weekly_digest");
  await opener.focus();
  await page.keyboard.press("Enter");

  const frame = page.getByTestId("admin-template-preview-frame");
  const close = page.getByTestId("admin-template-preview-close");
  await expect(close).toBeFocused();
  await expect(frame).toHaveAttribute("sandbox", "");
  const text = frame.contentFrame().locator("#preview-text");
  await text.click();
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(frame).toBeHidden();
  await expect(opener).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(close).toBeFocused();
  await text.dblclick();
  await expect
    .poll(() => text.evaluate(() => getSelection()?.toString().trim()))
    .toBe("Selectable");
  await text.hover();
  await page.mouse.wheel(0, 360);
  await expect
    .poll(() => text.evaluate(() => window.scrollY))
    .toBeGreaterThan(0);

  await page.keyboard.press("Escape");
  await expect(frame).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(bodyInput).toHaveValue(draft);
});

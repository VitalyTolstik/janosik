import { expect, test } from "@playwright/test";

import { appEntry, appUrl } from "@/helpers/urls.js";

for (const [lang, login, register, submit] of [
  ["en", "Sign in", "Create an account", "Sign in"],
  ["ru", "Вход", "Создать аккаунт", "Войти"],
] as const) {
  for (const mode of ["login", "register"] as const) {
    test(`deployed ${mode} screen accepts ${lang} deep links`, async ({
      page,
    }) => {
      const registering = mode === "register";
      const url = appEntry(
        `?lng=${lang}${registering ? "&mode=register" : ""}`,
      );
      await page.goto(url);

      await expect(page).toHaveURL(url);
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      await expect(
        page.getByRole("heading", { name: registering ? register : login }),
      ).toBeVisible();
      await expect(page.getByTestId("login-email")).toBeVisible();
      await expect(page.getByTestId("login-password")).toBeVisible();
      if (registering) {
        await expect(page.getByTestId("login-display-name")).toBeVisible();
      } else {
        await expect(page.getByTestId("login-display-name")).toHaveCount(0);
        await expect(page.getByTestId("login-submit")).toHaveText(submit);
      }
    });
  }
}

test("bare app path keeps the query without exposing the upstream origin", async ({
  request,
}) => {
  test.skip(
    new URL(appUrl).pathname !== "/app/",
    "Only the packaged app has a directory redirect",
  );
  const bare = new URL(appUrl);
  bare.pathname = bare.pathname.replace(/\/$/, "");
  bare.search = "?lng=ru";
  const expected = new URL(appUrl).pathname + bare.search;

  for (const method of ["GET", "HEAD"]) {
    const response = await request.fetch(bare.href, {
      method,
      maxRedirects: 0,
    });
    const context = `${method} ${bare.href}`;
    expect(response.status(), context).toBe(301);
    expect(response.headers().location, context).toBe(expected);
  }
});

import { test, expect } from "../../../fixtures/board.js";
import { appUrl } from "../../../helpers/urls.js";

test("keeps both tabs signed in across simultaneous reloads", async ({
  page,
  context,
  board,
}) => {
  await board.open(page);
  await expect(page.getByTestId("account-trigger")).toBeVisible();

  const second = await context.newPage();
  await second.goto(appUrl);
  await expect(second.getByTestId("account-trigger")).toBeVisible();
  await second.goto(new URL(`board/${board.id}`, appUrl).href);
  await expect(
    second.getByRole("heading", { name: board.title }),
  ).toBeVisible();

  // Two tabs share one refresh cookie. Reloading both at the same instant
  // presents the same token twice; the client must serialize the rotation so
  // the server does not revoke the pair as a reuse attack.
  for (let round = 0; round < 2; round += 1) {
    await Promise.all([
      page.reload({ waitUntil: "domcontentloaded" }),
      second.reload({ waitUntil: "domcontentloaded" }),
    ]);
    for (const tab of [page, second]) {
      await expect(tab.getByTestId("account-trigger")).toBeVisible();
      await expect(tab.getByTestId("login-email")).toHaveCount(0);
      await expect(
        tab.getByRole("heading", { name: board.title }),
      ).toBeVisible();
    }
  }
});

test("signing out clears an idle tab displaying a private board", async ({
  page,
  context,
  board,
}) => {
  const column = await board.column("Private work");
  const title = "Private tab-only marker";
  await board.card(column, title);
  await board.open(page);
  const idle = await context.newPage();
  await idle.goto(new URL(`board/${board.id}`, appUrl).href);
  await expect(idle.getByText(title, { exact: true })).toBeVisible();

  await page.getByTestId("account-trigger").click();
  await page.getByTestId("account-logout").click();
  await page
    .getByTestId("account-logout-confirm")
    .getByRole("button", { name: "Sign out" })
    .click();

  await expect(idle.getByTestId("login-email")).toBeVisible();
  await expect(idle.getByText(title, { exact: true })).toHaveCount(0);
  await expect(idle.getByRole("heading", { name: board.title })).toHaveCount(0);
});

test("the first bell click after reauthentication opens the inbox after leaving search", async ({
  page,
  board,
}) => {
  const column = await board.column("Private work");
  await board.card(column, "Searchable private task");
  const inboxReady = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/users/me/notifications" &&
      response.ok(),
  );
  await board.open(page);
  await inboxReady;
  const bell = page.getByTestId("notifications-bell");
  await expect(bell).toBeVisible();
  const expired = { status: 401, json: { message: "Session expired" } };
  await page.route(
    "**/api/v1/auth/refresh",
    (route) => route.fulfill(expired),
    { times: 1 },
  );
  await page.route(
    "**/api/v1/users/me/notifications?*",
    (route) => route.fulfill(expired),
    { times: 1 },
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));

  await page.getByTestId("login-email").fill(board.user.email);
  await page.getByTestId("login-password").fill(board.user.password);
  await page.getByTestId("login-submit").click();
  await expect(page.getByRole("heading", { name: board.title })).toBeVisible();
  await page
    .getByTestId("card-title")
    .filter({ hasText: "Searchable private task" })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Card details" }),
  ).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog", { name: "Card details" })).toBeHidden();

  await page.getByTestId("global-search-trigger").first().click();
  const search = page.getByTestId("global-search-input");
  await search.fill("Searchable private task");
  await expect(
    page
      .getByTestId("global-search-results")
      .getByRole("option")
      .filter({ hasText: "Searchable private task" }),
  ).toBeVisible();
  await search.press("Escape");
  await expect(search).toBeHidden();
  await bell.click();
  await expect(page.getByTestId("inbox-workspace-panel")).toBeVisible();
  await expect(page).toHaveURL(/\/inbox(?:\?|$)/);
});

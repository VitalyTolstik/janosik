import { test, expect } from "@/fixtures/account.js";
import {
  openAccount,
  showSection,
  signOutThroughUi,
  type AccountSection,
} from "@/helpers/account.js";

test("the account panel opens on the profile and switches between sections", async ({
  page,
  account,
}) => {
  await account.open(page);
  const panel = await openAccount(page);

  await expect(panel).toContainText(account.user.email);
  await expect(
    page.getByText(/With Janosik since/, { exact: false }),
  ).toBeVisible();
  await expect(panel.getByTestId("account-profile")).toBeVisible();

  const sections: AccountSection[] = [
    "security",
    "tokens",
    "preferences",
    "data",
    "profile",
  ];
  for (const section of sections) {
    await showSection(page, section);
  }
});

test("a nested form replaces its section and Back lands on it", async ({
  page,
  account,
}) => {
  await account.open(page);
  const panel = await openAccount(page);

  await panel.getByTestId("account-email-change").click();
  const change = page.getByTestId("email-change-view");
  await expect(change).toBeVisible();
  await expect(panel.getByTestId("account-profile")).toHaveCount(0);

  // The nested view replaces the section; Back returns to it.
  await page.goBack();
  await expect(change).toHaveCount(0);
  await expect(panel.getByTestId("account-profile")).toBeVisible();
});

test("keeps the profile draft and focus through search and email cancellation", async ({
  page,
  account,
}) => {
  await account.createBoard();
  await account.open(page);
  const boardUrl = page.url();
  const panel = await openAccount(page);
  const name = panel.getByTestId("account-display-name");
  const chooseColor = panel.getByTestId("avatar-color-slate");
  const change = panel.getByTestId("account-email-change");

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await chooseColor.click();
    await name.fill("Unsaved profile");
    await name.press("Control+k");
    const search = page.getByTestId("global-search-input");
    await expect(search).toBeFocused();
    await search.press("Escape");
    await expect(name).toHaveValue("Unsaved profile");
    await expect(name).toBeFocused();
    await expect(chooseColor).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({
      path: test.info().outputPath(`profile-search-return-${width}.png`),
      animations: "disabled",
    });

    await change.press("Enter");
    const email = panel.getByTestId("email-change-new");
    await expect(email).toBeFocused();
    await page.screenshot({
      path: test.info().outputPath(`email-focus-${width}.png`),
      animations: "disabled",
    });
    await panel
      .getByRole("button", { name: "Cancel", exact: true })
      .press("Enter");
    await expect(change).toBeFocused();
    await expect(name).toHaveValue("Unsaved profile");
  }

  await page.goBack();
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(boardUrl);
});

test("signing out asks for confirmation and returns to the login screen", async ({
  page,
  account,
}) => {
  await account.open(page);
  await signOutThroughUi(page);

  await expect(page.getByTestId("login-email")).toBeVisible();
  await expect(page.getByTestId("account-trigger")).toHaveCount(0);
});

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

test("signing out asks for confirmation and returns to the login screen", async ({
  page,
  account,
}) => {
  await account.open(page);
  await signOutThroughUi(page);

  await expect(page.getByTestId("login-email")).toBeVisible();
  await expect(page.getByTestId("account-trigger")).toHaveCount(0);
});

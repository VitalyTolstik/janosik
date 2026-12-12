import { test, expect } from "@/fixtures/admin.js";
import {
  adminPath,
  expectAudit,
  loginAsMaster,
  ownerCredentials,
  uniqueToken,
} from "@/helpers/admin.js";
import { waitForMessage } from "@/helpers/mail.js";

/**
 * Global email transport (TASK-162.15 full). Serial: test delivery runs while
 * the SMTP_* env bootstrap is still active; saving the sandbox preset is the
 * last test in its own disposable stack because it overrides env forever.
 */
test.describe.configure({ mode: "serial" });

test("S3: test delivery reaches Mailpit and records the probe", async ({
  page,
  admin,
}) => {
  const to = `${uniqueToken("probe")}@e2e.example`;
  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath("email"), { waitUntil: "domcontentloaded" });
  await page.getByTestId("admin-email-test-to").fill(to);
  await page.getByTestId("admin-email-test-send").click();
  await expect(page.getByTestId("admin-email-test-ok")).toBeVisible();
  // The env bootstrap has no settings row to annotate, so LastProbe only
  // appears after a DB-saved transport; the delivered letter is the proof.
  await expect(page.getByTestId("admin-email-status")).toContainText(
    "env bootstrap",
  );

  const message = await waitForMessage(admin, { to });
  expect(message.subject).toMatch(/Janosik/i);
  await expectAudit(admin, { action: "email.test_sent" });
});

test("ADM-X3: a disabled transport reports a suppressed probe across reloads", async ({
  page,
  admin,
}) => {
  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath("email"), { waitUntil: "domcontentloaded" });
  await page.getByTestId("admin-email-preset-mailpit").click();
  const enabled = page.getByTestId("admin-email-enabled");
  if (await enabled.isChecked()) await enabled.click();
  await page.getByTestId("admin-email-save").click();
  await expect(page.getByTestId("admin-email-status")).toContainText(
    "Delivery is off",
  );
  await expectAudit(admin, { action: "email.settings_changed" });

  await page
    .getByTestId("admin-email-test-to")
    .fill(`${uniqueToken("disabled")}@e2e.example`);
  await page.getByTestId("admin-email-test-send").click();
  await expect(page.getByTestId("admin-email-test-disabled")).toHaveText(
    "Delivery is off",
  );
  const history = page.getByTestId("admin-email-last-test");
  await expect(history).toContainText("Last probe: Delivery is off");
  await expect(page.getByTestId("admin-email-test-ok")).toHaveCount(0);
  await expect(page.getByTestId("admin-email-test-failed")).toHaveCount(0);
  await expect(page.getByText("Test email sent successfully.")).toHaveCount(0);
  await expectAudit(admin, { action: "email.test_disabled" });

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(history).toContainText("Last probe: Delivery is off");
  await expect(page.getByTestId("admin-email-status")).toHaveText(
    "Delivery is off",
  );
});

test("S2: saving the sandbox preset makes it the active transport", async ({
  page,
  admin,
}) => {
  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath("email"), { waitUntil: "domcontentloaded" });
  await page.getByTestId("admin-email-preset-mailpit").click();
  const enabled = page.getByTestId("admin-email-enabled");
  if (!(await enabled.isChecked())) await enabled.click();
  await page.getByTestId("admin-email-save").click();
  await expect(page.getByTestId("admin-email-status")).toContainText("Mailpit");
  await expect(page.getByTestId("admin-email-status")).toContainText(
    "localhost",
  );
  await expect(page.getByTestId("admin-email-last-test")).toHaveCount(0);
  await expectAudit(admin, { action: "email.settings_changed" });
});

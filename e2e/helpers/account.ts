import {
  expect,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type PlaywrightWorkerArgs,
} from "@playwright/test";
import { randomUUID } from "node:crypto";
import { login } from "../fixtures/auth.js";
import { expectAppShell, openBoardMenu } from "./header.js";
import { instanceUrl } from "./urls.js";

export type AccountUser = { email: string; password: string };

export type AccountSection =
  "profile" | "security" | "tokens" | "preferences" | "data";

/** Open the account panel and land on `section`. */
export async function openAccount(
  page: Page,
  section: AccountSection = "profile",
): Promise<Locator> {
  const panel = page.getByTestId("account-panel");
  // The account panel is a routed workspace screen now, so a reload can
  // restore it already open. Clicking the trigger then would re-write the
  // same URL; wait for the panel instead.
  if (!(await panel.isVisible().catch(() => false))) {
    if (!new URL(page.url()).searchParams.has("account")) {
      // The header may still be painting after a navigation; wait for an
      // entry point before probing, or a one-shot visibility check races it
      // and sends the caller down the wrong path.
      await expectAppShell(page);
      const trigger = page.getByTestId("account-trigger");
      if (await trigger.isVisible().catch(() => false)) {
        await trigger.click();
      } else {
        // The one-row phone header folds the account entry into the Board
        // burger menu, which opens the same routed panel.
        await openBoardMenu(page);
        await page.getByTestId("board-menu-account").click();
      }
    }
  }
  await expect(panel).toBeVisible();
  if (section !== "profile") {
    const sectionPanel = page.getByTestId(`account-${section}`);
    if (!(await sectionPanel.isVisible().catch(() => false))) {
      await page.getByTestId(`account-nav-${section}`).click();
    }
    await expect(sectionPanel).toBeVisible();
  }
  return panel;
}

export async function showSection(page: Page, section: AccountSection) {
  await page.getByTestId(`account-nav-${section}`).click();
  const panel = page.getByTestId(`account-${section}`);
  await expect(panel).toBeVisible();
  return panel;
}
/** Create a token through the UI and return the one-time plaintext. */
export async function createTokenThroughUi(
  page: Page,
  name: string,
): Promise<string> {
  await page.getByTestId("token-create").click();
  const view = page.getByTestId("token-create-view");
  await expect(view).toBeVisible();
  await view.getByTestId("token-name").fill(name);
  await view.getByTestId("token-create-submit").click();
  const reveal = view.getByTestId("token-reveal");
  await expect(reveal).toBeVisible();
  const token = (await reveal.textContent()) ?? "";
  expect(token).toMatch(/^jnk_/);
  await view.getByTestId("token-done").click();
  await expect(view).toBeHidden();
  return token;
}

/** An authenticated API client for a raw PAT. */
export function tokenRequest(
  playwright: PlaywrightWorkerArgs["playwright"],
  token: string,
  testIp: string,
): Promise<APIRequestContext> {
  return playwright.request.newContext({
    baseURL: instanceUrl,
    extraHTTPHeaders: {
      "X-Forwarded-For": testIp,
      Authorization: `Bearer ${token}`,
    },
  });
}

/** A genuinely separate Chrome context signed in as the same account. */
export async function newSession(
  browser: Browser,
  user: AccountUser,
  testIp: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    extraHTTPHeaders: { "X-Forwarded-For": testIp },
    locale: "en-US",
  });
  const page = await context.newPage();
  await login(page, user);
  await expectAppShell(page);
  return { context, page };
}

/** Sign out through the account panel (confirmation is part of the flow). */
export async function signOutThroughUi(page: Page): Promise<void> {
  await openAccount(page);
  await page.getByTestId("account-logout").click();
  // RP-08: the sign-out confirmation is an inline block in the rail.
  const confirm = page.getByTestId("account-logout-confirm");
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByTestId("login-submit")).toBeVisible();
}

export function newEmail(prefix = "changed"): string {
  return `${prefix}-${randomUUID()}@e2e.example`;
}

/** A 1×1 transparent PNG — a real file for the server-side sniff. */
export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

export async function fillCode(
  page: Page,
  testId: string,
  code: string,
): Promise<void> {
  const inputs = page.getByTestId(testId).locator("input");
  await expect(inputs).toHaveCount(code.length);
  for (let index = 0; index < code.length; index += 1) {
    await inputs.nth(index).fill(code[index]);
  }
}

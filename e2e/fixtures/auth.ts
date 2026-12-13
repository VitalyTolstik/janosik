import { randomBytes, randomUUID } from "node:crypto";
import {
  test as base,
  expect,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import { appUrl, instanceUrl } from "../helpers/urls.js";

export const password = "e2e-password-123";
type User = { email: string; password: string };
type PlaywrightApi = typeof import("playwright-core");

interface AppSession {
  accessToken: string;
  openBrowserSession: (page: Page) => Promise<void>;
}
type Fixtures = {
  testIp: string;
  admin: APIRequestContext;
  createUser: (verified?: boolean) => Promise<User>;
};

/** A random client address; each one gets its own auth rate-limit bucket. */
export function randomIp(): string {
  const bytes = randomBytes(3);
  return `10.${bytes[0]}.${bytes[1]}.${bytes[2]}`;
}

export const test = base.extend<Fixtures>({
  testIp: async ({}, use) => {
    await use(randomIp());
  },
  extraHTTPHeaders: async ({ testIp }, use) => {
    await use({ "X-Forwarded-For": testIp });
  },
  admin: async ({ playwright, testIp }, use) => {
    const request = await playwright.request.newContext({
      baseURL: instanceUrl,
      extraHTTPHeaders: { "X-Forwarded-For": testIp },
    });
    const response = await request.post("/api/v1/admin/auth/login", {
      data: {
        email: process.env.E2E_MASTER_EMAIL,
        password: process.env.E2E_MASTER_PASSWORD,
      },
    });
    expect(response.ok()).toBe(true);
    const { accessToken } = (await response.json()) as { accessToken: string };
    await request.dispose();
    const authorized = await playwright.request.newContext({
      baseURL: instanceUrl,
      extraHTTPHeaders: {
        "X-Forwarded-For": testIp,
        Authorization: `Bearer ${accessToken}`,
      },
    });
    await use(authorized);
    await authorized.dispose();
  },
  createUser: async ({ admin }, use) => {
    await use(async (verified = true) => {
      const email = `auth-${randomUUID()}@e2e.example`;
      const created = await admin.post("/api/v1/admin/users", {
        data: { email, password },
      });
      expect(created.ok()).toBe(true);
      const { user } = (await created.json()) as { user: { id: string } };
      const configured = verified
        ? await admin.patch(`/api/v1/admin/users/${user.id}`, {
            data: { emailVerified: true },
          })
        : await admin.post(
            `/api/v1/admin/users/${user.id}/verification/resend`,
          );
      expect(configured.ok()).toBe(true);
      return { email, password };
    });
  },
});

export { expect };
export async function login(page: Page, user: User) {
  await page.goto(appUrl);
  await page.getByTestId("login-email").fill(user.email);
  await page.getByTestId("login-password").fill(user.password);
  await page.getByTestId("login-submit").click();
}
/** Start a new browser session through the real API for tests that need a
 * signed-in page. The context owns and rotates its own refresh cookie. */
export async function signInThroughApi(page: Page, user: User) {
  const response = await page.request.post(
    new URL("/api/v1/auth/login", appUrl).href,
    {
      data: user,
    },
  );
  expect(response.ok(), "could not start a browser session").toBe(true);
}
export async function loginState(
  playwright: PlaywrightApi,
  user: User,
  ip: string,
) {
  const request = await playwright.request.newContext({
    baseURL: instanceUrl,
    extraHTTPHeaders: { "X-Forwarded-For": ip },
  });
  try {
    const response = await request.post("/api/v1/auth/login", { data: user });
    expect(response.ok(), "could not prepare an app session").toBe(true);
    const { accessToken } = (await response.json()) as { accessToken: string };
    const storageState = await request.storageState();
    expect(
      storageState.cookies.length,
      "app login must supply session cookies",
    ).toBeGreaterThan(0);
    return { accessToken, storageState };
  } finally {
    await request.dispose();
  }
}

/**
 * Seed a fresh identity with one HTTP login. Setup uses the access token,
 * and the first browser context receives the refresh cookie from the same
 * login. Refresh cookies rotate, so subsequent contexts get a fresh login
 * and every test keeps its own identity.
 */
export async function prepareAppSession(
  playwright: PlaywrightApi,
  user: User,
  ip: string,
): Promise<AppSession> {
  const { accessToken, storageState } = await loginState(playwright, user, ip);
  let initialCookies = storageState.cookies;
  return {
    accessToken,
    openBrowserSession: async (page) => {
      const cookies = initialCookies;
      initialCookies = [];
      if (cookies.length > 0) await page.context().addCookies(cookies);
      else await signInThroughApi(page, user);
    },
  };
}

export async function enterCode(page: Page, code: string) {
  const inputs = page.getByTestId("email-verify-code").locator("input");
  for (let i = 0; i < code.length; i++) await inputs.nth(i).fill(code[i]);
  await page.getByTestId("email-verify-verify").click();
}

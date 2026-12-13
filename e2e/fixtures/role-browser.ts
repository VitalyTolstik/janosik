import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { expect, loginState, randomIp, test as authTest } from "./auth.js";
import { instanceUrl } from "../helpers/urls.js";

type Role = "OWNER" | "ADMIN" | "MEMBER" | "VIEWER";
type TestUser = { email: string; password: string };
type Actor = { email: string; api: APIRequestContext; context: BrowserContext };
type BrowserActor = { email: string; api: APIRequestContext; page: Page };

export const test = authTest.extend<
  { openRole: (role: Role) => Promise<BrowserActor> },
  { getRole: (role: Role, create: () => Promise<TestUser>) => Promise<Actor> }
>({
  getRole: [
    async ({ browser, playwright }, use) => {
      const sessions = new Map<Role, Promise<Actor>>();

      const start = async (create: () => Promise<TestUser>) => {
        const user = await create();
        const headers = { "X-Forwarded-For": randomIp() };
        const { accessToken, storageState } = await loginState(
          playwright,
          user,
          headers["X-Forwarded-For"],
        );
        const context = await browser.newContext({
          extraHTTPHeaders: headers,
          locale: "en-US",
          storageState,
        });
        try {
          const api = await playwright.request.newContext({
            baseURL: instanceUrl,
            extraHTTPHeaders: {
              ...headers,
              Authorization: `Bearer ${accessToken}`,
            },
          });
          return { email: user.email, api, context };
        } catch (error) {
          await context.close();
          throw error;
        }
      };

      try {
        await use((role, create) => {
          const existing = sessions.get(role);
          if (existing) return existing;
          const session = start(create);
          sessions.set(role, session);
          return session;
        });
      } finally {
        for (const result of await Promise.allSettled(sessions.values())) {
          if (result.status === "fulfilled") {
            await result.value.context.close();
            await result.value.api.dispose();
          }
        }
      }
    },
    { scope: "worker" },
  ],
  openRole: async ({ getRole, createUser }, use) => {
    const pages: Page[] = [];
    try {
      await use(async (role) => {
        const { email, api, context } = await getRole(role, createUser);
        // Keep the worker's cookie jar so the next page has the rotated
        // refresh token. Every test opens its own page and board.
        const page = await context.newPage();
        pages.push(page);
        return { email, api, page };
      });
    } finally {
      await Promise.all(pages.map((page) => page.close()));
    }
  },
});

export { expect };

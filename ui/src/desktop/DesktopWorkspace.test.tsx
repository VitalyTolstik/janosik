import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { desktopPanel, fixture, openDesktop } from "./card-test-fixture";

vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
});
vi.mock("@/utils/client-transport", () => import("./transport"));
vi.mock("@/utils/browser-diagnostics", () => import("./local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("./local-errors"));

afterAll(() => vi.unstubAllEnvs());
afterEach(() => {
  api.clearAccessToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps ordinary card navigation and hides new-tab actions in both Lite menus", async () => {
  await openDesktop(fixture().handle);
  const title = screen.getByTestId("card-title");
  const user = userEvent.setup();
  fireEvent.contextMenu(title);
  await screen.findByTestId("ctx-copy-link");
  expect(screen.queryByTestId("ctx-open-new-tab")).toBeNull();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByTestId("ctx-copy-link")).toBeNull());
  await user.click(title);
  const dialog = await desktopPanel();
  await user.click(
    within(dialog).getByRole("button", { name: "Card actions" }),
  );
  await screen.findByRole("menuitem", { name: "Copy card link" });
  expect(
    screen.queryByRole("menuitem", { name: "Open in new tab" }),
  ).toBeNull();
});

it("opens Recently deleted from the workspace and restores a board item over the local transport", async () => {
  const server = fixture();
  const paths: string[] = [];
  let restored = false;
  const page = { retentionDays: 30, limit: 200, truncated: false };
  await openDesktop((input, init) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path === "/api/v1/boards/deleted") {
      return Promise.resolve(Response.json({ ...page, items: [] }));
    }
    if (path === "/api/v1/boards/b/deleted") {
      return Promise.resolve(
        Response.json({
          ...page,
          items: restored
            ? []
            : [
                {
                  id: "old-comment",
                  type: "comments",
                  title: "Old comment",
                  deletedAt: Date.now(),
                  purgeAt: Date.now() + 86_400_000,
                },
              ],
        }),
      );
    }
    if (path === "/api/v1/boards/b/deleted/comments/old-comment/restore") {
      expect(init?.method).toBe("POST");
      restored = true;
      return Promise.resolve(Response.json({ status: "ok" }));
    }
    return server.handle(input, init);
  });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Recently deleted" }));
  await user.click(
    await screen.findByRole("button", { name: "Restore Old comment" }),
  );
  await waitFor(() => expect(screen.queryByText("Old comment")).toBeNull());
  expect(
    screen.getByText(
      "No deleted boards or items to show in the retention window.",
    ),
  ).toBeVisible();
  expect(paths).toContain("/api/v1/boards/deleted");
  expect(restored).toBe(true);
});

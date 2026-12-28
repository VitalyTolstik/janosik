import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useSearchParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, ApiError } from "@/api/client";
import { AuthProvider } from "@/auth/AuthContext";
import { AccountPanel } from "@/components/account/AccountPanel";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { FakeServer } from "@/test/fake-server";
import {
  isAccountSection,
  isAccountView,
  type AccountSection,
  type AccountView,
} from "@/utils/account-nav";

/**
 * Account workspace panel (TASK-36.1, RP-08): the routed panel hosts the six
 * sections, nested forms replace the section in place (their state travels in
 * the URL), and sign-out confirms inline in the rail.
 */

function AccountRoute() {
  const [params] = useSearchParams();
  const requested = params.get("account");
  const requestedView = params.get("accountView");
  const section: AccountSection = isAccountSection(requested)
    ? requested
    : "profile";
  const view: AccountView | null = isAccountView(requestedView)
    ? requestedView
    : null;
  return (
    <AccountPanel section={section} view={view} tokenId={params.get("token")} />
  );
}

function renderPanel(
  server: FakeServer,
  entry = "/board/b-1?account=profile",
  handler: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response> = server.handle,
) {
  vi.stubGlobal("fetch", handler);
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <I18nProvider>
          <TooltipProvider>
            <ToastProvider>
              <AuthProvider>
                <MemoryRouter initialEntries={[entry]}>
                  <AccountRoute />
                </MemoryRouter>
              </AuthProvider>
            </ToastProvider>
          </TooltipProvider>
        </I18nProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

describe("AccountPanel (TASK-36.1, RP-08)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("stays hidden without a session", async () => {
    const server = new FakeServer();
    server.refreshValid = false;

    renderPanel(server);

    await waitFor(() =>
      expect(
        server.requests.some((r) => r.path === "/api/v1/auth/refresh"),
      ).toBe(true),
    );
    expect(screen.queryByTestId("account-panel")).toBeNull();
  });

  it("shows who is signed in and opens on the profile section", async () => {
    const server = new FakeServer();
    renderPanel(server);

    const panel = await screen.findByTestId("account-panel");
    expect(within(panel).getByText("Admin")).toBeInTheDocument();
    expect(within(panel).getByText("admin@example.com")).toBeInTheDocument();
    expect(screen.getByTestId("account-profile")).toBeInTheDocument();
    expect(screen.getByText(/With Janosik since/)).toBeInTheDocument();
  });

  it("lists the panel sections and switches between them through the URL", async () => {
    const server = new FakeServer();
    renderPanel(server);
    await screen.findByTestId("account-panel");

    for (const section of [
      "security",
      "tokens",
      "preferences",
      "data",
      "profile",
    ] as const) {
      await userEvent.click(screen.getByTestId(`account-nav-${section}`));
      expect(screen.getByTestId(`account-${section}`)).toBeInTheDocument();
      expect(screen.getByTestId(`account-nav-${section}`)).toHaveAttribute(
        "aria-current",
        "page",
      );
    }
    // The agents console is its own header destination (TASK-166.13); the
    // panel only offers the personal sections, no duplicate rail tab.
    expect(screen.queryByTestId("account-nav-agents")).toBeNull();
  });

  it("retains the unsaved profile when cancelling a nested email change", async () => {
    const server = new FakeServer();
    renderPanel(server);
    await screen.findByTestId("account-profile");
    const name = screen.getByTestId("account-display-name");
    await userEvent.clear(name);
    await userEvent.type(name, "Unsaved name");

    await userEvent.click(screen.getByTestId("account-email-change"));

    expect(screen.getByTestId("email-change-view")).toBeInTheDocument();
    expect(screen.queryByTestId("account-profile")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.getByTestId("account-profile")).toBeInTheDocument();
    expect(screen.queryByTestId("email-change-view")).toBeNull();
    expect(screen.getByTestId("account-display-name")).toHaveValue(
      "Unsaved name",
    );
    expect(screen.getByTestId("account-profile-save")).toBeEnabled();
  });

  it("opens the key create and edit views nested in the tokens section", async () => {
    const server = new FakeServer();
    server.apiTokens.push({
      id: "token-1",
      name: "Release bot",
      createdAt: Date.UTC(2026, 0, 1),
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
      boardId: null,
      readOnly: false,
      rateLimitPerMinute: null,
      scopePreset: "worker",
      trustedCi: false,
      individualPausedAt: null,
      individualPausedBy: null,
      individualPausedReason: null,
      stopAllPausedAt: null,
      stopAllPausedBy: null,
      paused: false,
      effectiveTokenScope: "worker",
    });
    renderPanel(server, "/board/b-1?account=tokens", async (input, init) => {
      if (
        init?.method === "PATCH" &&
        String(input).endsWith("/users/me/tokens/token-1")
      ) {
        Object.assign(server.apiTokens[0], JSON.parse(String(init.body)));
        return Response.json(server.apiTokens[0]);
      }
      return server.handle(input, init);
    });
    await screen.findByTestId("account-tokens");

    await userEvent.click(screen.getByTestId("token-create"));
    expect(screen.getByTestId("token-create-view")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("account-tokens")).toBeInTheDocument();

    const row = await screen.findByTestId("token-row");
    await userEvent.click(within(row).getByTestId("token-edit"));
    expect(await screen.findByTestId("token-edit-view")).toBeInTheDocument();
    expect(await screen.findByTestId("token-edit-name")).toHaveValue(
      "Release bot",
    );
    await userEvent.click(screen.getByTestId("token-edit-cancel"));
    expect(screen.getByTestId("account-tokens")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("token-edit")).toHaveFocus());

    await userEvent.click(screen.getByTestId("token-edit"));
    const name = await screen.findByTestId("token-edit-name");
    await userEvent.clear(name);
    await userEvent.type(name, "Updated release bot");
    await userEvent.click(screen.getByTestId("token-edit-save"));
    expect(await screen.findByText("Updated release bot")).toBeVisible();
    await waitFor(() => expect(screen.getByTestId("token-edit")).toHaveFocus());

    await userEvent.click(screen.getByTestId("token-edit"));
    await screen.findByTestId("token-edit-name");
    server.apiTokens[0].revokedAt = Date.now();
    act(() => window.dispatchEvent(new Event("focus")));
    expect(
      await screen.findByText(
        "This API key has been revoked and can no longer be edited.",
      ),
    ).toBeVisible();
    expect(screen.queryByTestId("token-edit-save")).not.toBeInTheDocument();
  });

  it("moves to the keys section when a surface asks for the API keys", async () => {
    const server = new FakeServer();
    renderPanel(server);
    await screen.findByTestId("account-profile");

    act(() => {
      window.dispatchEvent(new Event("janosik:open-api-keys"));
    });

    expect(await screen.findByTestId("account-tokens")).toBeInTheDocument();
    expect(screen.getByTestId("account-nav-tokens")).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("signs out only after the inline confirmation", async () => {
    const server = new FakeServer();
    renderPanel(server);
    await screen.findByTestId("account-panel");

    await userEvent.click(screen.getByTestId("account-logout"));

    const confirm = await screen.findByTestId("account-logout-confirm");
    expect(confirm).toHaveTextContent("admin@example.com");
    expect(server.requests.some((r) => r.path === "/api/v1/auth/logout")).toBe(
      false,
    );

    await userEvent.click(
      within(confirm).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByTestId("account-logout-confirm")).toBeNull();
    expect(screen.getByTestId("account-logout")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("account-logout"));
    await userEvent.click(
      within(await screen.findByTestId("account-logout-confirm")).getByRole(
        "button",
        { name: "Sign out" },
      ),
    );

    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/auth/logout",
        body: {},
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("account-panel")).toBeNull(),
    );
  });

  it("saves the display name from the nested panel", async () => {
    const server = new FakeServer();
    renderPanel(server);
    await screen.findByTestId("account-profile");

    const name = screen.getByTestId("account-display-name");
    await userEvent.clear(name);
    await userEvent.type(name, "Vera");
    await userEvent.click(screen.getByTestId("avatar-color-teal"));
    await userEvent.click(screen.getByTestId("account-profile-save"));

    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "PATCH",
        path: "/api/v1/users/me",
        body: {
          displayName: "Vera",
          avatarColor: "teal",
          notifyDigest: true,
        },
      }),
    );
    expect(server.account.displayName).toBe("Vera");
    expect(server.account.avatarColor).toBe("teal");
  });

  it("shows when a rate-limited profile can be saved again and retains its draft", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = new FakeServer();
    const saveProfile = api.updateProfile.bind(api);
    let blocked = true;
    const update = vi
      .spyOn(api, "updateProfile")
      .mockImplementation(async (patch) => {
        if (blocked && patch.displayName === "Retained draft")
          throw new ApiError(429, { code: "free_write_rate", retryAfter: 3 });
        return saveProfile(patch);
      });
    const submissions = () =>
      update.mock.calls.filter(
        ([patch]) => patch.displayName === "Retained draft",
      );
    renderPanel(server);

    const name = await screen.findByTestId("account-display-name");
    fireEvent.change(name, { target: { value: "Retained draft" } });
    const save = screen.getByTestId("account-profile-save");
    await act(async () => {
      fireEvent.submit(save.closest("form")!);
    });
    expect(submissions()).toHaveLength(1);
    expect(await screen.findByText(/save again in 3 s/)).toBeVisible();
    expect(save).toBeDisabled();
    expect(name).toHaveValue("Retained draft");
    vi.setSystemTime(Date.now() + 2000);
    expect(await screen.findByText(/save again in 1 s/)).toBeVisible();
    expect(submissions()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1000);
    await waitFor(() => expect(save).toBeEnabled());
    blocked = false;
    fireEvent.submit(save.closest("form")!);
    await waitFor(() =>
      expect(server.account.displayName).toBe("Retained draft"),
    );
    expect(submissions()).toHaveLength(2);
  });
});

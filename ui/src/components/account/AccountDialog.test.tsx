import type { ReactNode } from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/api/client";
import { AuthProvider } from "@/auth/AuthContext";
import { AccountDialog } from "@/components/account/AccountDialog";
import { ToastProvider } from "@/components/Toast";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { FakeServer } from "@/test/fake-server";

/**
 * Account panel (TASK-36.1): the header trigger replaces the old sign-out
 * button; the dialog hosts the profile, security, API-key and preference
 * sections, and sign-out moved to the rail behind the usual confirmation.
 */

function renderAccount(
  server: FakeServer,
  handler: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response> = server.handle,
  entry: string | string[] = "/",
  before?: ReactNode,
) {
  const entries = Array.isArray(entry) ? entry : [entry];
  vi.stubGlobal("fetch", handler);
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <I18nProvider>
          <TooltipProvider>
            <ToastProvider>
              <AuthProvider>
                <MemoryRouter
                  initialEntries={entries}
                  initialIndex={entries.length - 1}
                >
                  {before}
                  <AccountDialog />
                  <HistoryProbe />
                </MemoryRouter>
              </AuthProvider>
            </ToastProvider>
          </TooltipProvider>
        </I18nProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

function OlderDialog() {
  return (
    <Dialog open>
      <DialogContent data-testid="unrelated-dialog">
        <DialogTitle>Token info</DialogTitle>
      </DialogContent>
    </Dialog>
  );
}

function HistoryProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <span data-testid="account-location">
        {location.pathname}
        {location.search}
      </span>
      <button type="button" onClick={() => navigate(-1)}>
        back
      </button>
    </div>
  );
}

async function openPanel(server: FakeServer) {
  renderAccount(server);
  const trigger = await screen.findByTestId("account-trigger");
  await userEvent.click(trigger);
  return await screen.findByTestId("account-dialog");
}

describe("AccountDialog (TASK-36.1)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("stays hidden without a session", async () => {
    const server = new FakeServer();
    server.refreshValid = false;

    renderAccount(server);

    await waitFor(() =>
      expect(
        server.requests.some((r) => r.path === "/api/v1/auth/refresh"),
      ).toBe(true),
    );
    expect(screen.queryByTestId("account-trigger")).toBeNull();
  });

  it("shows who is signed in and opens on the profile section", async () => {
    const server = new FakeServer();

    const panel = await openPanel(server);

    expect(within(panel).getByText("Admin")).toBeInTheDocument();
    expect(within(panel).getByText("admin@example.com")).toBeInTheDocument();
    expect(screen.getByTestId("account-profile")).toBeInTheDocument();
    expect(screen.getByText(/With Janosik since/)).toBeInTheDocument();
  });

  it("saves the display name and avatar color and updates the header", async () => {
    const server = new FakeServer();
    await openPanel(server);

    const name = screen.getByTestId("account-display-name");
    await userEvent.clear(name);
    await userEvent.type(name, "Vera");
    await userEvent.click(screen.getByTestId("avatar-color-teal"));
    await userEvent.click(screen.getByTestId("account-profile-save"));

    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "PATCH",
        path: "/api/v1/users/me",
        body: { displayName: "Vera", avatarColor: "teal", notifyDigest: true },
      }),
    );
    expect(server.account.displayName).toBe("Vera");
    expect(server.account.avatarColor).toBe("teal");

    // The header trigger is part of the same auth state: new name, new color.
    const trigger = screen.getByTestId("account-trigger");
    await waitFor(() => expect(trigger).toHaveAccessibleName(/Vera/));
    expect(trigger.querySelector("[data-testid='user-avatar']")).toHaveClass(
      "bg-teal",
    );
    // Avatar-only trigger: the name is not visible text in the header.
    expect(trigger).not.toHaveTextContent("Vera");
  });

  it("saves the immediate attention email opt-out through the dedicated endpoint", async () => {
    const server = new FakeServer();
    await openPanel(server);
    const attention = screen.getByTestId("account-notify-attention");
    expect(attention).toBeChecked();

    await userEvent.click(attention);
    await userEvent.click(screen.getByTestId("account-profile-save"));

    await waitFor(() => expect(server.account.notifyAttention).toBe(false));
    expect(server.requests).toContainEqual({
      method: "PATCH",
      path: "/api/v1/users/me/notification-settings",
      body: { notifyAttention: false },
    });
    // The attention switch must not ride along in the profile write.
    expect(
      server.requests.some(
        (request) =>
          request.method === "PATCH" &&
          request.path === "/api/v1/users/me" &&
          Object.prototype.hasOwnProperty.call(
            (request.body ?? {}) as Record<string, unknown>,
            "notifyAttention",
          ),
      ),
    ).toBe(false);
    expect(attention).not.toBeChecked();
  });

  it("loads the attention opt-out from the session", async () => {
    const server = new FakeServer();
    server.account.notifyAttention = false;
    await openPanel(server);

    expect(screen.getByTestId("account-notify-attention")).not.toBeChecked();
  });

  it("reverts the attention switch when the server refuses the save", async () => {
    const server = new FakeServer();
    renderAccount(server, async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notification-settings") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return server.handle(input, init);
    });
    await userEvent.click(await screen.findByTestId("account-trigger"));
    const attention = await screen.findByTestId("account-notify-attention");
    expect(attention).toBeChecked();

    await userEvent.click(attention);
    expect(attention).not.toBeChecked();
    await userEvent.click(screen.getByTestId("account-profile-save"));

    expect(
      await screen.findByText("Could not save the attention email setting"),
    ).toBeVisible();
    await waitFor(() => expect(attention).toBeChecked());
    expect(server.account.notifyAttention).toBe(true);
  });

  it("keeps a saved profile change when the attention setting fails", async () => {
    const server = new FakeServer();
    renderAccount(server, async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notification-settings") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return server.handle(input, init);
    });
    await userEvent.click(await screen.findByTestId("account-trigger"));
    const name = screen.getByTestId("account-display-name");
    await userEvent.clear(name);
    await userEvent.type(name, "Vera");
    const attention = screen.getByTestId("account-notify-attention");
    await userEvent.click(attention);
    await userEvent.click(screen.getByTestId("account-profile-save"));

    expect(
      await screen.findByText("Could not save the attention email setting"),
    ).toBeVisible();
    await waitFor(() => expect(server.account.displayName).toBe("Vera"));
    // The successful profile write reached the header even though the
    // follow-up settings write was refused.
    expect(screen.getByTestId("account-trigger")).toHaveAccessibleName(/Vera/);
    expect(screen.getByTestId("account-trigger")).not.toHaveTextContent("Vera");
    await waitFor(() => expect(attention).toBeChecked());
  });

  it("re-enables the attention switch after it was disabled", async () => {
    const server = new FakeServer();
    server.account.notifyAttention = false;
    await openPanel(server);
    const attention = screen.getByTestId("account-notify-attention");
    expect(attention).not.toBeChecked();

    await userEvent.click(attention);
    await userEvent.click(screen.getByTestId("account-profile-save"));

    await waitFor(() => expect(server.account.notifyAttention).toBe(true));
    expect(server.requests).toContainEqual({
      method: "PATCH",
      path: "/api/v1/users/me/notification-settings",
      body: { notifyAttention: true },
    });
    // The returned setting is adopted into the auth state: reopening the
    // panel must show the enabled switch, not the pre-save value.
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByTestId("account-dialog")).toBeNull(),
    );
    await userEvent.click(screen.getByTestId("account-trigger"));
    expect(await screen.findByTestId("account-notify-attention")).toBeChecked();
  });

  it("saves the mention email opt-out through the dedicated endpoint", async () => {
    const server = new FakeServer();
    await openPanel(server);
    const mentions = screen.getByTestId("account-notify-mentions");
    expect(mentions).toBeChecked();

    await userEvent.click(mentions);
    await userEvent.click(screen.getByTestId("account-profile-save"));

    await waitFor(() => expect(server.account.notifyMentions).toBe(false));
    expect(server.requests).toContainEqual({
      method: "PATCH",
      path: "/api/v1/users/me/notification-settings",
      body: { notifyMentions: false },
    });
    // A settings-only change must not put the mention switch in the profile
    // write (the app may still adopt the locale through that route).
    expect(
      server.requests.some(
        (request) =>
          request.method === "PATCH" &&
          request.path === "/api/v1/users/me" &&
          Object.prototype.hasOwnProperty.call(
            (request.body ?? {}) as Record<string, unknown>,
            "notifyMentions",
          ),
      ),
    ).toBe(false);
    expect(mentions).not.toBeChecked();

    // The auth state adopted the server value: reopening the panel keeps the
    // opt-out instead of flashing the default back on.
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByTestId("account-dialog")).toBeNull(),
    );
    await userEvent.click(screen.getByTestId("account-trigger"));
    expect(
      await screen.findByTestId("account-notify-mentions"),
    ).not.toBeChecked();
  });

  it("loads the mention opt-out from the session", async () => {
    const server = new FakeServer();
    server.account.notifyMentions = false;
    await openPanel(server);

    expect(screen.getByTestId("account-notify-mentions")).not.toBeChecked();
    expect(screen.getByTestId("account-notify-attention")).toBeChecked();
  });

  it("reverts the mention switch when the server refuses the save", async () => {
    const server = new FakeServer();
    renderAccount(server, async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notification-settings") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return server.handle(input, init);
    });
    await userEvent.click(await screen.findByTestId("account-trigger"));
    const mentions = await screen.findByTestId("account-notify-mentions");
    expect(mentions).toBeChecked();

    await userEvent.click(mentions);
    expect(mentions).not.toBeChecked();
    await userEvent.click(screen.getByTestId("account-profile-save"));

    expect(
      await screen.findByText("Could not save the mention email setting"),
    ).toBeVisible();
    await waitFor(() => expect(mentions).toBeChecked());
    expect(server.account.notifyMentions).toBe(true);
  });

  it("locks the attention switch while saving and adopts the server value", async () => {
    const server = new FakeServer();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderAccount(server, async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notification-settings") {
        await gate;
        // The UI must show what the server stored, even if that differs from
        // the value the click sent.
        return Response.json({
          notifyDigest: true,
          notifyAttention: true,
          notifyMentions: true,
        });
      }
      return server.handle(input, init);
    });
    await userEvent.click(await screen.findByTestId("account-trigger"));
    const attention = await screen.findByTestId("account-notify-attention");
    await userEvent.click(attention);
    expect(attention).not.toBeChecked();

    await userEvent.click(screen.getByTestId("account-profile-save"));
    await waitFor(() => expect(attention).toBeDisabled());
    expect(attention).not.toBeChecked();

    release();
    await waitFor(() => expect(attention).toBeChecked());
    expect(attention).not.toBeDisabled();
  });

  it("locks the mention switch while saving and adopts the server value", async () => {
    const server = new FakeServer();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderAccount(server, async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notification-settings") {
        await gate;
        // The server kept the setting on even though the click turned it off.
        return Response.json({
          notifyDigest: true,
          notifyAttention: true,
          notifyMentions: true,
        });
      }
      return server.handle(input, init);
    });
    await userEvent.click(await screen.findByTestId("account-trigger"));
    const mentions = await screen.findByTestId("account-notify-mentions");
    await userEvent.click(mentions);
    expect(mentions).not.toBeChecked();

    await userEvent.click(screen.getByTestId("account-profile-save"));
    await waitFor(() => expect(mentions).toBeDisabled());
    expect(mentions).not.toBeChecked();

    release();
    await waitFor(() => expect(mentions).toBeChecked());
    expect(mentions).not.toBeDisabled();
  });

  it("opens the panel on the section named by an account deep link", async () => {
    const server = new FakeServer();
    renderAccount(server, server.handle, "/board/b-1?account=tokens");

    expect(await screen.findByTestId("account-dialog")).toBeVisible();
    expect(await screen.findByTestId("account-tokens")).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId("account-nav-tokens")).toHaveFocus(),
    );
  });

  it("keeps the account deep link in step with the visible section", async () => {
    const server = new FakeServer();
    renderAccount(server, server.handle, "/board/b-1?account=tokens");
    expect(await screen.findByTestId("account-tokens")).toBeVisible();

    await userEvent.click(screen.getByTestId("account-nav-profile"));

    expect(screen.getByTestId("account-profile")).toBeVisible();
    expect(screen.getByTestId("account-location")).toHaveTextContent(
      "/board/b-1?account=profile",
    );
  });

  it("closes the deep-linked panel when Back removes the param", async () => {
    const server = new FakeServer();
    renderAccount(server, server.handle, [
      "/board/b-1",
      "/board/b-1?account=tokens",
    ]);

    expect(await screen.findByTestId("account-dialog")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "back", hidden: true }));

    await waitFor(() =>
      expect(screen.queryByTestId("account-dialog")).toBeNull(),
    );
    expect(screen.getByTestId("account-location")).toHaveTextContent(
      "/board/b-1",
    );
  });

  it("closes a deep-linked panel with Escape, clears the param and restores focus", async () => {
    const server = new FakeServer();
    renderAccount(server, server.handle, "/board/b-1?account=tokens");
    expect(await screen.findByTestId("account-dialog")).toBeVisible();

    await userEvent.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByTestId("account-dialog")).toBeNull(),
    );
    expect(screen.getByTestId("account-location")).toHaveTextContent(
      "/board/b-1",
    );
    await waitFor(() =>
      expect(screen.getByTestId("account-trigger")).toHaveFocus(),
    );
  });

  it("consumes a language handoff when the deep-linked panel closes", async () => {
    const server = new FakeServer();
    renderAccount(server, server.handle, "/board/b-1?lng=ru&account=tokens");
    expect(await screen.findByTestId("account-dialog")).toBeVisible();

    await userEvent.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByTestId("account-dialog")).toBeNull(),
    );
    expect(screen.getByTestId("account-location").textContent).toBe(
      "/board/b-1",
    );
  });

  it("switches between the sections without closing", async () => {
    const server = new FakeServer();
    await openPanel(server);

    await userEvent.click(screen.getByTestId("account-nav-tokens"));
    expect(screen.getByTestId("account-tokens")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("account-nav-preferences"));
    expect(screen.getByTestId("account-preferences")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("account-nav-security"));
    expect(screen.getByTestId("account-security")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("account-nav-profile"));
    expect(screen.getByTestId("account-profile")).toBeInTheDocument();
  });

  it("reveals and focuses the active mobile rail tab, with edge cues", async () => {
    const scrolled: Element[] = [];
    const scrollOptions: Array<ScrollIntoViewOptions | undefined> = [];
    const scrollIntoView = vi.fn(function (
      this: Element,
      options?: ScrollIntoViewOptions,
    ) {
      scrolled.push(this);
      scrollOptions.push(options);
    });
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const server = new FakeServer();
    renderAccount(server, server.handle, "/board/b-1?account=tokens");

    await screen.findByTestId("account-dialog");
    const tokensTab = await screen.findByTestId("account-nav-tokens");
    await waitFor(() => expect(scrolled).toContain(tokensTab));
    await waitFor(() => expect(tokensTab).toHaveFocus());
    expect(tokensTab).toHaveAttribute("aria-current", "page");
    expect(tokensTab).toHaveClass("max-lg:min-h-11");
    const nav = tokensTab.closest("nav")!;
    expect(nav).toHaveClass("overflow-x-auto");

    // Sign out is pinned outside the horizontal scroller at 390, so it is
    // reachable while Tokens or Data is active.
    const logout = screen.getByTestId("account-logout");
    const rail = screen.getByTestId("account-rail");
    expect(rail).toContainElement(logout);
    expect(nav).not.toContainElement(logout);
    expect(logout).toHaveClass("max-lg:min-h-11");

    await userEvent.click(screen.getByTestId("account-nav-data"));
    const dataTab = await screen.findByTestId("account-nav-data");
    await waitFor(() => expect(dataTab).toHaveFocus());
    expect(dataTab).toHaveAttribute("aria-current", "page");
    expect(tokensTab).not.toHaveAttribute("aria-current");
    await waitFor(() => expect(scrolled).toContain(dataTab));
    expect(scrollOptions[scrollOptions.length - 1]).toEqual({
      block: "nearest",
      inline: "center",
    });

    // Simulate the real rail: the right cue shows while content continues,
    // and swaps to the left cue once scrolled to the end.
    Object.defineProperty(nav, "clientWidth", {
      configurable: true,
      value: 364,
    });
    Object.defineProperty(nav, "scrollWidth", {
      configurable: true,
      value: 736,
    });
    Object.defineProperty(nav, "scrollLeft", {
      configurable: true,
      writable: true,
      value: 0,
    });
    fireEvent.scroll(nav);
    expect(
      await screen.findByTestId("account-nav-overflow"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("account-nav-overflow-start")).toBeNull();

    nav.scrollLeft = 372;
    fireEvent.scroll(nav);
    await waitFor(() =>
      expect(screen.queryByTestId("account-nav-overflow")).toBeNull(),
    );
    expect(screen.getByTestId("account-nav-overflow-start")).toBeVisible();

    // Reopening on Data must reveal and focus the same section again. The
    // portal remounts, so hold the new tab node rather than the old one.
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByTestId("account-dialog")).toBeNull(),
    );
    await userEvent.click(screen.getByTestId("account-trigger"));
    const reopened = await screen.findByTestId("account-dialog");
    const reopenedTab = await screen.findByTestId("account-nav-data");
    await waitFor(() => expect(scrolled).toContain(reopenedTab));
    await waitFor(() => expect(reopenedTab).toHaveFocus());
    expect(within(reopened).getByTestId("account-data")).toBeVisible();
  });

  it("closes on Escape when an unrelated dialog is underneath", async () => {
    const server = new FakeServer();
    renderAccount(
      server,
      server.handle,
      "/board/b-1?account=tokens",
      <OlderDialog />,
    );

    expect(await screen.findByTestId("account-dialog")).toBeVisible();
    expect(screen.getByTestId("unrelated-dialog")).toBeVisible();

    await userEvent.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByTestId("account-dialog")).toBeNull(),
    );
    expect(screen.getByTestId("unrelated-dialog")).toBeVisible();
  });

  it("returns focus to a nested dialog opener and closes only the top layer", async () => {
    const server = new FakeServer();
    await openPanel(server);
    await userEvent.click(screen.getByTestId("account-nav-tokens"));
    const create = screen.getByTestId("token-create");
    await userEvent.click(create);
    expect(await screen.findByTestId("token-dialog")).toBeVisible();

    await userEvent.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByTestId("token-dialog")).toBeNull(),
    );
    expect(screen.getByTestId("account-dialog")).toBeVisible();
    await waitFor(() => expect(create).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByTestId("account-dialog")).toBeNull(),
    );
  });

  it("returns focus to the email-change opener after Cancel", async () => {
    const server = new FakeServer();
    await openPanel(server);
    const opener = screen.getByTestId("account-email-change");
    await userEvent.click(opener);
    const dialog = await screen.findByTestId("email-change-dialog");

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );

    await waitFor(() =>
      expect(screen.queryByTestId("email-change-dialog")).toBeNull(),
    );
    expect(screen.getByTestId("account-dialog")).toBeVisible();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("signs out only after the confirmation", async () => {
    const server = new FakeServer();
    await openPanel(server);

    await userEvent.click(screen.getByTestId("account-logout"));

    const confirm = await screen.findByRole("dialog", { name: "Sign out?" });
    expect(confirm).toHaveTextContent("admin@example.com");
    expect(server.requests.some((r) => r.path === "/api/v1/auth/logout")).toBe(
      false,
    );

    await userEvent.click(
      within(confirm).getByRole("button", { name: "Sign out" }),
    );

    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/auth/logout",
        body: {},
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("account-trigger")).toBeNull(),
    );
  });
});

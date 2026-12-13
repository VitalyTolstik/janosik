import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";

import type { AuthUserDto } from "@janosik/shared";
import { api } from "@/api/client";
import { AuthProvider } from "@/auth/AuthContext";
import { LoginPage } from "@/components/auth/LoginPage";
import { I18nProvider } from "@/i18n";

const user: AuthUserDto = {
  id: "u-1",
  email: "admin@example.com",
  displayName: "Admin",
  avatarColor: null,
  avatarPath: null,
  createdAt: 0,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function pathOf(input: RequestInfo | URL): string {
  return new URL(
    typeof input === "string" ? input : input.toString(),
    "http://api.test",
  ).pathname;
}

function CurrentLocation() {
  const { pathname, search, hash } = useLocation();
  return <output data-testid="location">{pathname + search + hash}</output>;
}

function renderPage(initialEntries: string[] = ["/"]) {
  return render(
    <I18nProvider>
      <MemoryRouter initialEntries={initialEntries}>
        <AuthProvider>
          <LoginPage />
          <CurrentLocation />
        </AuthProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
}

function submit(email: string, password: string) {
  fireEvent.change(screen.getByTestId("login-email"), {
    target: { value: email },
  });
  fireEvent.change(screen.getByTestId("login-password"), {
    target: { value: password },
  });
  fireEvent.click(screen.getByTestId("login-submit"));
}

beforeEach(() => {
  // Server mode: the client talks to the stubbed fetch below. The default
  // answers the boot refresh with 401 so it cannot keep the shared auth
  // queue busy while a test renders and immediately ends.
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (pathOf(input).endsWith("/auth/refresh")) {
      return json({ message: "Unauthorized" }, 401);
    }
    return json({ providers: [] });
  });
  api.clearAccessToken();
  api.onAuthLost = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("LoginPage", () => {
  it("opens password recovery with the email entered on sign-in", () => {
    renderPage();
    fireEvent.change(screen.getByTestId("login-email"), {
      target: { value: "person@example.com" },
    });
    fireEvent.click(screen.getByTestId("forgot-password"));
    expect(screen.getByTestId("recovery-email")).toHaveValue(
      "person@example.com",
    );
    expect(screen.queryByTestId("login-password")).toBeNull();
  });

  it("shows a recovery-specific error when the request fails", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/password/reset/request")) {
        return json({ message: "Not Found" }, 404);
      }
      return json({ providers: [] });
    });
    renderPage();
    fireEvent.click(screen.getByTestId("forgot-password"));
    fireEvent.change(screen.getByTestId("recovery-email"), {
      target: { value: "person@example.com" },
    });
    fireEvent.click(screen.getByTestId("recovery-submit"));
    expect(await screen.findByTestId("recovery-error")).toHaveTextContent(
      "Could not recover your password — please try again.",
    );
  });

  it("returns from password recovery to the sign-in form", () => {
    renderPage();
    fireEvent.click(screen.getByTestId("forgot-password"));
    fireEvent.click(screen.getByTestId("recovery-back"));
    expect(screen.getByTestId("login-password")).toBeInTheDocument();
    expect(screen.queryByTestId("recovery-email")).toBeNull();
  });

  it("links to an explicit local preview without sending the sign-in URL", async () => {
    vi.stubEnv("VITE_DEV_SITE_PORT", "4321");
    renderPage(["/board/private?card=example"]);
    const link = await screen.findByTestId("auth-back-to-site");
    expect(link).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(link).toHaveAttribute("href", "http://localhost:4321/");
  });

  it.each([null, "https://example.org/help/"])(
    "has no site return link on sign-in or registration with %s",
    async (docsBaseUrl) => {
      const config = vi.spyOn(api, "authConfig").mockResolvedValue({
        allowRegistration: true,
        allowPublicShares: true,
        docsBaseUrl,
        limits: { boards: null, importBytes: 1024 },
      });
      try {
        renderPage();
        await waitFor(() => expect(config).toHaveBeenCalled());
        expect(screen.queryByTestId("auth-back-to-site")).toBeNull();
        fireEvent.click(screen.getByTestId("login-toggle"));
        expect(screen.getByTestId("login-display-name")).toBeInTheDocument();
        expect(screen.queryByTestId("auth-back-to-site")).toBeNull();
      } finally {
        config.mockRestore();
      }
    },
  );

  it("keeps response metadata and raw failures out of registration errors", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/register")) {
        return Response.json(
          { message: "private-server-message", requestId: "register-body-id" },
          { status: 409, headers: { "X-Request-Id": "register-header-id" } },
        );
      }
      return json({ message: "Unauthorized" }, 401);
    });

    renderPage(["/board/private?account=profile&mode=register"]);
    submit("person@example.com", "valid-example-password");
    expect(await screen.findByTestId("login-error")).toBeVisible();
    expect(screen.getByTestId("login-submit")).toBeEnabled();
    expect(document.body.innerHTML).not.toMatch(
      /private-server-message|register-body-id|register-header-id|support-request-id|copy support code/i,
    );
  });

  it("shows a localized error for wrong credentials", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/refresh")) {
        return json({ message: "Unauthorized" }, 401);
      }
      return json({ message: "Invalid credentials" }, 401);
    });

    renderPage();
    submit("admin@example.com", "wrong-password");
    const error = await screen.findByTestId("login-error");
    expect(error.textContent).not.toBe("");
    expect(api.getAccessToken()).toBeNull();
  });

  it.each([
    ["login", 403, "This account is disabled."],
    ["login", 503, "Sign-in is temporarily unavailable."],
    ["register", 403, "Registration is closed."],
    ["register", 503, "Registration is temporarily unavailable."],
  ])(
    "maps a %s %s response to its localized explanation",
    async (mode, status, message) => {
      vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
        if (pathOf(input).endsWith("/auth/config"))
          return json({ allowRegistration: true });
        if (pathOf(input).endsWith("/auth/oauth/providers"))
          return json({ providers: [] });
        if (pathOf(input).endsWith(`/auth/${mode}`)) return json({}, status);
        return json({}, 401);
      });

      renderPage([mode === "register" ? "/?mode=register" : "/"]);
      submit("admin@example.com", "password123");
      expect(await screen.findByTestId("login-error")).toHaveTextContent(
        message,
      );
    },
  );

  it("reports an unreachable server", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });

    renderPage();
    submit("admin@example.com", "password123");
    const error = await screen.findByTestId("login-error");
    expect(error.textContent).not.toBe("");
  });

  it("names the wait when the address is locked after failed sign-ins", async () => {
    let retryAfter = 42;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/login")) {
        return json(
          {
            message: "Too many failed sign-in attempts",
            code: "login_backoff",
            retryAfter,
          },
          429,
        );
      }
      return json({ message: "Unauthorized" }, 401);
    });

    renderPage();
    submit("admin@example.com", "wrong-password");
    expect(await screen.findByTestId("login-error")).toHaveTextContent(
      "Too many failed attempts — try again in 42 s",
    );

    retryAfter = 125;
    submit("admin@example.com", "wrong-password");
    await waitFor(() =>
      expect(screen.getByTestId("login-error")).toHaveTextContent(
        "Too many failed attempts — try again in 3 min",
      ),
    );
  });

  it("registers from the same screen and starts the session", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/refresh")) {
        return json({ message: "Unauthorized" }, 401);
      }
      return json({ accessToken: "access-1", user });
    });

    renderPage();
    fireEvent.click(screen.getByTestId("login-toggle"));
    expect(screen.getByTestId("login-display-name")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("login-display-name"), {
      target: { value: "Admin" },
    });
    submit("admin@example.com", "password123");
    await waitFor(() => expect(api.getAccessToken()).toBe("access-1"));
    expect(screen.queryByTestId("login-error")).toBeNull();
  });

  it("opens on the register form when the URL asks for it (?mode=register)", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/oauth/providers")) {
        return json({ providers: [] });
      }
      return json({ message: "Unauthorized" }, 401);
    });

    renderPage(["/?mode=register"]);
    expect(screen.getByTestId("login-display-name")).toBeInTheDocument();
  });

  it("hides the register form when the server closes sign-up (TASK-38a)", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/config")) {
        return json({ allowRegistration: false, allowPublicShares: true });
      }
      return json({ providers: [] });
    });

    renderPage();
    await waitFor(() =>
      expect(screen.queryByTestId("login-toggle")).toBeNull(),
    );
    expect(screen.queryByTestId("login-display-name")).toBeNull();
  });

  it("renders a start link for every enabled OAuth provider (TASK-54)", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/refresh")) {
        return json({ message: "Unauthorized" }, 401);
      }
      if (pathOf(input).endsWith("/auth/oauth/providers")) {
        return json({
          providers: [
            { id: "google", label: "Google" },
            { id: "yandex", label: "Яндекс" },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });

    renderPage(["/board/b-1?card=c-1#details"]);
    const google = await screen.findByTestId("login-oauth-google");
    expect(google).toHaveClass("max-lg:min-h-11");
    expect(google.closest("a")).toHaveAttribute(
      "href",
      "http://api.test/api/v1/auth/oauth/google/start?returnTo=%2Fboard%2Fb-1%3Fcard%3Dc-1%23details",
    );
    expect(
      screen.getByTestId("login-oauth-yandex").closest("a"),
    ).toHaveAttribute(
      "href",
      "http://api.test/api/v1/auth/oauth/yandex/start?returnTo=%2Fboard%2Fb-1%3Fcard%3Dc-1%23details",
    );
  });

  it("renders no OAuth buttons when no provider is enabled", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/oauth/providers")) {
        return json({ providers: [] });
      }
      return json({ message: "Unauthorized" }, 401);
    });

    renderPage();
    await waitFor(() =>
      expect(screen.queryByTestId("login-oauth-google")).toBeNull(),
    );
  });

  it("surfaces the OAuth failure returned via ?authError and clears it", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/oauth/providers")) {
        return json({ providers: [] });
      }
      return json({ message: "Unauthorized" }, 401);
    });

    renderPage([
      "/board/private?account=profile&authError=oauth_failed&authRequestId=legacy-oauth-id",
    ]);
    const notice = await screen.findByTestId("oauth-recovery");
    expect(notice).toHaveTextContent("External sign-in failed");
    expect(document.body.innerHTML).not.toContain("legacy-oauth-id");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/board/private?account=profile",
    );
    expect(screen.getByTestId("login-submit")).toBeEnabled();
  });

  it("strips a stale OAuth identifier without showing an error", async () => {
    renderPage(["/board/private?authRequestId=legacy-id&account=profile#view"]);
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe(
        "/board/private?account=profile#view",
      ),
    );
    expect(screen.queryByTestId("oauth-recovery")).toBeNull();
  });

  it("gives the primary and text actions a 44 px mobile target", async () => {
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId("login-submit")).toBeVisible(),
    );

    expect(screen.getByTestId("login-submit")).toHaveClass("max-lg:min-h-11");
    expect(screen.getByTestId("forgot-password")).toHaveClass(
      "max-lg:min-h-11",
    );
    expect(screen.getByTestId("login-toggle")).toHaveClass("max-lg:min-h-11");
  });

  it("gives password-recovery actions a 44 px target", async () => {
    renderPage();
    fireEvent.click(screen.getByTestId("forgot-password"));
    expect(screen.getByTestId("recovery-submit")).toHaveClass(
      "max-lg:min-h-11",
    );
    expect(screen.getByTestId("recovery-back")).toHaveClass("min-h-11");

    fireEvent.change(screen.getByTestId("recovery-email"), {
      target: { value: "person@example.com" },
    });
    fireEvent.click(screen.getByTestId("recovery-submit"));
    expect(await screen.findByTestId("recovery-retry")).toHaveClass(
      "max-lg:min-h-11",
    );
  });
});

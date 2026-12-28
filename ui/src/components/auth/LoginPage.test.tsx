import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";

import type { AuthUserDto } from "@janosik/shared";
import { api, ApiError } from "@/api/client";
import { AuthProvider } from "@/auth/AuthContext";
import { LoginPage } from "@/components/auth/LoginPage";
import type { AppSlots } from "@/extensions/contract";
import { prepareSlots, SlotsContext } from "@/extensions/slots";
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

function renderPage(initialEntries: string[] = ["/"], slots: AppSlots = {}) {
  return render(
    <I18nProvider>
      <MemoryRouter initialEntries={initialEntries}>
        <AuthProvider>
          <SlotsContext.Provider value={prepareSlots(slots)}>
            <LoginPage />
          </SlotsContext.Provider>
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
    if (pathOf(input).endsWith("/auth/config"))
      return json({ allowRegistration: true });
    return json({ providers: [] });
  });
  api.clearAccessToken();
  api.onAuthLost = null;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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

  it.each([null, "http://example.org/help/"])(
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

  it("uses the configured home on sign-in and registration without sending the referrer", async () => {
    vi.stubEnv("DEV", false);
    vi.spyOn(api, "authConfig").mockResolvedValue({
      allowRegistration: true,
      allowPublicShares: true,
      docsBaseUrl: "https://example.org/help",
      limits: { boards: null, importBytes: 1024 },
    });
    renderPage(["/board/private?card=example"]);
    const link = await screen.findByTestId("auth-back-to-site");
    expect(link).toHaveAttribute("href", "https://example.org/help/");
    expect(link).toHaveAttribute("referrerpolicy", "no-referrer");
    fireEvent.click(screen.getByTestId("login-toggle"));
    expect(screen.getByTestId("login-display-name")).toBeInTheDocument();
    expect(screen.getByTestId("auth-back-to-site")).toHaveAttribute(
      "href",
      "https://example.org/help/",
    );
  });

  it("keeps response metadata and raw failures out of registration errors", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/config"))
        return json({ allowRegistration: true });
      if (pathOf(input).endsWith("/auth/register")) {
        return Response.json(
          { message: "private-server-message", requestId: "register-body-id" },
          { status: 409, headers: { "X-Request-Id": "register-header-id" } },
        );
      }
      return json({ message: "Unauthorized" }, 401);
    });

    renderPage(["/board/private?account=profile&mode=register"]);
    await screen.findByTestId("login-display-name");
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
      if (mode === "register") await screen.findByTestId("login-display-name");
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
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/login")) {
        return json(
          {
            message: "Too many failed sign-in attempts",
            code: "login_backoff",
            retryAfter: 42,
          },
          429,
        );
      }
      return json({ message: "Unauthorized" }, 401);
    });
    vi.stubGlobal("fetch", fetch);

    renderPage();
    submit("admin@example.com", "wrong-password");
    expect(await screen.findByTestId("login-error")).toHaveTextContent(
      "Too many failed attempts — try again in 42 s",
    );

    const submitButton = screen.getByTestId("login-submit");
    expect(submitButton).toBeDisabled();
    await act(async () => vi.advanceTimersByTimeAsync(41_000));
    submit("admin@example.com", "wrong-password");
    expect(screen.getByTestId("login-error")).toHaveTextContent(
      "try again in 1 s",
    );
    expect(
      fetch.mock.calls.filter(([input]) =>
        pathOf(input).endsWith("/auth/login"),
      ),
    ).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(submitButton).toBeEnabled();
    expect(screen.queryByTestId("login-error")).toBeNull();
  });

  it("registers from the same screen and starts the session", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/refresh")) {
        return json({ message: "Unauthorized" }, 401);
      }
      if (pathOf(input).endsWith("/auth/config"))
        return json({ allowRegistration: true });
      return json({ accessToken: "access-1", user });
    });

    renderPage();
    fireEvent.click(await screen.findByTestId("login-toggle"));
    expect(screen.getByTestId("login-display-name")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("login-display-name"), {
      target: { value: "Admin" },
    });
    submit("admin@example.com", "password123");
    await waitFor(() => expect(api.getAccessToken()).toBe("access-1"));
    expect(screen.queryByTestId("login-error")).toBeNull();
  });

  it("shows host copy only on sign-up and keeps the requested route on switching to login", async () => {
    renderPage(["/invite?lng=en&mode=register#team"], {
      signupSubtitle: { en: "Example workspace", ru: "Рабочее пространство" },
    });
    expect(await screen.findByText("Example workspace")).toBeVisible();
    fireEvent.click(screen.getByTestId("login-toggle"));
    expect(screen.queryByText("Example workspace")).toBeNull();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/invite?lng=en#team",
    );
    expect(screen.queryByTestId("login-display-name")).toBeNull();
  });

  it("accepts a neutral challenge and signs in only after confirmation", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = pathOf(input).replace("/api/v1/auth/", "");
      if (path === "/api/v1/users/me") return json(user);
      if (path === "config") return json({ allowRegistration: true });
      if (path === "oauth/providers") return json({ providers: [] });
      if (path === "refresh") return json({}, 401);
      calls.push(path);
      if (path === "login") return json({ accessToken: "verified", user });
      if (path === "registration/confirm") {
        return calls.includes("registration/resend")
          ? json({ status: "verified" })
          : json({ message: "private details" }, 400);
      }
      return json({ status: "check_email" }, 202);
    });

    renderPage(["/?lng=en&mode=register"]);
    await screen.findByTestId("login-display-name");
    submit("person@example.com", "example-password");
    const field = await screen.findByTestId("login-registration-code");
    expect(field).toHaveAttribute("autocomplete", "one-time-code");
    expect(field).toHaveFocus();
    expect(api.getAccessToken()).toBeNull();
    const confirm = screen.getByTestId("login-registration-confirm");
    expect(confirm).toBeDisabled();
    fireEvent.change(field, { target: { value: "000012" } });
    fireEvent.click(confirm);
    expect(await screen.findByTestId("login-error")).toHaveTextContent(
      "We couldn’t verify your registration",
    );
    expect(api.getAccessToken()).toBeNull();
    const resend = screen.getByTestId("login-registration-resend");
    expect(resend).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(resend).toBeEnabled();
    fireEvent.click(resend);
    await screen.findByText(/Check your inbox and spam folder/);
    expect(field).toHaveValue("000012");
    expect(resend).toBeDisabled();
    expect(screen.getByTestId("location").textContent).toBe(
      "/?lng=en&mode=register",
    );
    fireEvent.change(field, { target: { value: "004321" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(api.getAccessToken()).toBe("verified"));
    expect(calls).toEqual([
      "register",
      "registration/confirm",
      "registration/resend",
      "registration/confirm",
      "login",
    ]);
  });

  it("never starts a late sign-in after leaving a pending confirmation", async () => {
    vi.spyOn(api, "register").mockResolvedValue({ status: "check_email" });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const confirm = vi
      .spyOn(api, "confirmRegistration")
      .mockReturnValue(pending);
    const login = vi.spyOn(api, "login");
    const view = renderPage(["/?mode=register"]);
    await screen.findByTestId("login-display-name");
    submit("person@example.com", "example-password");
    expect(screen.getByTestId("login-toggle")).toBeDisabled();
    const field = await screen.findByTestId("login-registration-code");
    fireEvent.change(field, { target: { value: "001011" } });
    fireEvent.click(screen.getByTestId("login-registration-confirm"));
    expect(confirm).toHaveBeenCalledWith(
      "person@example.com",
      "example-password",
      "001011",
    );
    expect(screen.getByTestId("login-toggle")).toBeDisabled();
    expect(screen.getByTestId("login-registration-resend")).toBeDisabled();
    view.unmount();
    await act(async () => {
      finish();
      await pending;
    });
    expect(login).not.toHaveBeenCalled();
  });

  it("uses action-specific messages for registration, confirmation, and resend", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.spyOn(api, "register")
      .mockRejectedValueOnce(new ApiError(500, null))
      .mockResolvedValue({ status: "check_email" });
    vi.spyOn(api, "confirmRegistration").mockRejectedValue(
      new ApiError(502, null),
    );
    vi.spyOn(api, "resendRegistration").mockRejectedValue(
      new ApiError(500, null),
    );

    renderPage(["/?mode=register"]);
    await screen.findByTestId("login-display-name");
    submit("person@example.com", "example-password");
    expect(await screen.findByTestId("login-error")).toHaveTextContent(
      "Could not create your account",
    );
    fireEvent.click(screen.getByTestId("login-submit"));
    const code = await screen.findByTestId("login-registration-code");
    fireEvent.change(code, { target: { value: "010123" } });
    fireEvent.click(screen.getByTestId("login-registration-confirm"));
    expect(await screen.findByTestId("login-error")).toHaveTextContent(
      "Could not confirm your email",
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    fireEvent.click(screen.getByTestId("login-registration-resend"));
    expect(await screen.findByTestId("login-error")).toHaveTextContent(
      "Could not send another code",
    );
    expect(code).toHaveValue("010123");
  });

  it("returns to the ordinary login form if sign-in fails after consuming a code", async () => {
    vi.spyOn(api, "register").mockResolvedValue({ status: "check_email" });
    vi.spyOn(api, "confirmRegistration").mockResolvedValue(undefined);
    const login = vi
      .spyOn(api, "login")
      .mockRejectedValue(new ApiError(503, null));
    renderPage(["/?lng=en&mode=register"]);
    await screen.findByTestId("login-display-name");
    submit("person@example.com", "example-password");
    fireEvent.change(await screen.findByTestId("login-registration-code"), {
      target: { value: "010123" },
    });
    fireEvent.click(screen.getByTestId("login-registration-confirm"));
    expect(await screen.findByTestId("login-error")).toHaveTextContent(
      "Sign-in is temporarily unavailable",
    );
    expect(screen.getByTestId("location").textContent).toBe("/?lng=en");
    expect(screen.getByTestId("login-email")).toHaveValue("person@example.com");
    expect(screen.queryByTestId("login-registration-code")).toBeNull();
    expect(login).toHaveBeenCalledTimes(1);
  });

  it("opens on the register form when the URL asks for it (?mode=register)", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/config"))
        return json({ allowRegistration: true });
      if (pathOf(input).endsWith("/auth/oauth/providers")) {
        return json({ providers: [] });
      }
      return json({ message: "Unauthorized" }, 401);
    });

    renderPage(["/?mode=register"]);
    expect(await screen.findByTestId("login-display-name")).toBeInTheDocument();
  });

  it.each([false, null])(
    "keeps registration hidden while checking policy and after %s",
    async (allowed) => {
      let finish!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
        if (pathOf(input).endsWith("/auth/config")) return pending;
        return Promise.resolve(json({}, 401));
      });

      renderPage(["/?mode=register"]);
      expect(
        screen.getByText("Checking whether registration is open…"),
      ).toBeVisible();
      expect(screen.queryByTestId("login-display-name")).toBeNull();
      expect(screen.queryByTestId("login-submit")).toBeNull();
      finish(
        allowed === null ? json({}, 503) : json({ allowRegistration: allowed }),
      );
      expect(await screen.findByTestId("login-submit")).toHaveTextContent(
        "Sign in",
      );
      expect(screen.queryByTestId("login-display-name")).toBeNull();
      expect(screen.queryByTestId("login-toggle")).toBeNull();
    },
  );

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

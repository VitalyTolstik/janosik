import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/api/client";
import { AuthProvider, useAuth } from "@/auth/AuthContext";
import { EmailChangeSteps } from "@/components/account/EmailChangeSteps";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider, ensureLocale } from "@/i18n";
import { defaultI18n } from "@/i18n/i18n";
import { FakeServer } from "@/test/fake-server";

/**
 * Email change steps (TASK-51, RP-08) — the double opt-in as a nested view of
 * the account panel and an inline step of the verification gate: current
 * password + new address, then the 6-digit code from the new inbox.
 */

function renderSteps(
  server: FakeServer,
  handlers: { onExit?: () => void; onDone?: () => void } = {},
) {
  const onExit = handlers.onExit ?? vi.fn();
  const onDone = handlers.onDone ?? vi.fn();
  vi.stubGlobal("fetch", server.handle);
  render(
    <I18nProvider>
      <ToastProvider>
        <AuthProvider>
          <EmailChangeSteps onExit={onExit} onDone={onDone} />
        </AuthProvider>
      </ToastProvider>
    </I18nProvider>,
  );
  return { onExit, onDone };
}

async function requestCode(server: FakeServer, newEmail = "new@example.com") {
  const handlers = renderSteps(server);
  await userEvent.type(screen.getByTestId("email-change-new"), newEmail);
  await userEvent.type(
    screen.getByTestId("email-change-password"),
    server.account.password,
  );
  await userEvent.click(screen.getByTestId("email-change-send"));
  await waitFor(() => {
    expect(screen.getByTestId("email-change-code")).toBeInTheDocument();
  });
  return handlers;
}

async function typeCode(code: string) {
  const boxes = screen.getAllByRole("textbox");
  expect(boxes).toHaveLength(6);
  // react-otp-input routes keystrokes across the boxes itself; the recorded
  // request body asserts what actually arrived.
  await userEvent.type(boxes[0]!, code);
}

describe("EmailChangeSteps (TASK-51, RP-08)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the code request with the password and moves to the code step", async () => {
    const server = new FakeServer();
    await requestCode(server);

    expect(server.requests).toContainEqual({
      method: "POST",
      path: "/api/v1/auth/email/change/request",
      body: { newEmail: "new@example.com", currentPassword: "password123" },
    });
  });

  it("names all email-change digits in Russian", async () => {
    const oldLanguage = defaultI18n.language;
    await ensureLocale("ru");
    await defaultI18n.changeLanguage("ru");
    try {
      await requestCode(new FakeServer());
      for (let index = 1; index <= 6; index += 1) {
        expect(
          screen.getByRole("textbox", { name: `Цифра кода ${index} из 6` }),
        ).toBeVisible();
      }
    } finally {
      cleanup();
      await defaultI18n.changeLanguage(oldLanguage);
    }
  });

  it("wraps a long unbroken new address in the code hint", async () => {
    const server = new FakeServer();
    const email = `owner@${"d".repeat(63)}.example`;
    await requestCode(server, email);

    const hint = screen.getByTestId("email-change-code-hint");
    expect(hint).toHaveTextContent(email);
    expect(hint).toHaveClass("w-full", "min-w-0");
    expect(hint.querySelector("span")).toHaveClass(
      "min-w-0",
      "break-words",
      "[overflow-wrap:anywhere]",
    );
  });

  it("shows an inline error for an invalid new email", async () => {
    const server = new FakeServer();
    renderSteps(server);
    await userEvent.type(
      screen.getByTestId("email-change-new"),
      "invalid-email",
    );
    await userEvent.type(
      screen.getByTestId("email-change-password"),
      server.account.password,
    );
    await userEvent.click(screen.getByTestId("email-change-send"));
    expect(await screen.findByRole("alert")).toHaveTextContent("valid email");
    expect(
      server.requests.some(
        (request) => request.path === "/api/v1/auth/email/change/request",
      ),
    ).toBe(false);
  });

  it("confirms the change with the code and reports done", async () => {
    const server = new FakeServer();
    const { onDone } = await requestCode(server);
    await typeCode(server.emailChangeCode);
    await userEvent.click(screen.getByTestId("email-change-verify"));

    await waitFor(() => {
      expect(onDone).toHaveBeenCalled();
    });
    expect(server.requests).toContainEqual({
      method: "POST",
      path: "/api/v1/auth/email/change/confirm",
      body: { code: server.emailChangeCode },
    });
    // The identity really moved: the account email changed server-side.
    expect(server.account.email).toBe("new@example.com");
  });

  it("starts from a clean form when the view is reopened", async () => {
    const server = new FakeServer();
    function Harness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            type="button"
            data-testid="reopen-email-change"
            onClick={() => setMounted(true)}
          >
            reopen
          </button>
          {mounted ? (
            <EmailChangeSteps
              onExit={() => setMounted(false)}
              onDone={() => setMounted(false)}
            />
          ) : null}
        </>
      );
    }
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <ToastProvider>
          <AuthProvider>
            <Harness />
          </AuthProvider>
        </ToastProvider>
      </I18nProvider>,
    );

    await userEvent.type(
      screen.getByTestId("email-change-new"),
      "new@example.com",
    );
    await userEvent.type(
      screen.getByTestId("email-change-password"),
      server.account.password,
    );
    await userEvent.click(screen.getByTestId("email-change-send"));
    await screen.findByTestId("email-change-code");
    await typeCode(server.emailChangeCode);
    await userEvent.click(screen.getByTestId("email-change-verify"));
    await waitFor(() =>
      expect(screen.queryByTestId("email-change-code")).toBeNull(),
    );

    await userEvent.click(screen.getByTestId("reopen-email-change"));
    expect(await screen.findByTestId("email-change-new")).toHaveValue("");
  });

  it("ignores a code request that resolves after the view was left", async () => {
    const server = new FakeServer();
    function Harness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            type="button"
            data-testid="reopen-email-change"
            onClick={() => setMounted(true)}
          >
            reopen
          </button>
          {mounted ? (
            <EmailChangeSteps
              onExit={() => setMounted(false)}
              onDone={() => setMounted(false)}
            />
          ) : null}
        </>
      );
    }
    let finish!: (value: { expiresAt: number; queued: boolean }) => void;
    vi.spyOn(api, "requestEmailChange").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <ToastProvider>
          <AuthProvider>
            <Harness />
          </AuthProvider>
        </ToastProvider>
      </I18nProvider>,
    );

    await userEvent.type(
      screen.getByTestId("email-change-new"),
      "new@example.com",
    );
    await userEvent.type(
      screen.getByTestId("email-change-password"),
      server.account.password,
    );
    await userEvent.click(screen.getByTestId("email-change-send"));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByTestId("email-change-view")).toBeNull(),
    );

    finish({ expiresAt: Date.now() + 60_000, queued: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await userEvent.click(screen.getByTestId("reopen-email-change"));
    expect(await screen.findByTestId("email-change-new")).toHaveValue("");
    expect(screen.queryByTestId("email-change-code")).toBeNull();
  });

  it("adopts a confirmed email that resolves after the view was left", async () => {
    const server = new FakeServer();
    function CurrentEmail() {
      const { user } = useAuth();
      return <span data-testid="auth-email">{user?.email ?? ""}</span>;
    }
    function Harness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <CurrentEmail />
          <button
            type="button"
            data-testid="leave-view"
            onClick={() => setMounted(false)}
          >
            leave
          </button>
          <button
            type="button"
            data-testid="reopen-email-change"
            onClick={() => setMounted(true)}
          >
            reopen
          </button>
          {mounted ? (
            <EmailChangeSteps
              onExit={() => setMounted(false)}
              onDone={() => setMounted(false)}
            />
          ) : null}
        </>
      );
    }
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <ToastProvider>
          <AuthProvider>
            <Harness />
          </AuthProvider>
        </ToastProvider>
      </I18nProvider>,
    );

    await userEvent.type(
      screen.getByTestId("email-change-new"),
      "new@example.com",
    );
    await userEvent.type(
      screen.getByTestId("email-change-password"),
      server.account.password,
    );
    await userEvent.click(screen.getByTestId("email-change-send"));
    await screen.findByTestId("email-change-code");
    await typeCode(server.emailChangeCode);

    let finish!: (value: {
      accessToken: string;
      user: {
        id: string;
        email: string;
        displayName: string | null;
        avatarColor: null;
        avatarPath: null;
        createdAt: number;
      };
    }) => void;
    vi.spyOn(api, "confirmEmailChange").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await userEvent.click(screen.getByTestId("email-change-verify"));
    // The panel's Back unmounts the view while the confirm is in flight.
    await userEvent.click(screen.getByTestId("leave-view"));

    finish({
      accessToken: "fresh-access",
      user: {
        id: "user-1",
        email: "new@example.com",
        displayName: "Admin",
        avatarColor: null,
        avatarPath: null,
        createdAt: Date.UTC(2026, 0, 15, 12, 0, 0),
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId("auth-email")).toHaveTextContent(
        "new@example.com",
      ),
    );
    expect(await screen.findByText("Email updated")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("reopen-email-change"));
    expect(await screen.findByTestId("email-change-new")).toHaveValue("");
  });

  it("shows an inline error for a wrong current password and stays put", async () => {
    const server = new FakeServer();
    const { onExit } = renderSteps(server);
    await userEvent.type(
      screen.getByTestId("email-change-new"),
      "new@example.com",
    );
    await userEvent.type(
      screen.getByTestId("email-change-password"),
      "wrong password",
    );
    await userEvent.click(screen.getByTestId("email-change-send"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Current password is incorrect",
    );
    expect(onExit).not.toHaveBeenCalled();
  });

  it("shows an inline error for a wrong code and stays on the code step", async () => {
    const server = new FakeServer();
    const { onExit } = await requestCode(server);
    await typeCode("000000");
    await userEvent.click(screen.getByTestId("email-change-verify"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Invalid or expired code",
    );
    expect(onExit).not.toHaveBeenCalled();
    expect(server.account.email).toBe("admin@example.com");
  });

  it("reports an address that is already registered", async () => {
    const server = new FakeServer();
    renderSteps(server);
    await userEvent.type(
      screen.getByTestId("email-change-new"),
      "taken@example.com",
    );
    await userEvent.type(
      screen.getByTestId("email-change-password"),
      server.account.password,
    );
    await userEvent.click(screen.getByTestId("email-change-send"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This email is already registered",
    );
  });

  it("never sends the request for a malformed address", async () => {
    const server = new FakeServer();
    renderSteps(server);
    await userEvent.type(
      screen.getByTestId("email-change-new"),
      "not-an-email",
    );
    await userEvent.type(
      screen.getByTestId("email-change-password"),
      server.account.password,
    );
    await userEvent.click(screen.getByTestId("email-change-send"));

    // The native email-input validation swallows the submit in the browser
    // (and in jsdom); no code request may leave the client.
    expect(
      server.requests.some(
        (request) => request.path === "/api/v1/auth/email/change/request",
      ),
    ).toBe(false);
  });
});

import { act } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/api/client";
import { AuthContext, type AuthValue } from "@/auth/AuthContext";
import { EmailVerificationGate } from "@/components/auth/EmailVerificationGate";
import { I18nProvider, ensureLocale } from "@/i18n";
import { defaultI18n } from "@/i18n/i18n";
import { FakeServer } from "@/test/fake-server";
import type { AuthUserDto } from "@janosik/shared";

/**
 * Registration email confirmation gate (TASK-53): the fullscreen screen an
 * unconfirmed account sees instead of the boards — code in, account active.
 */

const UNVERIFIED: AuthUserDto = {
  id: "user-1",
  email: "fresh@example.com",
  displayName: "Fresh",
  avatarColor: null,
  avatarPath: null,
  createdAt: Date.UTC(2026, 8, 22),
  emailVerifiedAt: null,
};

function renderGate(server: FakeServer, user: AuthUserDto = UNVERIFIED) {
  const updateUser = vi.fn();
  const logout = vi.fn().mockResolvedValue(undefined);
  const value: AuthValue = {
    status: "authenticated",
    user,
    login: vi.fn().mockResolvedValue(undefined),
    register: vi.fn().mockResolvedValue(undefined),
    updateUser,
    logout,
  };
  vi.stubGlobal("fetch", server.handle);
  render(
    <I18nProvider>
      <AuthContext.Provider value={value}>
        <EmailVerificationGate />
      </AuthContext.Provider>
    </I18nProvider>,
  );
  return { updateUser, logout };
}

async function typeCode(code: string) {
  const boxes = screen.getAllByRole("textbox");
  expect(boxes).toHaveLength(6);
  await userEvent.type(boxes[0]!, code);
}

describe("EmailVerificationGate (TASK-53)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("activates the account with the code from the email", async () => {
    const server = new FakeServer();
    server.emailVerified = false;
    const { updateUser } = renderGate(server);

    await typeCode(server.emailVerifyCode);
    await userEvent.click(screen.getByTestId("email-verify-verify"));

    await waitFor(() => {
      expect(updateUser).toHaveBeenCalledWith(
        expect.objectContaining({ emailVerifiedAt: expect.any(Number) }),
      );
    });
    expect(server.requests).toContainEqual({
      method: "POST",
      path: "/api/v1/auth/verify-email",
      body: { code: server.emailVerifyCode },
    });
  });

  it("names all verification digits in Russian", async () => {
    const oldLanguage = defaultI18n.language;
    await ensureLocale("ru");
    await defaultI18n.changeLanguage("ru");
    try {
      renderGate(new FakeServer());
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

  it("wraps a long unbroken verification address inside the card", () => {
    const server = new FakeServer();
    server.emailVerified = false;
    const email = `owner@${"d".repeat(63)}.example`;
    renderGate(server, { ...UNVERIFIED, email });

    const subtitle = screen.getByTestId("email-verify-subtitle");
    expect(subtitle).toHaveTextContent(email);
    expect(subtitle).toHaveClass(
      "w-full",
      "max-w-full",
      "[overflow-wrap:anywhere]",
    );
  });

  it("shows an inline error for a wrong code and stays", async () => {
    const server = new FakeServer();
    server.emailVerified = false;
    const { updateUser } = renderGate(server);

    await typeCode("000000");
    await userEvent.click(screen.getByTestId("email-verify-verify"));

    expect(await screen.findByTestId("email-verify-error")).toBeInTheDocument();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("resends the code after the cooldown", async () => {
    vi.useFakeTimers();
    try {
      const server = new FakeServer();
      server.emailVerified = false;
      renderGate(server);

      // Freshly registered: the resend sits behind the 60s cooldown…
      expect(screen.getByTestId("email-verify-resend")).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });

      const button = screen.getByTestId("email-verify-resend");
      expect(button).toBeEnabled();
      fireEvent.click(button);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/auth/verify-email/resend",
        body: {},
      });
      // …and goes back behind it right away.
      expect(screen.getByTestId("email-verify-resend")).toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers changing a mistyped address instead of reserving it (M3)", async () => {
    const server = new FakeServer();
    server.emailVerified = false;
    renderGate(server);

    await userEvent.click(screen.getByTestId("email-verify-change-email"));
    // RP-08: the change is an inline step of the gate, not a centered modal.
    expect(await screen.findByTestId("email-change-view")).toBeInTheDocument();
    expect(screen.queryByTestId("email-verify-code")).toBeNull();
    expect(screen.queryByTestId("email-verify-change-email")).toBeNull();
  });

  it("signs out on demand", async () => {
    const server = new FakeServer();
    const { logout } = renderGate(server);

    await userEvent.click(screen.getByTestId("email-verify-signout"));

    await waitFor(() => expect(logout).toHaveBeenCalled());
  });
});

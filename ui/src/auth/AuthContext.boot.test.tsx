import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthUserDto } from "@janosik/shared";
import { api } from "@/api/client";
import { AuthProvider, useAuth } from "@/auth/AuthContext";
import { hasSessionHint, setSessionHint } from "@/auth/session-hint";

/** The boot deadline and the hint lifecycle, without the router shell. */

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

function Probe() {
  const { status, bootError, user: current, logout } = useAuth();
  return (
    <div>
      <output data-testid="auth-status">{`${status}|${bootError ?? "-"}|${
        current?.email ?? "-"
      }`}</output>
      <button type="button" onClick={() => void logout()}>
        Sign out
      </button>
    </div>
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  api.clearAccessToken();
  api.onAuthLost = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("AuthProvider boot", () => {
  it("opens a timeout state, then accepts a late session", async () => {
    setSessionHint(true);
    const pending: { resolve?: (response: Response) => void } = {};
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          pending.resolve = resolve;
        }),
    );

    render(
      <AuthProvider bootTimeoutMs={20}>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("auth-status")).toHaveTextContent(
        "unavailable|timeout|",
      ),
    );

    act(() => pending.resolve?.(json({ accessToken: "late", user })));

    await waitFor(() =>
      expect(screen.getByTestId("auth-status")).toHaveTextContent(
        "authenticated|-|admin@example.com",
      ),
    );
    expect(hasSessionHint()).toBe(true);
  });

  it("shows the sign-in state when a late answer is a 401", async () => {
    setSessionHint(true);
    const pending: { resolve?: (response: Response) => void } = {};
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          pending.resolve = resolve;
        }),
    );

    render(
      <AuthProvider bootTimeoutMs={20}>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("auth-status")).toHaveTextContent(
        "unavailable|timeout|",
      ),
    );

    act(() => pending.resolve?.(json({ message: "Unauthorized" }, 401)));

    await waitFor(() =>
      expect(screen.getByTestId("auth-status")).toHaveTextContent(
        "anonymous|-|-",
      ),
    );
    expect(hasSessionHint()).toBe(false);
  });

  it("sets the hint on boot and clears it on logout", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/refresh")) {
        return json({ accessToken: "boot", user });
      }
      return json({ status: "ok" });
    });

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("auth-status")).toHaveTextContent(
        "authenticated|-|admin@example.com",
      ),
    );
    expect(hasSessionHint()).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));

    await waitFor(() =>
      expect(screen.getByTestId("auth-status")).toHaveTextContent(
        "anonymous|-|-",
      ),
    );
    expect(hasSessionHint()).toBe(false);
  });

  it("drops the current account when another tab starts logout", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) =>
      json({ accessToken: "boot", user }),
    );
    vi.stubGlobal("fetch", fetch);
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("auth-status")).toHaveTextContent(
        "authenticated|-|admin@example.com",
      ),
    );

    act(() =>
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "janosik:pending-logout",
          newValue: "1",
          storageArea: localStorage,
        }),
      ),
    );

    expect(screen.getByTestId("auth-status")).toHaveTextContent(
      "anonymous|-|-",
    );
    expect(api.getAccessToken()).toBeNull();
    expect(hasSessionHint()).toBe(false);
    expect(
      fetch.mock.calls.filter(([url]) => String(url).endsWith("/auth/logout")),
    ).toHaveLength(0);
  });
});

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Board } from "@janosik/shared";
import App, { createAppRouter } from "@/App";
import { api } from "@/api/client";
import { hasSessionHint, setSessionHint } from "@/auth/session-hint";
import { FakeServer } from "@/test/fake-server";

/**
 * JC-023 boot gate: the refresh cookie is checked behind a skeleton instead
 * of the old full-screen "Restoring session…" splash.
 *
 * - a returning profile gets the app-shell skeleton and then the board;
 * - a first visit gets a neutral skeleton and then the sign-in screen;
 * - a transport/5xx failure is not shown as a signed-out user;
 * - a 401 is anonymous, never an offline error.
 */

function seedBoard(): Board {
  return {
    id: "b-1",
    title: "Board",
    columns: [{ id: "col-1", title: "Todo", cardIds: ["c-1"], createdAt: 1 }],
    cards: {
      "c-1": {
        id: "c-1",
        title: "Hello",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
    },
    labels: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function pathOf(input: RequestInfo | URL): string {
  return new URL(String(input), "http://api.test").pathname;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Holds the boot refresh until the test releases it. */
function gatedRefresh(server: FakeServer) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (pathOf(input).endsWith("/auth/refresh")) await gate;
      return server.handle(input, init);
    },
  );
  return () => release();
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/board/b-1");
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  api.clearAccessToken();
  api.onAuthLost = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("App boot gate", () => {
  it("draws the app skeleton for a returning profile, then the board", async () => {
    setSessionHint(true);
    const server = new FakeServer([seedBoard()]);
    const release = gatedRefresh(server);

    render(<App router={createAppRouter()} />);

    const skeleton = screen.getByTestId("app-boot-skeleton");
    expect(skeleton).toHaveAttribute("data-variant", "app");
    const region = screen.getByTestId("app-boot-skeleton-region");
    expect(region).toHaveAttribute("aria-busy", "true");
    expect(within(region).getByRole("status")).toHaveTextContent("Loading…");
    // No focusable controls inside the placeholder.
    expect(
      region.querySelectorAll(
        'a,button,input,select,textarea,[tabindex]:not([tabindex="-1"])',
      ),
    ).toHaveLength(0);
    // The old splash and the login screen must not paint during boot.
    expect(screen.queryByTestId("app-boot-splash")).toBeNull();
    expect(screen.queryByTestId("login-submit")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Board" })).toBeNull();

    act(() => release());

    expect(
      await screen.findByRole("heading", { name: "Board" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("app-boot-skeleton")).toBeNull();
    expect(screen.queryByTestId("login-submit")).toBeNull();
    expect(screen.queryByTestId("app-boot-unavailable")).toBeNull();
    expect(hasSessionHint()).toBe(true);
  });

  it("draws a neutral skeleton for a first visit, then the sign-in screen", async () => {
    const server = new FakeServer([seedBoard()]);
    server.refreshValid = false;
    const release = gatedRefresh(server);

    render(<App router={createAppRouter()} />);

    const skeleton = screen.getByTestId("app-boot-skeleton");
    expect(skeleton).toHaveAttribute("data-variant", "neutral");
    expect(screen.queryByTestId("app-boot-splash")).toBeNull();
    expect(screen.queryByTestId("login-submit")).toBeNull();

    act(() => release());

    expect(await screen.findByTestId("login-submit")).toBeInTheDocument();
    expect(screen.queryByTestId("app-boot-skeleton")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Board" })).toBeNull();
    // A confirmed 401 clears the hint so the next boot starts neutral again.
    expect(hasSessionHint()).toBe(false);
  });

  it("treats a stale returning-profile hint as anonymous, never boards", async () => {
    setSessionHint(true);
    const server = new FakeServer([seedBoard()]);
    server.refreshValid = false;
    const release = gatedRefresh(server);

    render(<App router={createAppRouter()} />);

    // The hint only chooses the skeleton shape: the expired cookie still
    // resolves to the sign-in screen.
    expect(screen.getByTestId("app-boot-skeleton")).toHaveAttribute(
      "data-variant",
      "app",
    );
    expect(screen.queryByTestId("board-title")).toBeNull();

    act(() => release());

    expect(await screen.findByTestId("login-submit")).toBeInTheDocument();
    expect(screen.queryByTestId("app-boot-skeleton")).toBeNull();
    expect(screen.queryByTestId("board-title")).toBeNull();
    expect(screen.queryByTestId("app-boot-splash")).toBeNull();
    expect(hasSessionHint()).toBe(false);
  });

  it("keeps a clear offline state when the refresh cannot reach the server", async () => {
    setSessionHint(true);
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });

    render(<App router={createAppRouter()} />);

    const panel = await screen.findByTestId("app-boot-unavailable");
    expect(panel).toHaveTextContent("Can't reach the server");
    expect(panel).toHaveTextContent("Check your connection and try again.");
    expect(panel.querySelector("details, summary, code")).toBeNull();
    expect(panel.innerHTML).not.toMatch(/app version|support code|web_/i);
    expect(screen.getByTestId("app-boot-retry")).toHaveTextContent("Retry");
    expect(screen.queryByTestId("login-submit")).toBeNull();
    // Transport failures keep the hint: the session may still be valid.
    expect(hasSessionHint()).toBe(true);
  });

  it("reports a 5xx boot refresh as a server problem, not a sign-out", async () => {
    setSessionHint(true);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (pathOf(input).endsWith("/auth/refresh")) {
        return Response.json(
          { message: "raw-error", requestId: "boot-body-id" },
          { status: 500, headers: { "X-Request-Id": "boot-header-id" } },
        );
      }
      return json({ message: "down" }, 500);
    });

    render(<App router={createAppRouter()} />);

    expect(
      await screen.findByText("The server is temporarily unavailable"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("login-submit")).toBeNull();
    expect(screen.getByTestId("app-boot-retry")).toBeEnabled();
    const panel = screen.getByTestId("app-boot-unavailable");
    expect(panel.querySelector("details, summary, code")).toBeNull();
    expect(panel.innerHTML).not.toMatch(
      /boot-header-id|boot-body-id|raw-error|app version|support code/i,
    );
    expect(hasSessionHint()).toBe(true);
  });
});

it("keeps the restored Inbox open when the bell is clicked after Back and search", async () => {
  const server = new FakeServer([seedBoard()]);
  vi.stubGlobal("fetch", server.handle);
  window.history.replaceState({}, "", "/inbox?workspaceBoard=b-1");
  const user = userEvent.setup();

  render(<App router={createAppRouter()} />);

  const inbox = await screen.findByTestId("inbox-workspace-panel");
  expect(inbox).toBeVisible();
  await user.click(await screen.findByTestId("card-title"));
  expect(
    await screen.findByRole("dialog", { name: "Card details" }),
  ).toBeVisible();
  act(() => window.history.back());
  expect(await screen.findByTestId("inbox-workspace-panel")).toBeVisible();

  await user.click(screen.getByTestId("global-search-trigger"));
  await user.click(await screen.findByTestId("global-search-input"));
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByTestId("global-search-input")).not.toBeInTheDocument(),
  );
  const restoredInbox = await screen.findByTestId("inbox-workspace-panel");
  expect(restoredInbox).toBeVisible();

  await user.click(screen.getByTestId("notifications-bell"));

  expect(window.location.pathname).toBe("/inbox");
  expect(restoredInbox).toBeVisible();
  expect(
    within(restoredInbox).getByRole("heading", { name: "Inbox" }),
  ).toHaveFocus();
});

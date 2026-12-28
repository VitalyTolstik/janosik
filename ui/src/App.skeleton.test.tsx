import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Board } from "@janosik/shared";
import App, { createAppRouter } from "@/App";
import { FakeServer } from "@/test/fake-server";

/**
 * First-paint shell (SKELETON-AUDIT §4.2): while the routed board snapshot
 * is in flight the app reserves the header/filter/column layout instead of
 * showing a spinner and collapsing the page afterwards.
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

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/board/b-1");
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("App board shell", () => {
  it("shows the board skeleton until the first snapshot arrives", async () => {
    const server = new FakeServer([seedBoard()]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://api.test");
        if (url.pathname === "/api/v1/boards/b-1") await gate;
        return server.handle(input, init);
      },
    );

    render(<App router={createAppRouter()} />);

    const skeleton = await screen.findByTestId("board-shell-skeleton");
    expect(skeleton).toHaveAttribute("aria-busy", "true");
    expect(
      screen.getAllByTestId("board-skeleton-column").length,
    ).toBeGreaterThan(0);

    act(() => release());

    expect(
      await screen.findByRole("heading", { name: "Board" }, { timeout: 3000 }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByTestId("board-shell-skeleton")).toBeNull(),
    );
  });

  it.each([
    ["outage", "Could not load your boards", false],
    ["maintenance", "Janosik is under maintenance", false],
    ["maintenance", "Janosik is under maintenance", true],
  ])(
    "shows the correct recovery screen for %s in %s (notice: %s)",
    async (reason, title, hasNotice) => {
      const server = new FakeServer([seedBoard()]);
      vi.stubGlobal(
        "fetch",
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input), "http://api.test");
          if (url.pathname === "/api/v1/boards") {
            return new Response(
              JSON.stringify({
                code: "service_unavailable",
                details: {
                  reason,
                  ...(hasNotice && { notice: "Back after 18:00" }),
                },
                message: "unpublished response detail",
              }),
              { status: 503, headers: { "Content-Type": "application/json" } },
            );
          }
          return server.handle(input, init);
        },
      );

      render(<App router={createAppRouter()} />);

      expect(await screen.findByRole("heading", { name: title })).toBeVisible();
      expect(screen.getByTestId("sync-retry")).toBeVisible();
      expect(screen.queryByText("unpublished response detail")).toBeNull();
      if (hasNotice) expect(screen.getByText("Back after 18:00")).toBeVisible();
      expect(screen.queryByTestId("board-shell-skeleton")).toBeNull();
    },
  );

  it("explains verification when creating the first board is refused", async () => {
    window.history.replaceState({}, "", "/");
    const server = new FakeServer([]);
    const create = vi.fn();
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new URL(String(input), "http://api.test");
        if (request.pathname === "/api/v1/boards" && init?.method === "POST") {
          create();
          return Response.json(
            { code: "email_verification_required" },
            { status: 403 },
          );
        }
        return server.handle(input, init);
      },
    );
    render(<App router={createAppRouter()} />);

    const name = await screen.findByTestId("empty-board-name");
    fireEvent.change(name, { target: { value: "Retained board title" } });
    fireEvent.click(screen.getByTestId("empty-create-board"));
    expect(
      await screen.findByText(/Confirm your email before creating a board/),
    ).toBeVisible();
    expect(name).toHaveValue("Retained board title");
    expect(create).toHaveBeenCalledTimes(1);
  });
});

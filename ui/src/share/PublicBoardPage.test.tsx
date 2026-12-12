import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import type { Board, PublicBoardDto } from "@janosik/shared";
import { I18nProvider } from "@/i18n";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/use-theme";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { PublicBoardPage } from "./PublicBoardPage";

/**
 * Public read-only board page (TASK-58). The page runs with no session and
 * talks to `/share/:token` directly, so every test stubs `fetch` and mounts
 * it as a route outside any auth provider — the exact production shape.
 */

function snapshotBoard(): Board {
  return {
    id: "b1",
    title: "Shared board",
    columns: [{ id: "c1", title: "Todo", cardIds: ["k1"], createdAt: 1 }],
    cards: {
      k1: {
        id: "k1",
        title: "Read me",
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

function dto(overrides: Partial<PublicBoardDto> = {}): PublicBoardDto {
  return {
    mode: "snapshot",
    title: "Shared board",
    takenAt: 1,
    board: snapshotBoard(),
    seq: null,
    members: [
      { id: "u1", displayName: "Ann", avatarColor: "blue", avatarPath: null },
    ],
    includeComments: false,
    includeAttachments: false,
    ...overrides,
  };
}

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      // Stay open: a closed stream would make the client reconnect.
    },
  });
}

function renderPage(token: string, search = "") {
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <ToastProvider>
                <MemoryRouter initialEntries={[`/s/${token}${search}`]}>
                  <Routes>
                    <Route path="/s/:token" element={<PublicBoardPage />} />
                  </Routes>
                </MemoryRouter>
              </ToastProvider>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("PublicBoardPage", () => {
  it("offers a working retry for a failed public link without exposing support data", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { message: "private-message", requestId: "share-body-id" },
          { status: 500, headers: { "X-Request-Id": "share-header-id" } },
        ),
      )
      .mockResolvedValueOnce(Response.json(dto()));
    vi.stubGlobal("fetch", fetch);
    renderPage("snaptok");
    const panel = await screen.findByTestId("share-unavailable");
    expect(panel.querySelector("details, summary, code")).toBeNull();
    expect(panel.innerHTML).not.toMatch(
      /private-message|share-body-id|share-header-id|support code/i,
    );
    await userEvent.click(within(panel).getByRole("button"));
    expect(await screen.findByText("Read me")).toBeVisible();
  });

  it("shows a busy board skeleton while the payload is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = async (): Promise<Response> => {
      await gate;
      return new Response(JSON.stringify(dto()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    vi.stubGlobal("fetch", handler);

    renderPage("snaptok");

    const skeleton = screen.getByTestId("public-board-skeleton");
    expect(skeleton).toHaveAttribute("aria-busy", "true");
    expect(within(skeleton).getByRole("status")).toHaveTextContent(
      "Loading shared board…",
    );
    expect(screen.getAllByTestId("public-board-skeleton-column")).toHaveLength(
      3,
    );

    act(() => release());

    expect(await screen.findByText("Read me")).toBeInTheDocument();
    expect(screen.queryByTestId("public-board-skeleton")).toBeNull();
  });

  it("renders a snapshot read-only, with no editing affordances", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify(dto()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const { container } = renderPage("snaptok");

    expect(await screen.findByText("Read me")).toBeInTheDocument();
    expect(container.querySelector("[data-composer-trigger]")).toBeNull();
    expect(container.querySelector("[data-add-column-trigger]")).toBeNull();
    // noindex meta is injected.
    expect(
      document.head
        .querySelector('meta[name="robots"]')
        ?.getAttribute("content"),
    ).toContain("noindex");
  });

  it("returns focus to the public card face after closing its dialog", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify(dto()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    renderPage("snaptok");
    const face = (await screen.findByText("Read me")).closest(
      "article",
    ) as HTMLElement;
    expect(face).not.toBeNull();
    face.focus();
    await userEvent.click(face);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );

    await userEvent.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(face).toHaveFocus());
  });

  it("keeps a long public card title with its scrolling details", async () => {
    const board = snapshotBoard();
    const title = "W".repeat(300);
    board.cards.k1!.title = title;
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(JSON.stringify(dto({ board })))),
    );

    renderPage("snaptok");
    await userEvent.click(await screen.findByText(title));

    const panel = await screen.findByRole("dialog", { name: title });
    const scroll = panel.querySelector<HTMLElement>("[data-workspace-scroll]");
    expect(scroll).toContainElement(
      within(panel).getByRole("heading", { name: title }),
    );
  });

  it("hides the chrome in embed mode", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify(dto()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    renderPage("snaptok", "?embed=1");
    expect(await screen.findByText("Read me")).toBeInTheDocument();
    expect(screen.queryByText(/Shared · read-only/)).toBeNull();
  });

  it("shows an unavailable notice for a missing token", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify({ message: "Not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    renderPage("missing");
    expect(await screen.findByTestId("share-unavailable")).toBeInTheDocument();
  });

  it("applies a live command frame over SSE", async () => {
    const updated = snapshotBoard();
    updated.cards.k2 = {
      id: "k2",
      title: "Arrived live",
      labelIds: [],
      createdAt: 2,
      updatedAt: 2,
    };
    const frame =
      "data: " +
      JSON.stringify({
        type: "command",
        seq: 9,
        actorId: "u1",
        touches: ["card:k2"],
        action: {
          type: "ADD_CARD",
          boardId: "b1",
          at: 2,
          newCardId: "k2",
          columnId: "c1",
          title: "Arrived live",
        },
      }) +
      "\n\n";

    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/events")) {
        return Promise.resolve(
          new Response(sseStream([frame]), { status: 200 }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify(dto({ mode: "live", seq: 8 })), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    renderPage("livetok");
    expect(await screen.findByText("Read me")).toBeInTheDocument();
    expect(await screen.findByText("Arrived live")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByText(/Live · read-only/)).toBeInTheDocument(),
    );
  });

  it.each(["removed panel", "surviving card"] as const)(
    "closes a live-deleted public panel while handling focus on the %s",
    async (focus) => {
      let sendFrame!: (frame: string) => void;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          sendFrame = (frame) =>
            controller.enqueue(new TextEncoder().encode(frame));
        },
      });
      const board = snapshotBoard();
      board.cards.k2 = { ...board.cards.k1!, id: "k2", title: "Keep reading" };
      board.columns[0]!.cardIds.push("k2");
      vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
        if (String(input).includes("/events")) {
          return Promise.resolve(new Response(stream, { status: 200 }));
        }
        return Promise.resolve(
          new Response(JSON.stringify(dto({ mode: "live", seq: 8, board })), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      });

      renderPage("livetok");
      await userEvent.click(await screen.findByText("Read me"));
      const panel = await screen.findByRole("dialog", { name: "Read me" });
      const survivingCard = screen
        .getByText("Keep reading")
        .closest("article")!;
      if (focus === "surviving card") survivingCard.focus();
      else
        await waitFor(() =>
          expect(panel.contains(document.activeElement)).toBe(true),
        );

      act(() => {
        sendFrame(
          `data: ${JSON.stringify({
            type: "command",
            seq: 9,
            actorId: "u1",
            touches: ["card:k1"],
            action: {
              type: "DELETE_CARD",
              boardId: "b1",
              cardId: "k1",
              at: 2,
            },
          })}\n\n`,
        );
      });

      await waitFor(() =>
        expect(screen.getByTestId("board-workspace")).toHaveAttribute(
          "data-panel-open",
          "false",
        ),
      );
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      if (focus === "removed panel") {
        await waitFor(() =>
          expect(screen.getByTestId("public-board-main")).toHaveFocus(),
        );
      } else {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        expect(survivingCard).toHaveFocus();
      }
    },
  );

  it("refetches the payload when the stream asks for a resync", async () => {
    const fresh = snapshotBoard();
    fresh.cards.k3 = {
      id: "k3",
      title: "From the fresh payload",
      labelIds: [],
      createdAt: 3,
      updatedAt: 3,
    };
    fresh.columns[0]!.cardIds.push("k3");
    const payloads = [
      dto({ mode: "live", seq: 8 }),
      dto({ mode: "live", seq: 40, board: fresh }),
    ];
    let boardReads = 0;
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/events")) {
        return Promise.resolve(
          new Response(sseStream(['data: {"type":"resync"}\n\n']), {
            status: 200,
          }),
        );
      }
      const body = payloads[Math.min(boardReads, payloads.length - 1)];
      boardReads += 1;
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    renderPage("livetok");
    expect(await screen.findByText("Read me")).toBeInTheDocument();
    // The truncated catch-up is replaced by a fresh payload — the page keeps
    // running, it does not fall into an error state.
    expect(
      await screen.findByText("From the fresh payload"),
    ).toBeInTheDocument();
    expect(boardReads).toBe(2);
    expect(screen.queryByTestId("share-unavailable")).toBeNull();
  });

  it("shows the unavailable notice once a revoked link's stream ends", async () => {
    let streams = 0;
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/events")) {
        streams += 1;
        // The server ends the open stream on revocation; the reconnect is
        // refused with the same 404 as an unknown token.
        if (streams === 1) {
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Not found" }), {
            status: 404,
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify(dto({ mode: "live", seq: 8 })), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    renderPage("livetok");
    expect(await screen.findByText("Read me")).toBeInTheDocument();
    // One backoff step (1 s) later the reconnect is refused for good.
    expect(
      await screen.findByTestId("share-unavailable", {}, { timeout: 3_000 }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("share-unavailable-code")).toHaveTextContent(
      "404",
    );
    expect(streams).toBe(2);
  });

  it("shows the gone notice when a live link's board was deleted (410)", async () => {
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/events")) {
        return Promise.resolve(new Response(null, { status: 410 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify(dto({ mode: "live", seq: 8 })), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    renderPage("livetok");
    expect(await screen.findByTestId("share-unavailable")).toBeInTheDocument();
    expect(screen.getByTestId("share-unavailable-code")).toHaveTextContent(
      "410",
    );
  });
});

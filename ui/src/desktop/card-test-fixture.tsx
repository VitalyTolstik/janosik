import { render, screen } from "@testing-library/react";
import { expect, onTestFinished, vi } from "vitest";
import type { Board } from "@janosik/shared";

import { api } from "@/api/client";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { emptyBoard, FakeServer } from "@/test/fake-server";
import DesktopWorkspace from "./DesktopWorkspace";
import { bindSession } from "./transport";

/** Only the local card editor expects these empty attachment lists. */
export function desktopCardServer(boards: Board[]) {
  const server = new FakeServer(boards);
  const handle = server.handle;
  server.handle = async (input, init) => {
    const url = new URL(String(input));
    const card = /^\/api\/v1\/cards\/([^/]+)\/attachments$/u.exec(url.pathname);
    if (
      card &&
      init?.method === "GET" &&
      url.origin === "http://127.0.0.1:3848" &&
      (!url.search || url.search === "?detached=1") &&
      [...server.boards.values()].some((board) =>
        Object.hasOwn(board.cards, decodeURIComponent(card[1])),
      )
    ) {
      server.requests.push({
        method: "GET",
        path: url.pathname,
        body: undefined,
      });
      return Response.json([], { headers: { "X-Attachment-Count": "0" } });
    }
    return handle(input, init);
  };
  return server;
}

export function fixture() {
  const board = emptyBoard("b", "Project");
  board.columns = [
    { id: "todo", title: "Todo", cardIds: ["task"], createdAt: 1 },
  ];
  board.cards.task = {
    id: "task",
    title: "Local task",
    labelIds: [],
    createdAt: 1,
    updatedAt: 2,
  };
  return desktopCardServer([board]);
}

export async function openDesktop(handle: typeof fetch) {
  vi.stubGlobal("fetch", handle);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const session = { port: 3848, accessToken: "a".repeat(43) } as const;
  onTestFinished(bindSession(session));
  api.setAccessToken(session.accessToken);
  const owner = await api.me();
  render(
    <I18nProvider>
      <ThemeProvider>
        <DesktopWorkspace owner={owner} />
      </ThemeProvider>
    </I18nProvider>,
  );
  await screen.findByText("Todo");
}

export async function desktopPanel(testId = "card-dialog") {
  const panel = await screen.findByTestId(testId);
  expect(panel).toHaveAttribute("data-workspace-panel");
  expect(screen.getByTestId("board-workspace")).toHaveAttribute(
    "data-panel-open",
    "true",
  );
  return panel;
}

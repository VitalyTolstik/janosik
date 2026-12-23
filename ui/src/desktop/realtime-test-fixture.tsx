import type {
  BoardSseEvent,
  CommandRequest,
  CommandResponse,
  CommandSseEvent,
} from "@janosik/shared";
import { renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, onTestFinished, vi } from "vitest";

import { api } from "@/api/client";
import { AuthContext } from "@/auth/AuthContext";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";
import { BoardProvider, useBoard } from "@/store/BoardContext";
import { useBoardLive } from "@/store/board-live";
import { emptyBoard, FakeServer, touchesOf } from "@/test/fake-server";
import { bindSession } from "./transport";

const root = "/api/v1/boards/b";
const session = { port: 3848, accessToken: "a".repeat(43) } as const;

function seed() {
  const board = emptyBoard("b", "Local board");
  board.columns = [
    { id: "todo", title: "Todo", cardIds: ["task", "peer"], createdAt: 1 },
  ];
  for (const id of ["task", "peer"]) {
    board.cards[id] = {
      id,
      title: id,
      labelIds: [],
      createdAt: 1,
      updatedAt: 2,
    };
  }
  // The initial summary has 50 archive rows. The last row needs a page.
  for (let i = 0; i < 61; i++) {
    const id = "past-" + i;
    board.cards[id] = {
      ...board.cards.task,
      id,
      title: id,
      archivedAt: 100 - i,
      archivedFromColumnId: "todo",
    };
  }
  const server = new FakeServer([board]);
  server.bumpVersion("b", "board:b");
  for (let i = 0; i < 7; i++) server.advanceRevision("b", (current) => current);
  return server;
}

/** Match the local writer: global seq gaps, separate version counters,
 * replay before live data and a terminal resync without presence frames. */
export class LocalBoard {
  readonly server = seed();
  readonly posts: CommandRequest[] = [];
  readonly streams: { url: URL; init: RequestInit }[] = [];
  readonly urls: URL[] = [];
  readonly active = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private readonly log: CommandSseEvent[] = [];
  private gate?: { type: "summary" | "archive"; promise: Promise<void> };
  private revision = 41;
  private archiveRevision = 101;
  beforeFirstStream?: (board: LocalBoard) => void;
  truncateNextReplay = false;
  held?: "summary" | "archive";

  get archiveReads() {
    return this.urls.filter((url) => url.searchParams.get("archived") === "1");
  }

  get summaries() {
    return this.urls.filter((url) => url.pathname === root + "/summary");
  }

  holdNext(type: "summary" | "archive") {
    let release = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.gate = { type, promise };
    onTestFinished(release);
    return release;
  }

  private headers() {
    return {
      "X-Board-Seq": String(this.server.seqOf("b")),
      "X-Janosik-Aggregate-Revision": String(this.revision),
    };
  }

  private connect(url: URL, init: RequestInit) {
    if (!this.streams.length) this.beforeFirstStream?.(this);
    this.streams.push({ url, init });
    const since = Number(url.searchParams.get("since"));
    const truncated = this.truncateNextReplay;
    this.truncateNextReplay = false;
    let feed: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        feed = controller;
        if (truncated) {
          feed.enqueue(this.encode({ type: "resync" }));
          feed.close();
          return;
        }
        this.active.add(feed);
        init.signal?.addEventListener(
          "abort",
          () => {
            if (this.active.delete(feed)) feed.error(init.signal?.reason);
          },
          { once: true },
        );
        for (const event of this.log) {
          if (event.seq > since) feed.enqueue(this.encode(event));
        }
      },
      cancel: () => {
        this.active.delete(feed);
      },
    });
    return new Response(stream, {
      headers: {
        ...this.headers(),
        ...(truncated ? { "X-Delta-Resync": "1" } : {}),
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  }

  private encode(event: BoardSseEvent) {
    return new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n");
  }

  send(event: BoardSseEvent) {
    const bytes = this.encode(event);
    // Transport chunks need not align with UTF-8 characters or SSE frames.
    const split = bytes.findIndex((b) => b >= 0xc0);
    for (const feed of this.active) {
      if (split >= 0) feed.enqueue(bytes.slice(0, split + 1));
      feed.enqueue(bytes.slice(split + 1));
    }
  }

  disconnect() {
    for (const feed of this.active) feed.close();
    this.active.clear();
  }

  resync() {
    this.send({ type: "resync" });
    this.disconnect();
  }

  attach(cardId: string) {
    // Media changes the aggregate revision without consuming a Command.seq.
    this.server.overwriteBoard("b", (board) => {
      board.cards[cardId].attachmentCount = 1;
      if (board.cards[cardId].archivedAt !== undefined) this.archiveRevision++;
      return board;
    });
    this.revision++;
  }

  deletePeerImage() {
    // Rust removes references from other descriptions without updating
    // the card clock, the board command version or the command cursor.
    this.server.overwriteBoard("b", (board) => {
      board.cards.peer.attachmentCount = 1;
      board.cards.task.description = "Keep";
      return board;
    });
    this.server.bumpVersion("b", "card:task");
    this.revision++;
  }

  private commit(event: CommandSseEvent) {
    this.server.bumpVersion("b", "board:b");
    this.revision++;
    this.log.push(event);
    this.send(event);
  }

  agentEdit(title: string, cardId = "peer", { gap = true } = {}) {
    // The intervening command belongs to another board.
    if (gap) this.server.advanceRevision("b", (current) => current);
    const action = {
      type: "UPDATE_CARD" as const,
      boardId: "b",
      cardId,
      title,
      at: 1000 + this.revision,
    };
    const actorId = this.server.account.id;
    const seq = this.server.publishCommand("b", action, actorId);
    this.server.bumpVersion("b", "card:" + cardId);
    if (this.server.boards.get("b")?.cards[cardId]?.archivedAt !== undefined)
      this.archiveRevision++;
    const event: CommandSseEvent = {
      type: "command",
      seq,
      commandId: "agent-" + seq,
      action,
      actorId,
      actorType: "agent",
      apiTokenId: "worker",
      agentSessionId: "session",
      touches: touchesOf("b", action),
    };
    this.commit(event);
    return event;
  }

  fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    this.urls.push(url);
    if (url.pathname === root + "/events") return this.connect(url, init);
    if (url.pathname === root + "/commands" && init.method === "POST") {
      const request: CommandRequest = JSON.parse(String(init.body));
      this.posts.push(request);
      const response = await this.server.handle(input, init);
      if (!response.ok) return response;
      const receipt: CommandResponse = await response.json();
      this.commit({
        type: "command",
        seq: receipt.seq,
        commandId: request.commandId,
        action: request.action,
        actorId: this.server.account.id,
        actorType: "human",
        touches: touchesOf("b", request.action),
      });
      receipt.versions["board:b"] = this.server.versionOf("b", "board:b")!;
      return Response.json(receipt);
    }
    const response = await this.server.handle(input, init);
    const summary = url.pathname === root + "/summary";
    const detail = url.pathname.startsWith(root + "/cards/");
    if (
      !response.ok ||
      (!summary && !detail && url.pathname !== root + "/cards")
    )
      return response;
    const body = await response.json();
    const snapshot = Response.json(
      {
        ...body,
        aggregateRevision: this.revision,
        ...(summary && {
          boardVersion: this.server.versionOf("b", "board:b"),
          archiveRevision: String(this.archiveRevision),
        }),
        ...(detail && {
          version: this.server.versionOf("b", "card:" + body.card.id) ?? 0,
        }),
      },
      { headers: this.headers() },
    );
    const gate = this.gate;
    if (
      gate &&
      (gate.type === "summary"
        ? summary
        : url.searchParams.get("archived") === "1")
    ) {
      this.gate = undefined;
      this.held = gate.type;
      await gate.promise;
      this.held = undefined;
    }
    return snapshot;
  };
}

export async function openBoard(local = new LocalBoard()) {
  vi.stubGlobal("fetch", local.fetch);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onTestFinished(bindSession(session));
  api.setAccessToken(session.accessToken);
  const user = await api.me();
  const view = renderHook(() => ({ ...useBoard(), live: useBoardLive() }), {
    wrapper: ({ children }) => (
      <I18nProvider>
        <ToastProvider>
          <AuthContext.Provider
            value={{
              status: "authenticated",
              user,
              login: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              updateUser: vi.fn(),
            }}
          >
            <MemoryRouter initialEntries={["/board/b"]}>
              <BoardProvider>{children}</BoardProvider>
            </MemoryRouter>
          </AuthContext.Provider>
        </ToastProvider>
      </I18nProvider>
    ),
  });
  await waitFor(() => {
    if (local.held !== "archive")
      expect(view.result.current.board?.cards["past-60"]?.title).toBe(
        "past-60",
      );
    expect(local.active.size).toBe(1);
  });
  return { ...view, local };
}

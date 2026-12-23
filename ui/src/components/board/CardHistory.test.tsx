import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityFeedEntry, CardActivityEvent } from "@janosik/shared";

import { api } from "@/api/client";
import { CardHistory } from "@/components/board/CardHistory";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { BoardLiveProvider, createBoardLive } from "@/store/board-live";
import { FakeServer } from "@/test/fake-server";
import { foldHistory } from "@/utils/history-fold";

/**
 * The History view (TASK-37): server feed rows with "from → to" diffs,
 * per-keystroke folding, cursor pagination and the local-timeline fallback.
 */

const AT = 1_700_000_000_000;

function renderHistory() {
  return render(
    <I18nProvider>
      <TooltipProvider>
        <CardHistory cardId="card-1" boardId="b-1" updatedAt={1} />
      </TooltipProvider>
    </I18nProvider>,
  );
}

function commandEntry(
  overrides: Partial<ActivityFeedEntry> = {},
): ActivityFeedEntry {
  return {
    source: "command",
    id: "command-1",
    seq: 1,
    at: AT,
    type: "UPDATE_CARD",
    actorId: "user-2",
    cardId: "card-1",
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  api.clearAccessToken();
  api.onAuthLost = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("foldHistory", () => {
  it("folds consecutive quiet edits into one old → new row", () => {
    const folded = foldHistory([
      commandEntry({
        id: "e3",
        at: 1_000,
        changes: [{ field: "title", from: "ab", to: "abc" }],
      }),
      commandEntry({
        id: "e2",
        at: 900,
        changes: [{ field: "title", from: "a", to: "ab" }],
      }),
      commandEntry({
        id: "e1",
        at: 800,
        changes: [{ field: "title", from: "", to: "a" }],
      }),
    ]);
    expect(folded).toHaveLength(1);
    expect(folded[0].changes).toEqual([
      { field: "title", from: "", to: "abc" },
    ]);
  });

  it("keeps different actors and distant edits apart, drops touches", () => {
    const folded = foldHistory([
      commandEntry({ id: "e4", at: 10_000 }),
      commandEntry({ id: "e3", at: 9_000, actorId: "user-3" }),
      commandEntry({ id: "e2", at: 8_000 }),
      commandEntry({ id: "e1", at: 5_000 }),
      commandEntry({ id: "touch", at: 4_000, type: "TOUCH_CARD" }),
    ]);
    expect(folded.map((entry) => entry.id)).toEqual(["e4", "e3", "e2", "e1"]);
  });

  it.each([
    { actorType: "human" as const },
    { apiTokenId: "another-token" },
    { agentSessionId: "another-session" },
    { runId: "another-run" },
  ])("keeps edits separate when attribution changes by %o", (override) => {
    const agent = commandEntry({
      actorType: "agent",
      apiTokenId: "token",
      agentSessionId: "session",
      runId: "run",
    });
    const older = { ...agent, ...override, id: "older", at: AT - 100 };
    expect(foldHistory([agent, older])).toEqual([agent, older]);
  });
});

describe("CardHistory", () => {
  it("shows a busy skeleton until the first page arrives", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [commandEntry()]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      await gate;
      return server.handle(input, init);
    };
    vi.stubGlobal("fetch", handler);

    renderHistory();

    const skeleton = await screen.findByTestId("card-history-skeleton");
    expect(skeleton).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("No history yet")).not.toBeInTheDocument();

    act(() => release());

    expect(await screen.findByTestId("history-entry")).toBeInTheDocument();
    expect(
      screen.queryByTestId("card-history-skeleton"),
    ).not.toBeInTheDocument();
  });

  it("shows an administrator without linking to the board owner's profile", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      commandEntry({ id: "admin", actorType: "admin" }),
    ]);
    vi.stubGlobal("fetch", server.handle);
    renderHistory();
    expect(await screen.findByText("Administrator")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /administrator/i }),
    ).not.toBeInTheDocument();
  });
  it("renders sentences and from → to diffs from the server feed", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      commandEntry({
        id: "rename",
        changes: [{ field: "title", from: "Old", to: "New" }],
      }),
      commandEntry({
        id: "move",
        type: "MOVE_CARD",
        detail: "Done",
        changes: [{ field: "column", from: "Todo", to: "Done" }],
      }),
      {
        source: "activity",
        id: "comment",
        at: AT - 5_000,
        type: "comment_added",
        actorId: "user-3",
        cardId: "card-1",
      },
    ]);
    vi.stubGlobal("fetch", server.handle);
    renderHistory();

    expect(await screen.findByText("Title changed")).toBeInTheDocument();
    expect(screen.getByText("Moved to Done")).toBeInTheDocument();
    expect(screen.getByText("Added a comment")).toBeInTheDocument();

    const diffs = screen.getAllByTestId("history-diff");
    expect(diffs[0]).toHaveTextContent("Title");
    expect(diffs[0]).toHaveTextContent("Old");
    expect(diffs[0]).toHaveTextContent("New");
    expect(diffs[1]).toHaveTextContent("Column");
    expect(diffs[1]).toHaveTextContent("Todo");
    expect(diffs[1]).toHaveTextContent("Done");
  });

  it("ignores legacy text fields on a deleted-comment tombstone", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      {
        source: "activity",
        id: "deleted",
        at: AT,
        type: "comment_deleted",
        actorId: "user-3",
        cardId: "card-1",
        commentId: "comment-1",
        detail: "comment-1",
        details: { text: "Old body" },
        changes: [{ field: "comment", from: "Old body", to: null }],
      },
    ]);
    vi.stubGlobal("fetch", server.handle);
    renderHistory();

    const entry = await screen.findByTestId("history-entry");
    expect(entry).toHaveTextContent("Deleted a comment");
    expect(screen.queryByTestId("history-diff")).not.toBeInTheDocument();
    expect(entry).not.toHaveTextContent("Old body");
    expect(entry).not.toHaveTextContent("comment-1");
  });

  it("invalidates a legacy comment row that only carries detail", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      {
        source: "activity",
        id: "legacy-comment",
        at: AT,
        type: "comment_added",
        actorId: "user-3",
        cardId: "card-1",
        detail: "comment-legacy",
        changes: [{ field: "comment", from: null, to: "Legacy body" }],
      },
    ]);
    const live = createBoardLive();
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <BoardLiveProvider live={live}>
          <TooltipProvider>
            <CardHistory cardId="card-1" boardId="b-1" updatedAt={1} />
          </TooltipProvider>
        </BoardLiveProvider>
      </I18nProvider>,
    );
    expect(await screen.findByText("Legacy body")).toBeInTheDocument();

    server.seedActivity("card-1", []);
    act(() => {
      live.activity.publish({
        type: "activity",
        id: "activity-legacy-deleted",
        boardId: "b-1",
        cardId: "card-1",
        at: AT + 1,
        kind: "comment_deleted",
        detail: "comment-legacy",
      });
    });

    await waitFor(() =>
      expect(screen.queryByText("Legacy body")).not.toBeInTheDocument(),
    );
  });

  it("keeps a token's edit and badge separate from its owner's next edit", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      commandEntry({
        id: "human",
        actorType: "human",
        changes: [{ field: "title", from: "", to: "Owner title" }],
      }),
      commandEntry({
        id: "agent",
        actorType: "agent",
        apiTokenId: "token",
        at: AT - 100,
        changes: [{ field: "description", from: "", to: "Agent notes" }],
      }),
    ]);
    vi.stubGlobal("fetch", server.handle);
    renderHistory();

    const rows = await screen.findAllByTestId("history-entry");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Owner title");
    expect(within(rows[0]).queryByTestId("actor-agent-badge")).toBeNull();
    expect(rows[1]).toHaveTextContent("Agent notes");
    expect(within(rows[1]).getByTestId("actor-agent-badge")).toHaveTextContent(
      "AI",
    );
  });

  it("shows the token, session and run behind an agent command (TASK-166.13)", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      commandEntry({
        id: "agent",
        actorType: "agent",
        apiTokenId: "token-qa-123456",
        agentSessionId: "session-abcdef",
        runId: "run-987654",
        agentName: "QA agent",
      }),
    ]);
    vi.stubGlobal("fetch", server.handle);
    renderHistory();

    const attribution = await screen.findByTestId("agent-attribution");
    expect(attribution).toHaveTextContent("QA agent");
    expect(screen.getByTestId("agent-attribution-token")).toHaveTextContent(
      "token-qa",
    );
    expect(screen.getByTestId("agent-attribution-session")).toHaveTextContent(
      "session-",
    );
    expect(screen.getByTestId("agent-attribution-run")).toHaveTextContent(
      "run-9876",
    );
  });

  it("renders the priority sentence with the localized level name", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      commandEntry({
        id: "priority",
        type: "SET_CARD_PRIORITY",
        changes: [{ field: "priority", from: "medium", to: "blocker" }],
      }),
    ]);
    vi.stubGlobal("fetch", server.handle);
    renderHistory();

    expect(
      await screen.findByText("Priority changed to Blocker"),
    ).toBeInTheDocument();

    const diffs = screen.getAllByTestId("history-diff");
    expect(diffs[0]).toHaveTextContent("Priority");
    expect(diffs[0]).toHaveTextContent("Medium");
    expect(diffs[0]).toHaveTextContent("Blocker");
  });

  it("renders the assignee sentence with the member fallback (TASK-49)", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      commandEntry({
        id: "assign",
        type: "SET_CARD_ASSIGN",
        changes: [{ field: "assignee", from: null, to: "u-boris" }],
      }),
      commandEntry({
        id: "unassign",
        seq: 2,
        type: "SET_CARD_ASSIGN",
        changes: [{ field: "assignee", from: "u-boris", to: null }],
      }),
    ]);
    vi.stubGlobal("fetch", server.handle);
    renderHistory();

    // The member directory is empty here — the raw id surfaces as the
    // name fallback; the unassign half reads as the localized sentence.
    expect(
      await screen.findByText("Assignee changed to u-boris"),
    ).toBeInTheDocument();
    expect(screen.getByText("Removed the assignee")).toBeInTheDocument();
    const diffs = screen.getAllByTestId("history-diff");
    expect(diffs[0]).toHaveTextContent("Assignee");
    expect(diffs[0]).toHaveTextContent("u-boris");
  });

  it("highlights only the changed fragment of a long description", async () => {
    const server = new FakeServer();
    const wall = "0123456789".repeat(10); // 100 identical chars on both sides
    server.seedActivity("card-1", [
      commandEntry({
        id: "desc",
        changes: [
          {
            field: "description",
            from: `${wall}A${wall}`,
            to: `${wall}B${wall}`,
          },
        ],
      }),
    ]);
    vi.stubGlobal("fetch", server.handle);
    renderHistory();

    expect(await screen.findByText("Description changed")).toBeInTheDocument();
    const diff = screen.getByTestId("history-diff");
    expect(diff).toHaveTextContent("…");
    expect(screen.getByText("A")).toHaveAttribute("data-diff", "removed");
    expect(screen.getByText("B")).toHaveAttribute("data-diff", "added");
  });

  it("loads older pages with the cursor", async () => {
    const server = new FakeServer();
    server.seedActivity(
      "card-1",
      Array.from({ length: 51 }, (_, index) =>
        commandEntry({
          id: `entry-${index}`,
          at: AT - index * 3_000,
          changes: [{ field: "title", from: `a${index}`, to: `b${index}` }],
        }),
      ),
    );
    vi.stubGlobal("fetch", server.handle);
    renderHistory();

    expect(await screen.findAllByTestId("history-entry")).toHaveLength(50);
    fireEvent.click(screen.getByTestId("history-show-older"));
    await waitFor(() =>
      expect(screen.getAllByTestId("history-entry")).toHaveLength(51),
    );
  });

  it("keeps commands and activity with equal ids distinct across pagination and refresh", async () => {
    const command = commandEntry({
      id: "shared",
      type: "MOVE_CARD",
      detail: "Done",
    });
    const activity: ActivityFeedEntry = {
      source: "activity",
      id: "other",
      type: "comment_added",
      at: AT - 1,
      actorId: "user-2",
      cardId: "card-1",
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ items: [command, activity], nextCursor: "older" }),
      )
      .mockResolvedValueOnce(
        Response.json({
          items: [
            { ...activity, id: "shared", type: "comment_deleted", at: AT - 2 },
          ],
          nextCursor: null,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          items: [
            { ...command, id: "other", detail: "Doing", at: AT + 1 },
            command,
          ],
          nextCursor: "older",
        }),
      );
    vi.stubGlobal("fetch", fetch);
    const history = (updatedAt: number) => (
      <I18nProvider>
        <TooltipProvider>
          <CardHistory cardId="card-1" boardId="b-1" updatedAt={updatedAt} />
        </TooltipProvider>
      </I18nProvider>
    );
    const view = render(history(1));
    fireEvent.click(await screen.findByTestId("history-show-older"));
    expect(await screen.findByText("Deleted a comment")).toBeInTheDocument();
    expect(screen.getByText("Moved to Done")).toBeInTheDocument();
    view.rerender(history(2));
    expect(await screen.findByText("Moved to Doing")).toBeInTheDocument();
    expect(screen.getByText("Moved to Done")).toBeInTheDocument();
    expect(screen.getByText("Added a comment")).toBeInTheDocument();
    expect(screen.getByText("Deleted a comment")).toBeInTheDocument();
  });

  it("falls back to the local timeline without a server", () => {
    vi.unstubAllEnvs();
    const local: CardActivityEvent[] = [
      { id: "e1", type: "created", at: AT - 100, actorId: null },
      {
        id: "e2",
        type: "renamed",
        at: AT,
        actorId: "user-2",
        detail: "",
      },
    ];
    render(
      <I18nProvider>
        <TooltipProvider>
          <CardHistory
            cardId="card-1"
            boardId="b-1"
            updatedAt={AT}
            localActivity={local}
          />
        </TooltipProvider>
      </I18nProvider>,
    );

    expect(screen.getByText("Title changed")).toBeInTheDocument();
    expect(screen.getByText("Created")).toBeInTheDocument();
  });

  it("refetches the moment one of the card's commands commits", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [commandEntry({ id: "first" })]);
    const live = createBoardLive();
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <BoardLiveProvider live={live}>
          <TooltipProvider>
            <CardHistory cardId="card-1" boardId="b-1" updatedAt={1} />
          </TooltipProvider>
        </BoardLiveProvider>
      </I18nProvider>,
    );
    expect(await screen.findByTestId("history-entry")).toBeInTheDocument();

    // The command settled on the server and the feed gained a row — the
    // commit signal alone must surface it (no further edits, no blur).
    server.seedActivity("card-1", [
      commandEntry({
        id: "second",
        type: "SET_CHECKLIST_ITEM_DONE",
        detail: "item",
        at: AT + 1_000,
      }),
    ]);
    act(() => {
      live.commits.publish("b-1", ["card-1"]);
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("history-entry")).toHaveLength(2),
    );
  });

  it("drops a cached comment diff when a comment is deleted over SSE", async () => {
    const server = new FakeServer();
    const commentEntry = {
      source: "activity" as const,
      id: "comment-update",
      at: AT,
      type: "comment_updated",
      actorId: "user-2",
      cardId: "card-1",
      commentId: "comment-1",
      changes: [{ field: "comment", from: "Old secret", to: "New secret" }],
    };
    server.seedActivity("card-1", [commentEntry]);
    const live = createBoardLive();
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <BoardLiveProvider live={live}>
          <TooltipProvider>
            <CardHistory cardId="card-1" boardId="b-1" updatedAt={1} />
          </TooltipProvider>
        </BoardLiveProvider>
      </I18nProvider>,
    );
    expect(await screen.findByTestId("history-diff")).toHaveTextContent(
      "Old secret",
    );

    // The server now returns only text-free tombstones, and the master frame
    // carries no actor — invalidation keys on the typed comment id.
    server.seedActivity("card-1", [
      {
        source: "activity",
        id: "comment-added",
        at: AT - 1,
        type: "comment_added",
        actorId: "user-2",
        cardId: "card-1",
        commentId: "comment-1",
      },
      {
        source: "activity",
        id: "comment-deleted",
        at: AT + 1,
        type: "comment_deleted",
        actorId: "user-2",
        cardId: "card-1",
        commentId: "comment-1",
      },
    ]);
    const seen: string[] = [];
    const off = live.activity.subscribe((event) =>
      seen.push(event.type === "activity" ? event.kind : event.type),
    );
    act(() => {
      live.activity.publish({
        type: "activity",
        id: "activity-deleted",
        boardId: "b-1",
        cardId: "card-1",
        at: AT + 1,
        kind: "comment_deleted",
        commentId: "comment-1",
      });
    });
    expect(seen).toEqual(["comment_deleted"]);
    off();
    await waitFor(() =>
      expect(screen.queryByTestId("history-diff")).not.toBeInTheDocument(),
    );
    expect(screen.queryByText("Old secret")).not.toBeInTheDocument();
    expect(screen.queryByText("New secret")).not.toBeInTheDocument();
    expect(screen.getByText("Added a comment")).toBeInTheDocument();
    expect(screen.getByText("Deleted a comment")).toBeInTheDocument();
  });

  it("discards a stale in-flight history page after the deletion frame", async () => {
    const server = new FakeServer();
    server.seedActivity("card-1", [
      {
        source: "activity",
        id: "comment-update",
        at: AT,
        type: "comment_updated",
        actorId: "user-2",
        cardId: "card-1",
        commentId: "comment-1",
        changes: [{ field: "comment", from: "Stale old", to: "Stale new" }],
      },
    ]);
    let listCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      const response = await server.handle(input, init);
      if (url.includes("/cards/card-1/activity")) {
        listCalls += 1;
        if (listCalls >= 2) await gate;
      }
      return response;
    };
    vi.stubGlobal("fetch", handler);
    const live = createBoardLive();
    render(
      <I18nProvider>
        <BoardLiveProvider live={live}>
          <TooltipProvider>
            <CardHistory cardId="card-1" boardId="b-1" updatedAt={1} />
          </TooltipProvider>
        </BoardLiveProvider>
      </I18nProvider>,
    );
    expect(await screen.findByTestId("history-diff")).toHaveTextContent(
      "Stale old",
    );

    act(() => {
      live.commits.publish("b-1", ["card-1"]);
    });
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
    server.seedActivity("card-1", []);
    act(() => {
      live.activity.publish({
        type: "activity",
        id: "activity-deleted",
        boardId: "b-1",
        cardId: "card-1",
        at: AT + 1,
        kind: "comment_deleted",
        commentId: "comment-1",
      });
    });
    act(() => release());

    await waitFor(() =>
      expect(screen.queryByTestId("history-diff")).not.toBeInTheDocument(),
    );
  });

  it("shows a restored comment again after delete then refetch", async () => {
    const server = new FakeServer();
    const liveEntry: ActivityFeedEntry = {
      source: "activity",
      id: "comment-update",
      at: AT,
      type: "comment_updated",
      actorId: "user-2",
      cardId: "card-1",
      commentId: "comment-1",
      changes: [{ field: "comment", from: "Restored old", to: "Restored new" }],
    };
    server.seedActivity("card-1", [liveEntry]);
    const live = createBoardLive();
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <BoardLiveProvider live={live}>
          <TooltipProvider>
            <CardHistory cardId="card-1" boardId="b-1" updatedAt={1} />
          </TooltipProvider>
        </BoardLiveProvider>
      </I18nProvider>,
    );
    expect(await screen.findByTestId("history-diff")).toHaveTextContent(
      "Restored old",
    );

    server.seedActivity("card-1", []);
    act(() => {
      live.activity.publish({
        type: "activity",
        id: "activity-deleted",
        boardId: "b-1",
        cardId: "card-1",
        at: AT + 1,
        kind: "comment_deleted",
        commentId: "comment-1",
      });
    });
    await waitFor(() =>
      expect(screen.queryByTestId("history-diff")).not.toBeInTheDocument(),
    );

    // The master restored the row; a fresh feed response must be accepted.
    server.seedActivity("card-1", [liveEntry]);
    act(() => {
      live.commits.publish("b-1", ["card-1"]);
    });
    expect(await screen.findByTestId("history-diff")).toHaveTextContent(
      "Restored old",
    );
  });

  it("replaces a same-id comment_added projection after restore", async () => {
    const server = new FakeServer();
    const liveEntry: ActivityFeedEntry = {
      source: "activity",
      id: "comment-added",
      at: AT,
      type: "comment_added",
      actorId: "user-2",
      cardId: "card-1",
      commentId: "comment-1",
      changes: [{ field: "comment", from: null, to: "Restored body" }],
    };
    server.seedActivity("card-1", [liveEntry]);
    const live = createBoardLive();
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <BoardLiveProvider live={live}>
          <TooltipProvider>
            <CardHistory cardId="card-1" boardId="b-1" updatedAt={1} />
          </TooltipProvider>
        </BoardLiveProvider>
      </I18nProvider>,
    );
    expect(await screen.findByText("Restored body")).toBeInTheDocument();

    server.seedActivity("card-1", [{ ...liveEntry, changes: undefined }]);
    act(() => {
      live.activity.publish({
        type: "activity",
        id: "activity-deleted",
        boardId: "b-1",
        cardId: "card-1",
        at: AT + 1,
        kind: "comment_deleted",
        commentId: "comment-1",
      });
      live.commits.publish("b-1", ["card-1"]);
    });
    await waitFor(() =>
      expect(screen.queryByText("Restored body")).not.toBeInTheDocument(),
    );

    // Restore keeps the same Activity id but changes the projection back to a
    // body-bearing comment_added row; the newest page must win.
    server.seedActivity("card-1", [liveEntry]);
    act(() => {
      live.commits.publish("b-1", ["card-1"]);
    });
    expect(await screen.findByText("Restored body")).toBeInTheDocument();
  });
});

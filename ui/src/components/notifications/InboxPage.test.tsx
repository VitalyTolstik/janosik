import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { notificationCategory } from "@janosik/shared";
import type {
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationPage,
  BoardInvitationDto,
} from "@janosik/shared";

import { api } from "@/api/client";
import { AuthProvider } from "@/auth/AuthContext";
import { NotificationsBell } from "@/components/NotificationsBell";
import { InboxPage } from "@/components/notifications/InboxPage";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { BoardProvider } from "@/store/BoardContext";
import { FakeServer } from "@/test/fake-server";
import { inboxTabFromSearch } from "@/utils/inbox-tab";
import { resetInboxSummary } from "@/utils/inbox-summary-events";

const NOW = 1_700_000_000_000;

const INVITATION: BoardInvitationDto = {
  id: "inv-1",
  boardId: "b-1",
  boardTitle: "Design System",
  role: "MEMBER",
  expiresAt: null,
  createdAt: NOW,
  invitedByName: "Anna Meyer",
  invitedByEmail: "anna@example.com",
};

type FetchHandler = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

function item(
  patch: Partial<AttentionNotificationDto> &
    Pick<AttentionNotificationDto, "id" | "type">,
): AttentionNotificationDto {
  return {
    boardId: "b-1",
    category: notificationCategory(patch.type),
    cardId: null,
    cardState: null,
    boardArchived: false,
    title: "Needs attention",
    body: null,
    data: null,
    readAt: null,
    createdAt: NOW,
    ...patch,
  };
}

function page(
  items: AttentionNotificationDto[],
  counts?: Partial<AttentionNotificationCounts>,
): AttentionNotificationPage {
  const unread = items.filter((row) => row.readAt === null);
  return {
    items,
    nextCursor: null,
    unreadCount: unread.length,
    counts: {
      all: unread.length,
      mentions: unread.filter((row) => row.category === "mention").length,
      approvals: unread.filter((row) => row.category === "approval").length,
      system: unread.filter((row) => row.category === "system").length,
      ...counts,
    },
  };
}

function seedBoard(server: FakeServer, id = "b-1", title = "Website Redesign") {
  server.seed({
    id,
    title,
    columns: [{ id: `${id}-col`, title: "To do", cardIds: [], createdAt: NOW }],
    cards: {},
    labels: [],
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function notificationsHandler(
  server: FakeServer,
  read: (url: URL) => AttentionNotificationPage,
  requests: URL[] = [],
): FetchHandler {
  return async (input, init) => {
    const url = new URL(String(input), "http://api.test");
    if (url.pathname === "/api/v1/users/me/notifications") {
      requests.push(url);
      return Response.json(read(url));
    }
    if (url.pathname.endsWith("/read")) {
      const id = url.pathname.split("/").at(-2) ?? "";
      return Response.json(
        item({ id, type: "comment.mention", readAt: NOW + 1 }),
      );
    }
    if (url.pathname.endsWith("/unread")) {
      const id = url.pathname.split("/").at(-2) ?? "";
      return Response.json(item({ id, type: "comment.mention", readAt: null }));
    }
    if (url.pathname === "/api/v1/users/me/notifications/read-all") {
      return Response.json({
        updated: 1,
        counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
      });
    }
    return server.handle(input, init);
  };
}

function mockMatchMedia(minWidth1080: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === "(min-width: 1080px)" ? minWidth1080 : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location">{`${location.pathname}${location.search}`}</span>
  );
}

function renderPage(
  server: FakeServer,
  handler: FetchHandler = server.handle,
  entry = "/inbox",
  withBell = false,
) {
  vi.stubGlobal("fetch", handler);
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={[entry]}>
                <ToastProvider>
                  <AuthProvider>
                    <BoardProvider>
                      {withBell ? <NotificationsBell /> : null}
                      <LocationProbe />
                      <InboxPage />
                    </BoardProvider>
                  </AuthProvider>
                </ToastProvider>
              </MemoryRouter>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

function InboxRouteHarness() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <NotificationsBell />
      <button type="button" onClick={() => navigate("/inbox")}>
        Open inbox route
      </button>
      <button type="button" onClick={() => navigate("/board/b-1")}>
        Leave inbox route
      </button>
      <button type="button" onClick={() => navigate("/inbox?tab=invitations")}>
        Re-enter inbox link
      </button>
      <LocationProbe />
      {location.pathname === "/inbox" ? <InboxPage /> : null}
    </>
  );
}

function renderRouteHarness(handler: FetchHandler) {
  vi.stubGlobal("fetch", handler);
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/board/b-1"]}>
                <ToastProvider>
                  <AuthProvider>
                    <BoardProvider>
                      <InboxRouteHarness />
                    </BoardProvider>
                  </AuthProvider>
                </ToastProvider>
              </MemoryRouter>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

async function waitForPage() {
  return screen.findByRole("heading", { name: "Inbox" });
}

describe("InboxPage (INBOX-04)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
    resetInboxSummary();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("parses deep links and falls back to All for unknown tabs", () => {
    expect(inboxTabFromSearch("")).toBe("all");
    expect(inboxTabFromSearch("?tab=mentions")).toBe("mentions");
    expect(inboxTabFromSearch("?tab=invitations")).toBe("invitations");
    expect(inboxTabFromSearch("?tab=approvals")).toBe("approvals");
    expect(inboxTabFromSearch("?tab=system")).toBe("system");
    expect(inboxTabFromSearch("?tab=bogus")).toBe("all");
  });

  it("renders the real page header, grouped All and Earlier history", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const requests: URL[] = [];
    const unreadMention = item({
      id: "m1",
      type: "comment.mention",
      title: "Anna mentioned you",
    });
    const readMention = item({
      id: "old",
      type: "card.assigned",
      title: "Older assignment",
      readAt: NOW + 1,
    });
    renderPage(
      server,
      notificationsHandler(
        server,
        () => page([unreadMention, readMention]),
        requests,
      ),
    );

    await waitForPage();
    expect(screen.getByText("Personal inbox")).toBeVisible();
    expect(screen.getByText("Personal inbox")).toHaveClass("text-ui-meta");
    expect(
      screen.getByText(
        "Mentions, invitations and account updates for you. Approval decisions stay in Agents.",
      ),
    ).toBeVisible();
    expect(screen.getByTestId("inbox-tab-count-all")).toHaveTextContent("2");
    expect(screen.getByTestId("inbox-tab-count-invitations")).toHaveTextContent(
      "1",
    );
    expect(screen.getByText("Waiting for you")).toBeVisible();
    expect(screen.getByText("Anna mentioned you")).toBeVisible();
    expect(screen.getByText("New card assignment")).toBeVisible();
    expect(screen.getByText("Earlier")).toBeVisible();
    expect(screen.queryByTestId("inbox-rail")).not.toBeInTheDocument();
    expect(requests[0]?.searchParams.get("limit")).toBe("10");
    expect(requests[0]?.searchParams.get("category")).toBeNull();
    expect(requests[0]?.searchParams.get("unreadOnly")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { name: "Inbox" }),
      ),
    );
  });

  it("loads ten rows at a time and keeps the older page through a soft refresh", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const first = Array.from({ length: 10 }, (_, index) =>
      item({ id: `first-${index}`, type: "agent.blocked" }),
    );
    const second = Array.from({ length: 10 }, (_, index) =>
      item({ id: `second-${index}`, type: "agent.blocked" }),
    );
    const requests: URL[] = [];
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        requests.push(url);
        const cursor = url.searchParams.get("cursor");
        const limit = Number(url.searchParams.get("limit") ?? "10");
        if (cursor !== null) {
          return Response.json({ ...page(second), nextCursor: null });
        }
        const rows = [...first, ...second].slice(0, limit);
        return Response.json({
          ...page(rows),
          nextCursor: rows.length < 20 ? "cursor-1" : null,
        });
      }
      return server.handle(input, init);
    };
    renderPage(server, handler, "/inbox?tab=approvals");

    await waitForPage();
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    expect(await screen.findAllByTestId("inbox-row")).toHaveLength(10);
    expect(screen.getByTestId("inbox-load-more")).toHaveTextContent(
      "Show more",
    );
    await userEvent.click(screen.getByTestId("inbox-load-more"));
    await waitFor(() =>
      expect(screen.getAllByTestId("inbox-row")).toHaveLength(20),
    );

    expect(requests[0]?.searchParams.get("limit")).toBe("10");
    const pages = requests.filter((url) => url.searchParams.has("cursor"));
    expect(pages).toHaveLength(1);
    expect(pages[0]?.searchParams.get("cursor")).toBe("cursor-1");
    expect(pages[0]?.searchParams.get("limit")).toBe("10");

    // Stream admission can refresh the snapshot before the user clicks.
    // Check the window requested by this focus event, not a fixed GET number.
    const beforeFocus = requests.length;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(requests.length).toBeGreaterThan(beforeFocus));
    expect(requests[beforeFocus]?.searchParams.get("cursor")).toBeNull();
    expect(requests[beforeFocus]?.searchParams.get("limit")).toBe("20");
    expect(screen.getAllByTestId("inbox-row")).toHaveLength(20);
  });

  it("does not skip a burst of new notifications past the loaded cursor", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const oldRows = Array.from({ length: 20 }, (_, index) =>
      item({
        id: `old-${index}`,
        type: "card.assigned",
        data: { actorName: `Old ${index + 1}`, cardIds: ["c-1"] },
      }),
    );
    const newRows = Array.from({ length: 11 }, (_, index) =>
      item({
        id: `new-${index}`,
        type: "card.assigned",
        data: { actorName: `New ${index + 1}`, cardIds: ["c-1"] },
      }),
    );
    let arrived = false;
    const requests: URL[] = [];
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname !== "/api/v1/users/me/notifications") {
        return server.handle(input, init);
      }
      requests.push(url);
      const cursor = url.searchParams.get("cursor");
      const limit = Number(url.searchParams.get("limit") ?? "10");
      const all = arrived ? [...newRows, ...oldRows] : oldRows;
      if (cursor === "old-cursor") {
        return Response.json({ ...page(oldRows.slice(10)), nextCursor: null });
      }
      if (cursor === "burst-cursor") {
        return Response.json({
          ...page(all.slice(20)),
          nextCursor: null,
        });
      }
      const rows = all.slice(0, limit);
      return Response.json({
        ...page(rows),
        nextCursor:
          rows.length < all.length
            ? arrived
              ? "burst-cursor"
              : "old-cursor"
            : null,
      });
    };
    renderPage(server, handler, "/inbox?tab=system");

    await waitForPage();
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    expect(await screen.findAllByTestId("inbox-row")).toHaveLength(10);
    await userEvent.click(screen.getByTestId("inbox-load-more"));
    await waitFor(() =>
      expect(screen.getAllByTestId("inbox-row")).toHaveLength(20),
    );

    arrived = true;
    const beforeFocus = requests.length;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(requests.length).toBeGreaterThan(beforeFocus));
    expect(requests[beforeFocus]?.searchParams.get("limit")).toBe("20");
    expect(requests[beforeFocus]?.searchParams.get("cursor")).toBeNull();

    // The fresh 20-row window includes all eleven new rows, so the eleventh
    // is visible rather than living in the gap after the stale cursor.
    expect(
      await screen.findByText("New 11 assigned you cards (1)."),
    ).toBeVisible();
    expect(screen.getAllByTestId("inbox-row")).toHaveLength(20);
    expect(screen.getByTestId("inbox-load-more")).toBeVisible();
    await userEvent.click(screen.getByTestId("inbox-load-more"));
    await waitFor(() =>
      expect(screen.getAllByTestId("inbox-row")).toHaveLength(31),
    );
    expect(
      requests
        .filter((url) => url.searchParams.has("cursor"))
        .map((url) => url.searchParams.get("cursor")),
    ).toEqual(["old-cursor", "burst-cursor"]);
    expect(screen.getAllByText("Old 10 assigned you cards (1).")).toHaveLength(
      1,
    );
  });

  it("drops paginated rows that become read under the unread-only filter", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const rows = Array.from({ length: 20 }, (_, index) =>
      item({
        id: `unread-${index}`,
        type: "card.assigned",
        data: { actorName: `Unread ${index}`, cardIds: ["c-1"] },
      }),
    );
    let readId: string | null = null;
    let allRead = false;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname !== "/api/v1/users/me/notifications") {
        return server.handle(input, init);
      }
      const cursor = url.searchParams.get("cursor");
      const limit = Number(url.searchParams.get("limit") ?? "10");
      const visible = allRead ? [] : rows.filter((row) => row.id !== readId);
      if (cursor === "unread-cursor") {
        return Response.json({
          ...page(visible.slice(10)),
          nextCursor: null,
        });
      }
      if (cursor === "unread-cursor-2") {
        return Response.json({ ...page(visible.slice(20)), nextCursor: null });
      }
      return Response.json({
        ...page(visible.slice(0, limit)),
        nextCursor:
          visible.length > limit
            ? readId === null
              ? "unread-cursor"
              : "unread-cursor-2"
            : null,
      });
    };
    renderPage(server, handler, "/inbox?tab=system&unread=1");

    await waitForPage();
    expect(await screen.findAllByTestId("inbox-row")).toHaveLength(10);
    await userEvent.click(screen.getByTestId("inbox-load-more"));
    await waitFor(() =>
      expect(screen.getAllByTestId("inbox-row")).toHaveLength(20),
    );

    readId = "unread-15";
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("inbox-row")).toHaveLength(19),
    );
    expect(
      screen.queryByText("Unread 15 assigned you cards (1)."),
    ).not.toBeInTheDocument();

    allRead = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(screen.queryAllByTestId("inbox-row")).toHaveLength(0),
    );
    expect(await screen.findByText("Nothing here")).toBeVisible();
  });

  it("recovers a write between the initial snapshot and reader admission", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const admit = deferred<void>();
    const first = item({
      id: "initial",
      type: "card.assigned",
      data: { actorName: "Initial", cardIds: ["c-1"] },
    });
    const missed = item({
      ...first,
      id: "missed",
      data: { actorName: "During discovery", cardIds: ["c-2"] },
    });
    const respond = notificationsHandler(server, () =>
      page(server.hasPersonalStream() ? [missed, first] : [first]),
    );
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/events") await admit.promise;
      return respond(input, init);
    };
    renderPage(server, handler, "/inbox?tab=system");
    expect(
      await screen.findByText("Initial assigned you cards (1)."),
    ).toBeVisible();
    expect(server.hasPersonalStream()).toBe(false);
    // The server does not replay frames published before admission.
    admit.resolve();
    expect(
      await screen.findByText("During discovery assigned you cards (1)."),
    ).toBeVisible();
    expect(server.hasPersonalStream()).toBe(true);
    expect(screen.getAllByTestId("inbox-row")).toHaveLength(2);
  });

  it("keeps a dropped first-page row reachable after a live insert", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    let rows = Array.from({ length: 10 }, (_, index) =>
      item({
        id: `old-${index}`,
        type: "card.assigned",
        data: { actorName: `Old ${index + 1}`, cardIds: ["c-1"] },
      }),
    );
    const requests: URL[] = [];
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname !== "/api/v1/users/me/notifications") {
        return server.handle(input, init);
      }
      requests.push(url);
      const cursor = url.searchParams.get("cursor");
      const offset =
        cursor === null ? 0 : Number(cursor.replace("cursor-", ""));
      const limit = Number(url.searchParams.get("limit") ?? "10");
      const pageRows = rows.slice(offset, offset + limit);
      const nextOffset = offset + pageRows.length;
      return Response.json({
        ...page(pageRows),
        nextCursor: nextOffset < rows.length ? `cursor-${nextOffset}` : null,
      });
    };
    renderPage(server, handler, "/inbox?tab=system");

    await waitForPage();
    expect(await screen.findAllByTestId("inbox-row")).toHaveLength(10);
    expect(screen.queryByTestId("inbox-load-more")).toBeNull();

    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    const created = item({
      id: "live-new",
      type: "card.assigned",
      data: { actorName: "Live announcer", cardIds: ["c-1"] },
    });
    rows = [created, ...rows];
    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: created,
      }),
    );

    expect(
      await screen.findByText("Live announcer assigned you cards (1)."),
    ).toBeVisible();
    await waitFor(() =>
      expect(screen.getAllByTestId("inbox-row")).toHaveLength(10),
    );
    const more = await screen.findByTestId("inbox-load-more");
    expect(more).toHaveTextContent("Show more");
    expect(
      requests.some((url) => url.searchParams.get("cursor") === null),
    ).toBe(true);

    await userEvent.click(more);
    await waitFor(() =>
      expect(screen.getAllByTestId("inbox-row")).toHaveLength(11),
    );
    expect(screen.getByText("Old 10 assigned you cards (1).")).toBeVisible();
    expect(screen.getAllByText("Old 10 assigned you cards (1).")).toHaveLength(
      1,
    );
    expect(requests.at(-1)?.searchParams.get("cursor")).toBe("cursor-10");
  });

  it("renders the rich mention snapshot with a two-line excerpt", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const row = item({
      id: "m-rich",
      type: "comment.mention",
      title: "You were mentioned",
      data: {
        cardId: "c-1",
        commentId: "cm-1",
        actorName: "Anna Meyer",
        boardTitle: "Website Redesign",
        cardTitle: "Checkout flow copy",
        excerpt: "Could you check this, @Mira?",
      },
    });
    renderPage(
      server,
      notificationsHandler(server, () => page([row])),
    );

    await waitForPage();
    expect(await screen.findByTestId("inbox-mention-title")).toHaveTextContent(
      "Anna Meyer mentioned you",
    );
    expect(screen.getByTestId("inbox-mention-context")).toHaveTextContent(
      "Checkout flow copy · Website Redesign",
    );
    expect(screen.getByTestId("inbox-mention-excerpt")).toHaveClass(
      "line-clamp-2",
    );
    expect(screen.getByTestId("inbox-row-link")).toHaveAttribute(
      "href",
      "/board/b-1?card=c-1&comment=cm-1",
    );
  });

  it.each([
    ["mentions", "Tags / @", "Anna mentioned you"],
    ["invitations", "Access", "Design System"],
    ["approvals", "Changes", "Approval needed"],
    ["system", "System", "New card assignment"],
  ] as const)(
    "opens the %s deep link and renders only that tab",
    async (tabId, tabName, text) => {
      mockMatchMedia(false);
      const server = new FakeServer();
      if (tabId === "invitations") server.invitations.push({ ...INVITATION });
      const rows = [
        item({
          id: "m1",
          type: "comment.mention",
          title: "Anna mentioned you",
        }),
        item({
          id: "a1",
          type: "approval.requested",
          title: "Approval requested",
        }),
        item({ id: "s1", type: "card.assigned", title: "Assignment update" }),
      ];
      renderPage(
        server,
        notificationsHandler(server, (url) => {
          const category = url.searchParams.get("category");
          return page(
            category === null
              ? rows
              : rows.filter(
                  (row) =>
                    row.category ===
                    (category === "mentions"
                      ? "mention"
                      : category === "approvals"
                        ? "approval"
                        : "system"),
                ),
          );
        }),
        `/inbox?tab=${tabId}`,
      );

      await waitForPage();
      const active = screen.getByTestId(`inbox-tab-${tabId}`);
      expect(active).toHaveAttribute("aria-selected", "true");
      expect(active).toHaveAttribute("aria-current", "page");
      expect(await screen.findByText(text)).toBeVisible();
      if (tabId !== "invitations") {
        expect(screen.getByTestId("inbox-page-unread-only")).toBeVisible();
        expect(screen.getByTestId("inbox-page-mark-all")).toBeVisible();
      }
      expect(screen.getByTestId(`inbox-tab-${tabId}`)).toHaveTextContent(
        tabName,
      );
    },
  );

  it("normalizes an unknown tab to All in the URL and the tablist", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    renderPage(
      server,
      notificationsHandler(server, () => page([])),
      "/inbox?tab=nope",
    );

    await waitForPage();
    expect(screen.getByTestId("inbox-tab-all")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/inbox"),
    );
  });

  it.each([
    ["/inbox", "You’re all caught up", "Open board"],
    ["/inbox?tab=mentions", "No mentions yet", "Open board"],
    ["/inbox?tab=invitations", "No pending invitations", "Open board"],
    ["/inbox?tab=approvals", "No approval updates", "Open board"],
    ["/inbox?tab=system", "Nothing here", "Open board"],
  ])(
    "shows the %s empty state with one primary action and the settings link",
    async (entry, title, action) => {
      mockMatchMedia(false);
      const server = new FakeServer();
      renderPage(
        server,
        notificationsHandler(server, () => page([])),
        entry,
      );

      await waitForPage();
      expect(await screen.findByText(title)).toBeVisible();
      const actionLink = screen.getByTestId("inbox-empty-action");
      expect(actionLink).toHaveTextContent(action);
      expect(
        screen.getByTestId("inbox-empty-settings").getAttribute("href"),
      ).toContain("account=preferences");
    },
  );

  it("hides read actions on Invitations and drops the separation note", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    renderPage(
      server,
      notificationsHandler(server, () => page([])),
      "/inbox?tab=invitations",
    );

    await waitForPage();
    expect(
      screen.queryByText("Separate from notifications"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("invitation-row")).toHaveTextContent(
      "Design System",
    );
    expect(
      within(screen.getByTestId("invitation-row")).queryByTestId(
        "inbox-unread-dot",
      ),
    ).toBeNull();
    expect(screen.queryByTestId("inbox-page-unread-only")).toBeNull();
    expect(screen.queryByTestId("inbox-page-mark-all")).toBeNull();
    expect(screen.queryByTestId("inbox-row")).toBeNull();
    expect(screen.getByTestId("inbox-page-settings")).toBeVisible();
    expect(
      within(screen.getByTestId("invitation-row")).getByTestId(
        "invitation-accept",
      ),
    ).toBeVisible();
  });

  it("shows the approval banner without approve/reject controls", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    seedBoard(server);
    renderPage(
      server,
      notificationsHandler(server, () =>
        page([
          item({
            id: "a1",
            type: "approval.requested",
            title: "Approval requested",
            data: { approvalId: "ap-1" },
          }),
        ]),
      ),
      "/inbox?tab=approvals",
    );

    await waitForPage();
    expect(
      await screen.findByText("Approval decisions happen in Agents"),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Open Agents" })).toHaveAttribute(
      "href",
      "/agents",
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("inbox-row-link").getAttribute("href"),
      ).toContain("/agents?section=attention&board=b-1&approval=ap-1"),
    );
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /reject/i })).toBeNull();
  });

  it("marks read on a plain click and leaves the row unread on modifier click", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const reads: string[] = [];
    const row = item({
      id: "blocked",
      type: "agent.blocked",
      title: "Agent blocked",
      data: { cardId: "c-1" },
    });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname.endsWith("/read")) reads.push(url.pathname);
      return notificationsHandler(server, () => page([row]))(input, init);
    };
    const first = renderPage(server, handler);

    await waitForPage();
    const link = await screen.findByTestId("inbox-row-link");
    await userEvent.click(link);
    await waitFor(() =>
      expect(reads).toContain("/api/v1/users/me/notifications/blocked/read"),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/board/b-1?card=c-1",
    );
    first.unmount();

    const second = new FakeServer();
    renderPage(
      second,
      notificationsHandler(second, () => page([row])),
      "/inbox?tab=approvals",
    );
    await waitForPage();
    const secondLink = await screen.findByTestId("inbox-row-link");
    fireEvent.click(secondLink, { ctrlKey: true });
    expect(reads).toHaveLength(1);
  });

  it("scopes mark-all to the current tab", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const bodies: unknown[] = [];
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications/read-all") {
        bodies.push(
          init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        );
        return Response.json({
          updated: 1,
          counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
        });
      }
      return notificationsHandler(server, () =>
        page([
          item({
            id: "m1",
            type: "comment.mention",
            title: "Anna mentioned you",
          }),
        ]),
      )(input, init);
    };
    renderPage(server, handler, "/inbox?tab=mentions");

    await waitForPage();
    await screen.findByText("Anna mentioned you");
    await userEvent.click(screen.getByTestId("inbox-page-mark-all"));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ category: "mentions" });
  });

  it("marks a read row unread and copies its link from the row menu", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const unreadCalls: string[] = [];
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: clipboard,
    });
    const readRow = item({
      id: "read-1",
      type: "comment.mention",
      title: "Read mention",
      readAt: NOW + 1,
      data: { cardId: "c-1", commentId: "cm-1" },
    });
    let markedUnread = false;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname.endsWith("/unread")) {
        unreadCalls.push(url.pathname);
        markedUnread = true;
      }
      return notificationsHandler(server, () =>
        page([
          {
            ...readRow,
            readAt: markedUnread ? null : readRow.readAt,
          },
        ]),
      )(input, init);
    };
    renderPage(server, handler);

    await waitForPage();
    await screen.findByText("Read mention");
    await userEvent.click(screen.getByTestId("inbox-row-actions"));
    await userEvent.click(screen.getByTestId("inbox-row-mark-unread"));
    await waitFor(() =>
      expect(unreadCalls).toContain(
        "/api/v1/users/me/notifications/read-1/unread",
      ),
    );
    expect(screen.getByTestId("inbox-row")).toHaveAttribute(
      "data-unread",
      "true",
    );
    expect(screen.getByTestId("inbox-tab-count-all")).toHaveTextContent("1");

    await userEvent.click(screen.getByTestId("inbox-row-actions"));
    await userEvent.click(screen.getByTestId("inbox-row-copy-link"));
    expect(clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining("/board/b-1?card=c-1&comment=cm-1"),
    );
  });

  it("refetches with unreadOnly when the page toggle is pressed", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const requests: URL[] = [];
    const unreadMention = item({
      id: "m1",
      type: "comment.mention",
      title: "Anna mentioned you",
    });
    renderPage(
      server,
      notificationsHandler(
        server,
        (url) =>
          page(
            url.searchParams.get("unreadOnly") === "true"
              ? [unreadMention]
              : [
                  unreadMention,
                  item({
                    id: "read",
                    type: "card.assigned",
                    title: "Read assignment",
                    readAt: NOW + 1,
                  }),
                ],
          ),
        requests,
      ),
    );

    await waitForPage();
    await screen.findByText("New card assignment");
    const toggle = screen.getByTestId("inbox-page-unread-only");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(
        requests.some(
          (request) => request.searchParams.get("unreadOnly") === "true",
        ),
      ).toBe(true),
    );
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await waitFor(() =>
      expect(screen.queryByText("New card assignment")).not.toBeInTheDocument(),
    );
  });

  it("shows the right rail only on desktop widths", async () => {
    mockMatchMedia(true);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const first = renderPage(
      server,
      notificationsHandler(server, () =>
        page([
          item({
            id: "m1",
            type: "comment.mention",
            title: "Anna mentioned you",
          }),
        ]),
      ),
    );

    await waitForPage();
    expect(await screen.findByTestId("inbox-rail")).toBeVisible();
    expect(screen.getByText("At a glance")).toBeVisible();
    expect(screen.getByText("How this works")).toBeVisible();
    expect(screen.getByTestId("inbox-rail-counts")).toHaveTextContent(
      /Access\s*1/,
    );
    expect(
      screen.getByTestId("inbox-rail-settings").getAttribute("href"),
    ).toContain("account=preferences");
    first.unmount();

    mockMatchMedia(false);
    renderPage(
      server,
      notificationsHandler(server, () => page([])),
    );
    await waitForPage();
    expect(screen.queryByTestId("inbox-rail")).toBeNull();
  });

  it("does not let a stale mutation refetch overwrite the new tab", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const readRow = item({
      id: "read-1",
      type: "comment.mention",
      title: "Read mention",
      readAt: NOW + 1,
    });
    const approval = item({
      id: "a1",
      type: "approval.requested",
      title: "Approval requested",
    });
    const gate = deferred<void>();
    const requests: URL[] = [];
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        requests.push(url);
        return Response.json(
          page(
            url.searchParams.get("category") === "approvals"
              ? [approval]
              : [readRow],
          ),
        );
      }
      if (url.pathname.endsWith("/unread")) {
        await gate.promise;
        return Response.json({ ...readRow, readAt: null });
      }
      return server.handle(input, init);
    };
    renderPage(server, handler);

    await waitForPage();
    await screen.findByText("Read mention");
    await userEvent.click(screen.getByTestId("inbox-row-actions"));
    await userEvent.click(screen.getByTestId("inbox-row-mark-unread"));
    await userEvent.click(screen.getByTestId("inbox-tab-approvals"));
    expect(await screen.findByText("Approval needed")).toBeVisible();

    gate.resolve();
    await waitFor(() =>
      expect(
        requests.filter(
          (request) => request.searchParams.get("category") === "approvals",
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );
    expect(screen.queryByText("Read mention")).not.toBeInTheDocument();
    expect(screen.getByText("Approval needed")).toBeVisible();
  });

  it("does not let a stale mutation refetch repaint a read row after Unread only", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const readRow = item({
      id: "read-1",
      type: "comment.mention",
      title: "Mark me read",
      readAt: NOW + 1,
    });
    const otherRead = item({
      id: "read-2",
      type: "comment.mention",
      title: "Stays read",
      readAt: NOW + 2,
    });
    const gate = deferred<void>();
    const requests: URL[] = [];
    let markedUnread = false;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        requests.push(url);
        const rows = [
          markedUnread ? { ...readRow, readAt: null } : readRow,
          otherRead,
        ].filter(
          (row) =>
            url.searchParams.get("unreadOnly") !== "true" ||
            row.readAt === null,
        );
        return Response.json(page(rows));
      }
      if (url.pathname.endsWith("/unread")) {
        await gate.promise;
        markedUnread = true;
        return Response.json({ ...readRow, readAt: null });
      }
      return server.handle(input, init);
    };
    renderPage(server, handler);

    await waitForPage();
    await screen.findByText("Mark me read");
    const row = screen
      .getByText("Mark me read")
      .closest('[data-testid="inbox-row"]') as HTMLElement;
    await userEvent.click(within(row).getByTestId("inbox-row-actions"));
    await userEvent.click(screen.getByTestId("inbox-row-mark-unread"));
    await userEvent.click(screen.getByTestId("inbox-page-unread-only"));
    await waitFor(() =>
      expect(screen.getByTestId("inbox-page-unread-only")).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    expect(await screen.findByText("You’re all caught up")).toBeVisible();

    gate.resolve();
    expect(await screen.findByText("Mark me read")).toBeVisible();
    expect(screen.queryByText("Stays read")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        requests.filter(
          (request) => request.searchParams.get("unreadOnly") === "true",
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );
  });

  it("keeps notification failures out of the Invitations tab", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json(
          { message: "Notification store unavailable" },
          { status: 500 },
        );
      }
      return server.handle(input, init);
    };
    renderPage(server, handler, "/inbox?tab=invitations");

    await waitForPage();
    expect(
      screen.queryByText("Separate from notifications"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("invitation-row")).toHaveTextContent(
      "Design System",
    );
    expect(screen.queryByText("Could not load the inbox.")).toBeNull();
  });

  it("retries Invitations without reloading notifications", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const base = notificationsHandler(server, () => page([]));
    let invitationCalls = 0;
    let notificationCalls = 0;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        notificationCalls += 1;
      }
      if (url.pathname === "/api/v1/invitations") {
        invitationCalls += 1;
        if (invitationCalls === 1) {
          return Response.json(
            { message: "Invitations unavailable" },
            { status: 500 },
          );
        }
      }
      return base(input, init);
    };
    renderPage(server, handler, "/inbox?tab=invitations");

    await waitForPage();
    expect(
      await screen.findByText("Could not load board invitations."),
    ).toBeVisible();
    const before = notificationCalls;
    await userEvent.click(
      screen.getByRole("button", { name: "Retry loading invitations" }),
    );
    expect(await screen.findByTestId("invitation-row")).toBeVisible();
    expect(invitationCalls).toBe(2);
    expect(notificationCalls).toBe(before);
  });

  it("accepts an invitation from the page, toasts and refreshes boards", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    seedBoard(server);
    server.invitations.push({ ...INVITATION });
    const boardReadsBefore = server.requests.filter(
      (request) =>
        request.method === "GET" && request.path === "/api/v1/boards",
    ).length;
    renderPage(
      server,
      notificationsHandler(server, () => page([])),
      "/inbox?tab=invitations",
    );

    await waitForPage();
    const card = await screen.findByTestId("invitation-row");
    await userEvent.click(within(card).getByTestId("invitation-accept"));
    expect(await screen.findByText("You joined «Design System»")).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByTestId("invitation-row")).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("inbox-tab-count-invitations")).toBeNull();
    expect(screen.queryByTestId("inbox-tab-count-all")).toBeNull();
    await waitFor(() =>
      expect(
        server.requests.filter(
          (request) =>
            request.method === "GET" && request.path === "/api/v1/boards",
        ).length,
      ).toBeGreaterThan(boardReadsBefore),
    );
  });

  it("refreshes the bell badge after a page invitation decision", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    renderPage(
      server,
      notificationsHandler(server, () => page([])),
      "/inbox?tab=invitations",
      true,
    );

    await waitForPage();
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );
    const card = await screen.findByTestId("invitation-row");
    await userEvent.click(within(card).getByTestId("invitation-accept"));

    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );
    expect(screen.queryByTestId("invitation-row")).toBeNull();
  });

  it("keeps the known invitation badge when the open page invitation feed fails", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    let invitationsFail = false;
    const base = notificationsHandler(server, () => page([]));
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (invitationsFail && url.pathname === "/api/v1/invitations") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return base(input, init);
    };
    renderRouteHarness(handler);

    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );
    invitationsFail = true;
    await userEvent.click(
      screen.getByRole("button", { name: "Open inbox route" }),
    );
    await waitForPage();
    expect(
      await screen.findByText("Could not load board invitations."),
    ).toBeVisible();
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1");

    // The same null invitation component arrives on the next focus refresh.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1");
  });

  it("adopts the page invitation count when notification counts fail", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    let notificationsFail = false;
    const base = notificationsHandler(server, () => page([]));
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (
        notificationsFail &&
        url.pathname === "/api/v1/users/me/notifications"
      ) {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return base(input, init);
    };
    renderRouteHarness(handler);

    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );
    server.invitations.push({ ...INVITATION, id: "inv-2" });
    notificationsFail = true;
    await userEvent.click(
      screen.getByRole("button", { name: "Open inbox route" }),
    );
    await waitForPage();

    expect(await screen.findByText("Could not load the inbox.")).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("2"),
    );
  });

  it("does not reuse a stale page count when re-entering by a link", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const row = item({
      id: "m1",
      type: "comment.mention",
      title: "Unread mention",
    });
    let invitationsFail = false;
    const base = notificationsHandler(server, () => page([row]));
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        // The bell's count snapshot differs from the page's row snapshot so
        // the test can prove which summary the badge is using.
        return Response.json(
          url.searchParams.get("limit") === "1"
            ? page([], { all: 5, mentions: 5 })
            : page([row]),
        );
      }
      if (invitationsFail && url.pathname === "/api/v1/invitations") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return base(input, init);
    };
    renderRouteHarness(handler);

    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("5"),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Open inbox route" }),
    );
    await waitForPage();
    // The page's summary (1 unread, 0 invitations) replaced the bell's 5.
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Leave inbox route" }),
    );
    server.invitations.push({ ...INVITATION });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("6"),
    );

    invitationsFail = true;
    await userEvent.click(
      screen.getByRole("button", { name: "Re-enter inbox link" }),
    );
    await waitForPage();
    expect(
      await screen.findByText("Could not load board invitations."),
    ).toBeVisible();
    // The new page session invalidated the old 0; the bell's known invite is
    // used until this page can announce a real invitation snapshot.
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("2"),
    );
  });

  it("updates the bell badge when the page marks a row read", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    let read = false;
    const row = item({
      id: "blocked",
      type: "agent.blocked",
      cardId: "c-1",
      title: "Agent blocked",
      data: { cardId: "c-1" },
    });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json(page([{ ...row, readAt: read ? NOW + 1 : null }]));
      }
      if (url.pathname.endsWith("/blocked/read")) {
        read = true;
        return Response.json({ ...row, readAt: NOW + 1 });
      }
      return server.handle(input, init);
    };
    renderPage(server, handler, "/inbox", true);

    await waitForPage();
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );
    await userEvent.click(await screen.findByTestId("inbox-row-link"));

    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );
  });

  it("sends exactly one decision for a double click on accept", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const accepted = deferred<Response>();
    let acceptCalls = 0;
    const base = notificationsHandler(server, () => page([]));
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname.endsWith("/accept")) {
        acceptCalls += 1;
        return accepted.promise;
      }
      return base(input, init);
    };
    renderPage(server, handler, "/inbox?tab=invitations");

    await waitForPage();
    const button = await screen.findByTestId("invitation-accept");
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await waitFor(() => expect(acceptCalls).toBe(1));

    accepted.resolve(Response.json({}));
    await act(async () => {
      await accepted.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(acceptCalls).toBe(1);
  });

  it("answers a second invitation while the first decision is in flight", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push(
      { ...INVITATION, id: "inv-a", boardTitle: "Alpha board" },
      { ...INVITATION, id: "inv-b", boardTitle: "Beta board" },
    );
    const base = notificationsHandler(server, () => page([]));
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const accepted: string[] = [];
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname.endsWith("/accept")) {
        const id = url.pathname.split("/").at(-2) ?? "";
        accepted.push(id);
        const gate = deferred<void>();
        gates.set(id, gate);
        await gate.promise;
      }
      return base(input, init);
    };
    renderPage(server, handler, "/inbox?tab=invitations");

    await waitForPage();
    const rows = await screen.findAllByTestId("invitation-row");
    const alpha = rows.find((row) => row.textContent?.includes("Alpha board"))!;
    const beta = rows.find((row) => row.textContent?.includes("Beta board"))!;
    await userEvent.click(within(alpha).getByTestId("invitation-accept"));
    await waitFor(() => expect(accepted).toEqual(["inv-a"]));

    expect(within(beta).getByTestId("invitation-accept")).not.toBeDisabled();
    await userEvent.click(within(beta).getByTestId("invitation-accept"));
    await waitFor(() => expect(accepted).toEqual(["inv-a", "inv-b"]));

    gates.get("inv-a")?.resolve();
    gates.get("inv-b")?.resolve();
    await waitFor(() =>
      expect(screen.queryByTestId("invitation-row")).toBeNull(),
    );
  });

  it("drops a row from a board the user can no longer access", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    let accessible = true;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json(
          accessible
            ? page([
                item({
                  id: "lost-board",
                  type: "comment.mention",
                  title: "Mention on a lost board",
                }),
              ])
            : page([]),
        );
      }
      return server.handle(input, init);
    };
    renderPage(server, handler);

    await waitForPage();
    expect(await screen.findByText("Mention on a lost board")).toBeVisible();

    accessible = false;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() =>
      expect(screen.queryByText("Mention on a lost board")).toBeNull(),
    );
    expect(await screen.findByText("You’re all caught up")).toBeVisible();
  });

  it("shows a retryable error when the notification list fails", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    let fail = true;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        if (fail) return Response.json({}, { status: 503 });
        return Response.json(
          page([item({ id: "m1", type: "comment.mention" })]),
        );
      }
      return server.handle(input, init);
    };
    renderPage(server, handler);

    await waitForPage();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load the inbox.",
    );
    fail = false;
    await userEvent.click(
      screen.getByRole("button", { name: "Retry loading the inbox" }),
    );
    expect(await screen.findByTestId("inbox-row")).toBeVisible();
  });

  it("declines an invitation from the page, toasts and removes it", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    renderPage(
      server,
      notificationsHandler(server, () => page([])),
      "/inbox?tab=invitations",
    );

    await waitForPage();
    const card = await screen.findByTestId("invitation-row");
    await userEvent.click(within(card).getByTestId("invitation-decline"));
    expect(
      await screen.findByText("Invitation to «Design System» declined"),
    ).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByTestId("invitation-row")).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("inbox-tab-count-invitations")).toBeNull();
    expect(screen.queryByTestId("inbox-tab-count-all")).toBeNull();
  });

  it.each([
    [409, "Invitation has expired"],
    [404, "This invitation no longer exists"],
  ])(
    "keeps the invitation when accept fails with %i",
    async (status, message) => {
      mockMatchMedia(false);
      const server = new FakeServer();
      server.invitations.push({ ...INVITATION });
      renderPage(
        server,
        notificationsHandler(server, () => page([])),
        "/inbox?tab=invitations",
      );

      await waitForPage();
      const card = await screen.findByTestId("invitation-row");
      server.failNextRequest(status, { message });
      await userEvent.click(within(card).getByTestId("invitation-accept"));
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.getByTestId("invitation-row")).toHaveTextContent(
        "Design System",
      );
      expect(screen.getByTestId("invitation-accept")).not.toBeDisabled();
    },
  );

  it("keeps the invitation when accept fails offline", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname.endsWith("/accept")) {
        throw new TypeError("Failed to fetch");
      }
      return notificationsHandler(server, () => page([]))(input, init);
    };
    renderPage(server, handler, "/inbox?tab=invitations");

    await waitForPage();
    const card = await screen.findByTestId("invitation-row");
    await userEvent.click(within(card).getByTestId("invitation-accept"));
    expect(
      await screen.findByText("No network connection to the server"),
    ).toBeVisible();
    expect(screen.getByTestId("invitation-row")).toHaveTextContent(
      "Design System",
    );
  });

  it("is axe-clean on the populated page", async () => {
    mockMatchMedia(true);
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    renderPage(
      server,
      notificationsHandler(server, () =>
        page([
          item({
            id: "m1",
            type: "comment.mention",
            title: "Anna mentioned you",
          }),
          item({
            id: "a1",
            type: "approval.requested",
            title: "Approval requested",
          }),
        ]),
      ),
    );

    await waitForPage();
    await screen.findByText("Anna mentioned you");
    const results = await axe.run(screen.getByTestId("inbox-page"), {
      rules: {
        // jsdom has no layout or paint engine to resolve contrast.
        "color-contrast": { enabled: false },
      },
    });
    expect(results.violations).toEqual([]);
  });

  it("applies personal created/read/read-all frames to the page and its counts", async () => {
    mockMatchMedia(false);
    const server = new FakeServer();
    const requests: URL[] = [];
    renderPage(
      server,
      notificationsHandler(server, () => page([]), requests),
    );
    await waitForPage();
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const created = item({
      id: "live-1",
      type: "comment.mention",
      title: "Live mention",
    });
    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: created,
      }),
    );
    expect(await screen.findByText("Live mention")).toBeVisible();
    expect(screen.getByTestId("inbox-tab-count-mentions")).toHaveTextContent(
      "1",
    );

    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: created,
      }),
    );
    expect(screen.getAllByTestId("inbox-row")).toHaveLength(1);

    act(() =>
      server.publishPersonalEvent({
        type: "notification.read",
        id: created.id,
        unreadCount: 0,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("inbox-tab-count-mentions")).toBeNull(),
    );
    // The page keeps read history: the row stays, its unread dot goes away.
    expect(screen.getByText("Live mention")).toBeVisible();
    expect(screen.queryByTestId("inbox-unread-dot")).toBeNull();

    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: item({ id: "live-2", type: "approval.requested" }),
      }),
    );
    expect(
      await screen.findByTestId("inbox-tab-count-approvals"),
    ).toHaveTextContent("1");
    act(() =>
      server.publishPersonalEvent({
        type: "notification.read_all",
        category: "all",
        updated: 1,
        counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("inbox-tab-count-approvals")).toBeNull(),
    );
  });

  it("keeps the 30 s polling fallback when the personal stream is unavailable", async () => {
    mockMatchMedia(false);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    expect(document.visibilityState).toBe("visible");
    const server = new FakeServer();
    let listCalls = 0;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/events") {
        return new Response(null, { status: 503 });
      }
      if (url.pathname === "/api/v1/users/me/notifications") {
        listCalls += 1;
      }
      return server.handle(input, init);
    };
    const intervals: Array<{ task: () => void; ms: number }> = [];
    vi.spyOn(window, "setInterval").mockImplementation(((
      task: () => void,
      ms?: number,
    ) => {
      intervals.push({ task, ms: ms ?? 0 });
      return 1 as unknown as ReturnType<typeof window.setInterval>;
    }) as typeof window.setInterval);

    renderPage(server, handler);
    await waitForPage();
    await waitFor(() => expect(listCalls).toBeGreaterThan(0));
    const initial = listCalls;

    const polls = intervals.filter((entry) => entry.ms === 30_000);
    expect(polls.length).toBeGreaterThan(0);
    await act(async () => {
      for (const poll of polls) poll.task();
      await Promise.resolve();
    });
    await waitFor(() => expect(listCalls).toBeGreaterThan(initial));
  });
});

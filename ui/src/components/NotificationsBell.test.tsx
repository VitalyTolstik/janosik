import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { notificationCategory } from "@janosik/shared";
import type {
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationPage,
} from "@janosik/shared";

import { api } from "@/api/client";
import { AuthProvider } from "@/auth/AuthContext";
import { NotificationsBell } from "@/components/NotificationsBell";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { BoardProvider } from "@/store/BoardContext";
import { FakeServer } from "@/test/fake-server";

const INVITATION = {
  id: "inv-1",
  boardId: "b-1",
  boardTitle: "Invited board",
  role: "MEMBER" as const,
  expiresAt: null,
  createdAt: 1_700_000_000_000,
  invitedByName: "Owner",
  invitedByEmail: "owner@example.com",
};

type FetchHandler = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location">{`${location.pathname}${location.search}`}</span>
  );
}

function renderBell(server: FakeServer, handler: FetchHandler = server.handle) {
  vi.stubGlobal("fetch", handler);
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/"]}>
                <ToastProvider>
                  <AuthProvider>
                    <BoardProvider>
                      <LocationProbe />
                      <NotificationsBell />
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
    createdAt: 1_700_000_000_000,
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

function notificationsHandler(
  server: FakeServer,
  read: () => AttentionNotificationPage,
): FetchHandler {
  return async (input, init) => {
    const url = new URL(String(input), "http://api.test");
    if (url.pathname === "/api/v1/users/me/notifications") {
      return Response.json(read());
    }
    if (url.pathname === "/api/v1/users/me/notifications/read-all") {
      return Response.json({
        updated: 1,
        counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
      });
    }
    if (url.pathname.endsWith("/read")) {
      return Response.json({ ...item({ id: "row", type: "comment.mention" }) });
    }
    return server.handle(input, init);
  };
}

function mockMobile() {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === "(max-width: 1023px)",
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

describe("NotificationsBell (INBOX-03)", () => {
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

  it("opens the preview with honest tabs, grouped All and badge aria", async () => {
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const unreadMention = item({
      id: "m1",
      type: "comment.mention",
      title: "Anna mentioned you",
    });
    const unreadApproval = item({
      id: "a1",
      type: "approval.requested",
      title: "Approval requested",
    });
    const handler = notificationsHandler(server, () =>
      page([unreadMention, unreadApproval]),
    );
    renderBell(server, handler);

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(bell).toHaveAccessibleName(
        "Inbox, 3 new: 2 unread updates · 1 invitation",
      ),
    );
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("3");

    await userEvent.click(bell);

    expect(await screen.findByTestId("inbox-panel")).toBeVisible();
    expect(screen.getByText("2 unread updates · 1 invitation")).toBeVisible();
    expect(screen.getByTestId("inbox-tab-count-all")).toHaveTextContent("3");
    expect(screen.getByTestId("inbox-tab-count-mentions")).toHaveTextContent(
      "1",
    );
    expect(screen.getByTestId("inbox-tab-count-invitations")).toHaveTextContent(
      "1",
    );
    expect(screen.getByTestId("inbox-tab-count-approvals")).toHaveTextContent(
      "1",
    );
    expect(screen.getByText("Waiting for you")).toBeVisible();
    expect(screen.getByTestId("invitation-row")).toHaveTextContent(
      "Invited board",
    );
    expect(screen.getByText("Anna mentioned you")).toBeVisible();
    expect(screen.getByText("Approval requested")).toBeVisible();
    expect(screen.getByTestId("inbox-mark-all")).toBeVisible();
  });

  it("navigates to the real /inbox page from the footer", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await userEvent.click(bell);
    await userEvent.click(
      await screen.findByRole("button", { name: "Open inbox" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/inbox"),
    );
  });

  it("shows a three-digit badge on the app type scale without clipping", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () =>
        page(
          [item({ id: "m1", type: "comment.mention", title: "One mention" })],
          { all: 120, mentions: 120 },
        ),
      ),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent(
        "120",
      ),
    );
    expect(screen.getByTestId("notifications-badge")).toHaveClass(
      "text-ui-meta",
    );
    expect(bell).toHaveAccessibleName(
      "Inbox, 120 new: 120 unread updates · 0 invitations",
    );
  });

  it("marks a row read on plain click and stays unread on modifier click", async () => {
    const operations: Array<{ path: string; body: unknown }> = [];
    let read = false;
    const row = item({
      id: "blocked",
      type: "agent.blocked",
      title: "Agent blocked",
      data: { cardId: "c-1" },
    });
    const second = item({
      id: "handoff",
      type: "agent.needs_human",
      title: "Agent handoff",
      data: { cardId: "c-2" },
    });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json(
          page([{ ...row, readAt: read ? 1_700_000_000_001 : null }, second]),
        );
      }
      if (url.pathname.endsWith("/blocked/read")) {
        operations.push({
          path: url.pathname,
          body:
            init?.body === undefined
              ? undefined
              : JSON.parse(String(init.body)),
        });
        read = true;
        return Response.json({ ...row, readAt: 1_700_000_000_001 });
      }
      if (url.pathname.endsWith("/notifications/read-all")) {
        operations.push({
          path: url.pathname,
          body:
            init?.body === undefined
              ? undefined
              : JSON.parse(String(init.body)),
        });
        return Response.json({
          updated: 1,
          counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
        });
      }
      return new FakeServer().handle(input, init);
    };
    renderBell(new FakeServer(), handler);

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(bell).toHaveAccessibleName(
        "Inbox, 2 new: 2 unread updates · 0 invitations",
      ),
    );
    await userEvent.click(bell);
    const links = await screen.findAllByTestId("inbox-row-link");
    await userEvent.click(links[0]!);

    await waitFor(() =>
      expect(operations.map((op) => op.path)).toContain(
        "/api/v1/users/me/notifications/blocked/read",
      ),
    );
    expect(screen.queryByTestId("invitations-panel")).not.toBeInTheDocument();

    // Reopen and ctrl-click the remaining unread row: the browser owns the
    // new tab, no read request.
    await userEvent.click(bell);
    expect(await screen.findByText("Agent handoff")).toBeVisible();
    fireEvent.click(screen.getByTestId("inbox-row-link"), {
      ctrlKey: true,
    });
    expect(
      operations.filter((op) => op.path.endsWith("/blocked/read")),
    ).toHaveLength(1);
  });

  it("keeps the badged unread row when mark-read fails, then reconciles", async () => {
    const server = new FakeServer();
    let readCalls = 0;
    const row = item({
      id: "blocked",
      type: "agent.blocked",
      title: "Agent blocked",
      data: { cardId: "c-1" },
    });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json(page([row]));
      }
      if (url.pathname.endsWith("/blocked/read")) {
        readCalls += 1;
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return server.handle(input, init);
    };
    renderBell(server, handler);

    const bell = await screen.findByTestId("notifications-bell");
    await userEvent.click(bell);
    await userEvent.click(await screen.findByTestId("inbox-row-link"));

    await waitFor(() => expect(readCalls).toBe(1));
    await waitFor(() =>
      expect(screen.queryByTestId("invitations-panel")).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByText("Could not mark the notification read."),
    ).toBeVisible();
    await waitFor(() =>
      expect(bell).toHaveAccessibleName(
        "Inbox, 1 new: 1 unread update · 0 invitations",
      ),
    );
  });

  it("ignores a stale category response after switching back to All", async () => {
    const server = new FakeServer();
    let releaseMentions!: () => void;
    const mentionsGate = new Promise<void>((resolve) => {
      releaseMentions = resolve;
    });
    let mentionsStarted!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      mentionsStarted = resolve;
    });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname !== "/api/v1/users/me/notifications") {
        return server.handle(input, init);
      }
      if (url.searchParams.get("category") === "mentions") {
        mentionsStarted();
        await mentionsGate;
        return Response.json(
          page([
            item({
              id: "stale",
              type: "comment.mention",
              title: "Stale mention",
            }),
          ]),
        );
      }
      return Response.json(
        page([
          item({
            id: "fresh",
            type: "approval.requested",
            title: "Fresh approval",
          }),
        ]),
      );
    };
    renderBell(server, handler);

    await userEvent.click(await screen.findByTestId("notifications-bell"));
    expect(await screen.findByText("Fresh approval")).toBeVisible();
    await userEvent.click(screen.getByTestId("inbox-tab-mentions"));
    await startedGate;
    await userEvent.click(screen.getByTestId("inbox-tab-all"));
    expect(await screen.findByText("Fresh approval")).toBeVisible();

    releaseMentions();
    await act(async () => {
      await mentionsGate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.queryByText("Stale mention")).not.toBeInTheDocument();
    expect(screen.getByText("Fresh approval")).toBeVisible();
  });

  it("fetches a coherent unread preview when the newest 20 rows are read", async () => {
    const server = new FakeServer();
    const readRows = Array.from({ length: 20 }, (_, index) =>
      item({
        id: `read-${index}`,
        type: "comment.mention",
        title: `Read row ${index}`,
        readAt: 1_700_000_000_001,
      }),
    );
    const unread = item({
      id: "older-unread",
      type: "comment.mention",
      title: "Older unread mention",
    });
    const requests: URLSearchParams[] = [];
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname !== "/api/v1/users/me/notifications") {
        return server.handle(input, init);
      }
      requests.push(url.searchParams);
      if (url.searchParams.get("unreadOnly") === "true") {
        return Response.json(page([unread]));
      }
      // Simulates the newest page being read-only; a mixed All preview would
      // render blank even though counts.all is 1.
      return Response.json(page(readRows, { all: 1, mentions: 1 }));
    };
    renderBell(server, handler);

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );
    expect(requests.some((params) => params.get("unreadOnly") === "true")).toBe(
      true,
    );

    await userEvent.click(bell);
    expect(await screen.findByText("Older unread mention")).toBeVisible();
    expect(screen.queryByText("You’re all caught up")).not.toBeInTheDocument();
  });

  it("scopes mark-all to the active tab", async () => {
    const server = new FakeServer();
    const bodies: unknown[] = [];
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        const tab = url.searchParams.get("category");
        const row = item({
          id: "m1",
          type: "comment.mention",
          title: tab === "mentions" ? "Mention only" : "Mention row",
        });
        return Response.json(page([row]));
      }
      if (url.pathname.endsWith("/notifications/read-all")) {
        bodies.push(
          init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        );
        return Response.json({
          updated: 1,
          counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
        });
      }
      return server.handle(input, init);
    };
    renderBell(server, handler);

    await userEvent.click(await screen.findByTestId("notifications-bell"));
    await userEvent.click(screen.getByTestId("inbox-tab-mentions"));
    await userEvent.click(await screen.findByTestId("inbox-mark-all"));

    await waitFor(() =>
      expect(bodies).toContainEqual({ category: "mentions" }),
    );
  });

  it("shows an error with retry and recovers", async () => {
    const server = new FakeServer();
    let fail = true;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        if (fail) return Response.json({}, { status: 503 });
        return Response.json(page([]));
      }
      return server.handle(input, init);
    };
    renderBell(server, handler);

    await userEvent.click(await screen.findByTestId("notifications-bell"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load the inbox.",
    );
    fail = false;
    await userEvent.click(
      screen.getByRole("button", { name: "Retry loading the inbox" }),
    );
    expect(await screen.findByText("You’re all caught up")).toBeVisible();
  });

  it("opens as a bottom sheet on mobile and returns focus on Escape", async () => {
    mockMobile();
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await userEvent.click(bell);
    const sheet = await screen.findByTestId("invitations-panel");
    expect(sheet).toHaveAttribute("role", "dialog");
    expect(sheet).toHaveAttribute("aria-modal", "true");
    expect(screen.getByTestId("inbox-sheet-handle")).toBeVisible();
    expect(sheet).toHaveClass("max-h-[92dvh]");
    for (let index = 0; index < 5; index += 1) {
      await userEvent.tab();
      expect(sheet.contains(document.activeElement)).toBe(true);
    }

    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByTestId("invitations-panel")).not.toBeInTheDocument(),
    );
    expect(bell).toHaveFocus();
  });

  it("accepts and declines invitations from the preview", async () => {
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );
    expect(bell).toHaveAccessibleName(
      "Inbox, 1 new: 0 unread updates · 1 invitation",
    );
    await userEvent.click(bell);
    const row = await screen.findByTestId("invitation-row");
    await userEvent.click(within(row).getByTestId("invitation-accept"));
    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/invitations/inv-1/accept",
        body: undefined,
      }),
    );
    expect(
      await screen.findByText("You joined «Invited board»"),
    ).toBeInTheDocument();
    // The answered invitation stops counting before the refetch finishes.
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );
    expect(bell).toHaveAccessibleName("Inbox");

    server.invitations.push({ ...INVITATION, id: "inv-2" });
    await userEvent.click(await screen.findByTestId("notifications-bell"));
    const second = await screen.findByTestId("invitation-row");
    await userEvent.click(within(second).getByTestId("invitation-decline"));
    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/invitations/inv-2/decline",
        body: undefined,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );
  });

  it("keeps notification failures out of the Invitations tab", async () => {
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json({}, { status: 503 });
      }
      return server.handle(input, init);
    };
    renderBell(server, handler);

    await userEvent.click(await screen.findByTestId("notifications-bell"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load the inbox.",
    );
    await userEvent.click(screen.getByTestId("inbox-tab-invitations"));

    expect(await screen.findByTestId("invitation-row")).toHaveTextContent(
      "Invited board",
    );
    expect(screen.queryByText("Could not load the inbox.")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Retry loading the inbox" }),
    ).toBeNull();
    expect(screen.queryByTestId("inbox-mark-all")).toBeNull();
  });

  it("keeps a long invitation board title readable", async () => {
    const server = new FakeServer();
    const title =
      "A very long board title that should wrap instead of clipping";
    server.invitations.push({ ...INVITATION, boardTitle: title });
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    await userEvent.click(await screen.findByTestId("notifications-bell"));
    const heading = await screen.findByText(title);
    expect(heading).toHaveAttribute("title", title);
    expect(heading).toHaveClass("line-clamp-2");
  });

  it("closes on Escape and returns focus to the bell", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await userEvent.click(bell);
    expect(await screen.findByTestId("invitations-panel")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByTestId("invitations-panel")).not.toBeInTheDocument(),
    );
    expect(bell).toHaveFocus();
  });

  it("ignores an older list response that resolves after a row was read", async () => {
    const server = new FakeServer();
    let unread = true;
    let holdNext = false;
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let staleStarted!: () => void;
    const staleStartedGate = new Promise<void>((resolve) => {
      staleStarted = resolve;
    });
    const row = item({
      id: "blocked",
      type: "agent.blocked",
      data: { cardId: "c-1" },
    });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        if (holdNext) {
          holdNext = false;
          staleStarted();
          await staleGate;
          return Response.json(page([{ ...row, readAt: null }]));
        }
        return Response.json(page([{ ...row, readAt: unread ? null : 1 }]));
      }
      if (url.pathname.endsWith("/blocked/read")) {
        unread = false;
        return Response.json({ ...row, readAt: 1 });
      }
      return server.handle(input, init);
    };
    renderBell(server, handler);

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(bell).toHaveAccessibleName(
        "Inbox, 1 new: 1 unread update · 0 invitations",
      ),
    );
    await userEvent.click(bell);
    expect(await screen.findByTestId("inbox-row-link")).toBeVisible();

    holdNext = true;
    fireEvent.focus(window);
    await staleStartedGate;
    await userEvent.click(screen.getByTestId("inbox-row-link"));
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );

    releaseStale();
    await act(async () => {
      await staleGate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.queryByTestId("notifications-badge")).toBeNull();
  });

  it("applies personal notification frames once, then removes them on read", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    await userEvent.click(bell);
    await screen.findByTestId("inbox-empty");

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
    expect(await screen.findByTestId("notifications-badge")).toHaveTextContent(
      "1",
    );

    // A duplicate frame is the same row, not a second unread count.
    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: created,
      }),
    );
    expect(await screen.findAllByTestId("inbox-row")).toHaveLength(1);

    act(() =>
      server.publishPersonalEvent({
        type: "notification.read",
        id: created.id,
        unreadCount: 0,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );
    expect(screen.queryByTestId("inbox-row")).toBeNull();

    // A delayed duplicate of the created frame must not resurrect a read row
    // or its badge.
    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: created,
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(screen.queryByTestId("notifications-badge")).toBeNull();
    expect(screen.queryByTestId("inbox-row")).toBeNull();
  });

  it("applies read-all counts and invitation frames without a reload", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );
    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    await userEvent.click(bell);
    await screen.findByTestId("inbox-empty");

    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: item({ id: "live-a", type: "comment.mention" }),
      }),
    );
    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: item({ id: "live-b", type: "approval.requested" }),
      }),
    );
    expect(await screen.findByTestId("notifications-badge")).toHaveTextContent(
      "2",
    );

    act(() =>
      server.publishPersonalEvent({
        type: "notification.read_all",
        category: "all",
        updated: 2,
        counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );

    act(() =>
      server.publishPersonalEvent({
        type: "invitation.created",
        invitation: { ...INVITATION },
      }),
    );
    expect(await screen.findByTestId("notifications-badge")).toHaveTextContent(
      "1",
    );
    expect(await screen.findByTestId("invitation-row")).toHaveTextContent(
      "Invited board",
    );

    act(() =>
      server.publishPersonalEvent({
        type: "invitation.resolved",
        id: INVITATION.id,
        resolution: "declined",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("invitation-row")).toBeNull(),
    );
    expect(screen.queryByTestId("notifications-badge")).toBeNull();

    // A delayed duplicate of the created frame must not revive an answered
    // invitation or its badge.
    act(() =>
      server.publishPersonalEvent({
        type: "invitation.created",
        invitation: { ...INVITATION },
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(screen.queryByTestId("invitation-row")).toBeNull();
    expect(screen.queryByTestId("notifications-badge")).toBeNull();
  });

  it("refetches the full snapshot after the personal stream reconnects", async () => {
    const server = new FakeServer();
    let listCalls = 0;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        listCalls += 1;
      }
      return server.handle(input, init);
    };
    renderBell(server, handler);
    await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    const initialCalls = listCalls;

    act(() => server.closePersonalEvents());
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true), {
      timeout: 4_000,
    });
    await waitFor(() => expect(listCalls).toBeGreaterThan(initialCalls), {
      timeout: 4_000,
    });
  });
});

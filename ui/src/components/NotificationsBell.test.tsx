import { act, render, screen, waitFor, within } from "@testing-library/react";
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
import { AuthProvider, useAuth } from "@/auth/AuthContext";
import { NotificationsBell } from "@/components/NotificationsBell";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { BoardProvider } from "@/store/BoardContext";
import { FakeServer } from "@/test/fake-server";
import {
  announceInboxSummary,
  resetInboxSummary,
} from "@/utils/inbox-summary-events";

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

function SignOutProbe() {
  const { logout } = useAuth();
  return (
    <button type="button" onClick={() => void logout()}>
      Sign out
    </button>
  );
}

function renderBell(
  server: FakeServer,
  handler: FetchHandler = server.handle,
  entry = "/",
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
                      <LocationProbe />
                      <SignOutProbe />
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
  requests: URL[] = [],
): FetchHandler {
  return async (input, init) => {
    const url = new URL(String(input), "http://api.test");
    if (url.pathname === "/api/v1/users/me/notifications") {
      requests.push(url);
      return Response.json(read());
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

describe("NotificationsBell (INBOX-12)", () => {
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

  it("shows the server count and opens the full inbox route in one click", async () => {
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const requests: URL[] = [];
    const handler = notificationsHandler(
      server,
      () =>
        page([
          item({ id: "m1", type: "comment.mention", title: "A mention" }),
          item({ id: "a1", type: "approval.requested", title: "An approval" }),
        ]),
      requests,
    );
    renderBell(server, handler);

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(bell).toHaveAccessibleName(
        "Inbox, 3 new: 2 unread updates · 1 invitation",
      ),
    );
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("3");
    // The bell reads the shared count endpoint, never a compact list.
    expect(requests[0]?.searchParams.get("limit")).toBe("1");
    expect(requests[0]?.searchParams.get("category")).toBeNull();
    expect(requests[0]?.searchParams.get("unreadOnly")).toBeNull();

    await userEvent.click(bell);

    expect(screen.getByTestId("location").textContent).toBe("/inbox");
    // The removed preview surfaces never mount from the bell.
    expect(screen.queryByTestId("invitations-panel")).toBeNull();
    expect(screen.queryByTestId("inbox-panel")).toBeNull();
    expect(screen.queryByTestId("inbox-sheet-handle")).toBeNull();
  });

  it("opens the same full inbox route on a phone", async () => {
    mockMobile();
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(bell).toHaveAccessibleName("Inbox"));
    await userEvent.click(bell);

    expect(screen.getByTestId("location").textContent).toBe("/inbox");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("inbox-sheet-handle")).toBeNull();
  });

  it("opens the inbox on the first click when workspace search suspended it", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
      "/inbox?search=1",
    );
    await userEvent.click(await screen.findByTestId("notifications-bell"));
    expect(screen.getByTestId("location").textContent).toBe("/inbox");
  });

  it("focuses an already open inbox panel instead of pushing a duplicate route", async () => {
    const server = new FakeServer();
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/inbox"]}>
          <AuthProvider>
            <BoardProvider>
              <LocationProbe />
              <div data-testid="inbox-workspace-panel">
                <h2 tabIndex={-1}>Inbox</h2>
              </div>
              <NotificationsBell />
            </BoardProvider>
          </AuthProvider>
        </MemoryRouter>
      </I18nProvider>,
    );

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(bell).toHaveAttribute("aria-current", "page"));
    expect(bell).toHaveClass("bg-primary/10");
    await userEvent.click(bell);

    expect(screen.getByTestId("location").textContent).toBe("/inbox");
    expect(screen.getByRole("heading", { name: "Inbox" })).toHaveFocus();
  });

  it("moves focus to the panel heading after resetting a tab to All", async () => {
    const server = new FakeServer();
    vi.stubGlobal("fetch", server.handle);
    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/inbox?tab=mentions"]}>
          <AuthProvider>
            <BoardProvider>
              <LocationProbe />
              <div data-testid="inbox-workspace-panel">
                <h2 tabIndex={-1}>Inbox</h2>
              </div>
              <NotificationsBell />
            </BoardProvider>
          </AuthProvider>
        </MemoryRouter>
      </I18nProvider>,
    );

    const bell = await screen.findByTestId("notifications-bell");
    await userEvent.click(bell);

    expect(screen.getByTestId("location").textContent).toBe("/inbox");
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Inbox" })).toHaveFocus(),
    );
  });

  it("keeps a three-digit badge on the app type scale", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([], { all: 120, mentions: 120 })),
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

  it("applies personal created/read/read-all frames once", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );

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

    // A duplicate frame is the same unread row, not a second count.
    act(() =>
      server.publishPersonalEvent({
        type: "notification.created",
        item: created,
      }),
    );
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1");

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

    // A delayed duplicate created frame must not resurrect the count.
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

    act(() =>
      server.publishPersonalEvent({
        type: "notification.read_all",
        category: "all",
        updated: 0,
        counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
      }),
    );
    expect(screen.queryByTestId("notifications-badge")).toBeNull();
    expect(bell).toHaveAccessibleName("Inbox");
  });

  it("tracks invitation frames without reviving an answered invitation", async () => {
    const server = new FakeServer();
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));

    act(() =>
      server.publishPersonalEvent({
        type: "invitation.created",
        invitation: { ...INVITATION },
      }),
    );
    expect(await screen.findByTestId("notifications-badge")).toHaveTextContent(
      "1",
    );

    act(() =>
      server.publishPersonalEvent({
        type: "invitation.created",
        invitation: { ...INVITATION },
      }),
    );
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1");

    act(() =>
      server.publishPersonalEvent({
        type: "invitation.resolved",
        id: INVITATION.id,
        resolution: "declined",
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
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(screen.queryByTestId("notifications-badge")).toBeNull();
  });

  it("takes the open page's authoritative counts without refetching", async () => {
    const server = new FakeServer();
    const requests: URL[] = [];
    renderBell(
      server,
      notificationsHandler(server, () => page([]), requests),
      "/inbox",
    );
    await screen.findByTestId("notifications-bell");
    // The open page is the only polling surface; the bell waits for its
    // summary instead of issuing a second snapshot request.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(requests).toHaveLength(0);

    act(() =>
      announceInboxSummary(
        {},
        { all: 2, mentions: 1, approvals: 1, system: 0 },
        1,
      ),
    );
    expect(await screen.findByTestId("notifications-badge")).toHaveTextContent(
      "3",
    );
    expect(screen.getByTestId("notifications-bell")).toHaveAccessibleName(
      "Inbox, 3 new: 2 unread updates · 1 invitation",
    );
    expect(requests).toHaveLength(0);

    act(() =>
      announceInboxSummary(
        {},
        { all: 0, mentions: 0, approvals: 0, system: 0 },
        0,
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );
  });

  it("keeps the known invitation count while the inbox summary is pending", async () => {
    const server = new FakeServer();
    server.invitations.push({ ...INVITATION });
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return server.handle(input, init);
    };
    renderBell(server, handler);

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );

    await userEvent.click(bell);
    expect(screen.getByTestId("location").textContent).toBe("/inbox");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    // No InboxPage summary has arrived yet: keep the bell's last known
    // invitation snapshot instead of dropping to pageInvitationCount=0.
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1");
    expect(bell).toHaveAccessibleName(
      "Inbox, 1 new: 0 unread updates · 1 invitation",
    );

    const summarySource = {};
    act(() =>
      announceInboxSummary(
        summarySource,
        { all: 0, mentions: 0, approvals: 0, system: 0 },
        2,
      ),
    );
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("2");

    // A later null invitation snapshot means that feed is unavailable; keep
    // the last known count instead of replacing it with zero.
    act(() => announceInboxSummary(summarySource, null, null));
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("2");
  });

  it("adopts a summary announced before the bell subscribes", async () => {
    const server = new FakeServer();
    act(() =>
      announceInboxSummary(
        {},
        { all: 2, mentions: 1, approvals: 1, system: 0 },
        1,
      ),
    );
    renderBell(server, server.handle, "/inbox");

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("3"),
    );
    expect(bell).toHaveAccessibleName(
      "Inbox, 3 new: 2 unread updates · 1 invitation",
    );
  });

  it("does not replay a previous user's summary after logout", async () => {
    const serverA = new FakeServer();
    const first = renderBell(serverA, serverA.handle, "/inbox");
    await screen.findByTestId("notifications-bell");
    act(() =>
      announceInboxSummary(
        {},
        { all: 2, mentions: 1, approvals: 1, system: 0 },
        1,
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("3"),
    );

    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-bell")).toBeNull(),
    );
    first.unmount();

    const serverB = new FakeServer();
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return serverB.handle(input, init);
    };
    renderBell(serverB, handler);
    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(bell).toHaveAccessibleName("Inbox"));
    expect(screen.queryByTestId("notifications-badge")).toBeNull();
  });

  it("does not replay a previous user's summary after auth loss", async () => {
    const serverA = new FakeServer();
    const first = renderBell(serverA, serverA.handle, "/inbox");
    await screen.findByTestId("notifications-bell");
    act(() =>
      announceInboxSummary(
        {},
        { all: 2, mentions: 1, approvals: 1, system: 0 },
        1,
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("3"),
    );

    act(() => api.onAuthLost?.());
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-bell")).toBeNull(),
    );
    first.unmount();

    const serverB = new FakeServer();
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return serverB.handle(input, init);
    };
    renderBell(serverB, handler);
    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(bell).toHaveAccessibleName("Inbox"));
    expect(screen.queryByTestId("notifications-badge")).toBeNull();
  });

  it("keeps the last badge while the count endpoint is unavailable", async () => {
    const server = new FakeServer();
    let fail = false;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications" && fail) {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      return notificationsHandler(server, () =>
        page([item({ id: "m1", type: "comment.mention" })]),
      )(input, init);
    };
    renderBell(server, handler);

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );

    fail = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1");
    expect(bell).toHaveAccessibleName(
      "Inbox, 1 new: 1 unread update · 0 invitations",
    );
  });

  it("refetches the count snapshot after the personal stream reconnects", async () => {
    const server = new FakeServer();
    const requests: URL[] = [];
    renderBell(
      server,
      notificationsHandler(server, () => page([]), requests),
    );
    await screen.findByTestId("notifications-bell");
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true));
    const initialCalls = requests.length;

    act(() => server.closePersonalEvents());
    await waitFor(() => expect(server.hasPersonalStream()).toBe(true), {
      timeout: 4_000,
    });
    await waitFor(() => expect(requests.length).toBeGreaterThan(initialCalls), {
      timeout: 4_000,
    });
  });

  it("ignores a stale count response that resolves after a read", async () => {
    const server = new FakeServer();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      started = resolve;
    });
    let hold = false;
    const handler: FetchHandler = async (input, init) => {
      const url = new URL(String(input), "http://api.test");
      if (url.pathname === "/api/v1/users/me/notifications") {
        if (hold) {
          hold = false;
          started();
          await gate;
          return Response.json(page([], { all: 1, mentions: 1 }));
        }
        return Response.json(
          page([item({ id: "m1", type: "comment.mention" })]),
        );
      }
      return server.handle(input, init);
    };
    renderBell(server, handler);

    await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );

    hold = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await startedGate;
    act(() =>
      announceInboxSummary(
        {},
        { all: 0, mentions: 0, approvals: 0, system: 0 },
        0,
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-badge")).toBeNull(),
    );

    release();
    await act(async () => {
      await gate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByTestId("notifications-badge")).toBeNull();
  });

  it("keeps the long invitation board title in the server count only", async () => {
    const server = new FakeServer();
    server.invitations.push({
      ...INVITATION,
      boardTitle:
        "A very long board title that should never be clipped in the bell",
    });
    renderBell(
      server,
      notificationsHandler(server, () => page([])),
    );

    const bell = await screen.findByTestId("notifications-bell");
    await waitFor(() =>
      expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
    );
    expect(within(bell).getByTestId("notifications-badge")).toBeVisible();
  });
});

import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { notificationCategory } from "@janosik/shared";
import type {
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationPage,
  AuthUserDto,
  BoardInvitationDto,
  BoardRole,
} from "@janosik/shared";

import { AuthContext, type AuthValue } from "@/auth/AuthContext";
import {
  InboxPanel,
  type InboxPanelProps,
} from "@/components/notifications/InboxPanel";
import { I18nProvider } from "@/i18n";
import { defaultI18n, ensureLocale } from "@/i18n/i18n";
import type { InboxTab } from "@/utils/inbox-tab";

const NOW = 1_700_000_000_000;

const VIEWER: AuthUserDto = {
  id: "u-viewer",
  email: "mira@example.com",
  displayName: "Mira",
  avatarColor: null,
  avatarPath: null,
  createdAt: NOW,
};

function authValue(viewer: AuthUserDto | null): AuthValue {
  return {
    status: "authenticated",
    user: viewer,
    bootError: null,
    login: async () => {},
    register: async () => {},
    updateUser: () => {},
    logout: async () => {},
    registerBeforeLogout: () => () => {},
    impersonating: false,
    exitImpersonation: () => {},
  };
}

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

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location">{`${location.pathname}${location.search}`}</span>
  );
}

function renderPanel(
  overrides: Partial<InboxPanelProps> = {},
  entry = "/board/b-1",
  viewer: AuthUserDto | null = null,
) {
  const onMarkRead = vi.fn();
  const onNavigate = vi.fn();
  const onTabChange = vi.fn();
  const onRetry = vi.fn();
  const onAccept = vi.fn();
  const onDecline = vi.fn();
  const onRetryInvitations = vi.fn();
  const roleOf = vi.fn<(boardId: string) => BoardRole | undefined>(
    () => "ADMIN",
  );
  const props: InboxPanelProps = {
    activeTab: "all",
    onTabChange,
    page: page([]),
    counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
    loading: false,
    unavailable: false,
    onRetry,
    onMarkRead,
    onNavigate,
    roleOf,
    invitations: [],
    invitationActions: {
      busyId: null,
      unavailable: false,
      onAccept,
      onDecline,
      onRetry: onRetryInvitations,
    },
    ...overrides,
  };
  const result = render(
    <I18nProvider>
      <AuthContext.Provider value={authValue(viewer)}>
        <MemoryRouter initialEntries={[entry]}>
          <LocationProbe />
          <InboxPanel {...props} />
        </MemoryRouter>
      </AuthContext.Provider>
    </I18nProvider>,
  );
  return {
    ...result,
    props,
    onMarkRead,
    onNavigate,
    onTabChange,
    onRetry,
    onAccept,
    onDecline,
    onRetryInvitations,
  };
}

function tab(id: InboxTab) {
  return screen.getByTestId(`inbox-tab-${id}`);
}

describe("InboxPanel (INBOX-03)", () => {
  beforeEach(async () => {
    await ensureLocale("en");
    await defaultI18n.changeLanguage("en");
  });

  afterEach(async () => {
    await defaultI18n.changeLanguage("en");
    vi.restoreAllMocks();
  });

  it("renders five tabs with honest notification + invitation counts", () => {
    renderPanel({
      page: page([
        item({ id: "m1", type: "comment.mention" }),
        item({ id: "a1", type: "approval.requested" }),
        item({ id: "s1", type: "card.assigned", readAt: NOW + 1 }),
      ]),
      counts: { all: 2, mentions: 1, approvals: 1, system: 0 },
      invitations: [INVITATION],
    });

    expect(tab("all")).toHaveTextContent("3");
    expect(tab("mentions")).toHaveTextContent("1");
    expect(tab("invitations")).toHaveTextContent("1");
    expect(tab("approvals")).toHaveTextContent("1");
    expect(screen.queryByTestId("inbox-tab-count-system")).toBeNull();
    expect(
      screen.getByRole("tablist", { name: "Inbox filters" }),
    ).toBeVisible();
  });

  it("groups All in the documented order with invitations pinned", () => {
    renderPanel({
      page: page([
        item({ id: "m1", type: "comment.mention", title: "Mention row" }),
        item({ id: "a1", type: "approval.requested", title: "Approval row" }),
        item({ id: "s1", type: "card.assigned", title: "System row" }),
      ]),
      counts: { all: 3, mentions: 1, approvals: 1, system: 1 },
      invitations: [INVITATION],
    });

    const headings = screen
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual([
      "Waiting for you",
      "Mentions",
      "Approvals & agents",
      "Updates",
    ]);
    expect(screen.getByTestId("invitation-row")).toHaveTextContent(
      "Design System",
    );
    expect(screen.getByText("Mention row")).toBeVisible();
    expect(screen.getByText("Approval needed")).toBeVisible();
    expect(screen.getByText("New card assignment")).toBeVisible();
  });

  it("switches tabs and supports roving keyboard focus", async () => {
    const { onTabChange } = renderPanel();
    expect(screen.getByRole("tablist")).toHaveAttribute(
      "aria-orientation",
      "horizontal",
    );
    expect(tab("all")).toHaveAttribute("aria-selected", "true");
    expect(tab("all")).toHaveAttribute("aria-current", "page");
    expect(tab("mentions")).toHaveAttribute("aria-selected", "false");
    expect(tab("mentions")).not.toHaveAttribute("aria-current");
    await userEvent.click(tab("mentions"));
    expect(onTabChange).toHaveBeenCalledWith("mentions");

    tab("all").focus();
    fireEvent.keyDown(tab("all"), { key: "ArrowRight" });
    expect(onTabChange).toHaveBeenLastCalledWith("mentions");
    expect(tab("mentions")).toHaveFocus();
    fireEvent.keyDown(tab("mentions"), { key: "End" });
    expect(onTabChange).toHaveBeenLastCalledWith("system");
    expect(tab("system")).toHaveFocus();
    fireEvent.keyDown(tab("system"), { key: "Home" });
    expect(onTabChange).toHaveBeenLastCalledWith("all");
    expect(tab("all")).toHaveFocus();
  });

  it("keeps tabs and counts on the app type scale with a 3-digit badge", () => {
    renderPanel({
      page: page([item({ id: "m1", type: "comment.mention" })]),
      counts: { all: 123, mentions: 123, approvals: 0, system: 0 },
      invitations: [
        INVITATION,
        { ...INVITATION, id: "inv-2" },
        { ...INVITATION, id: "inv-3" },
      ],
    });

    expect(tab("all")).toHaveClass("text-ui-label");
    expect(tab("all")).not.toHaveClass("text-[11px]");
    const badge = screen.getByTestId("inbox-tab-count-all");
    expect(badge).toHaveTextContent("126");
    expect(badge).toHaveClass("text-ui-meta");
    const [sectionCount] = screen.getAllByTestId("inbox-section-count");
    expect(sectionCount).toHaveClass("text-muted-foreground");
    expect(sectionCount).not.toHaveClass("text-muted-foreground/80");
  });

  it("uses full labels for every category without a short-label path", () => {
    renderPanel();

    expect(screen.getByTestId("inbox-tab-label-all")).toHaveTextContent("All");
    expect(screen.getByTestId("inbox-tab-label-mentions")).toHaveTextContent(
      "Tags / @",
    );
    expect(screen.getByTestId("inbox-tab-label-invitations")).toHaveTextContent(
      "Access",
    );
    expect(screen.getByTestId("inbox-tab-label-approvals")).toHaveTextContent(
      "Changes",
    );
    expect(screen.getByTestId("inbox-tab-label-system")).toHaveTextContent(
      "System",
    );
    for (const id of [
      "all",
      "mentions",
      "invitations",
      "approvals",
      "system",
    ]) {
      expect(screen.queryByTestId(`inbox-tab-short-${id}`)).toBeNull();
    }
  });

  it("shows category-specific lists and empty states", () => {
    const { rerender } = renderPanel({
      activeTab: "mentions",
      page: page([item({ id: "m1", type: "comment.mention" })]),
      counts: { all: 1, mentions: 1, approvals: 0, system: 0 },
    });
    expect(screen.getByTestId("inbox-list")).toBeVisible();
    expect(screen.queryByTestId("inbox-tab-count-system")).toBeNull();

    rerender(
      <I18nProvider>
        <MemoryRouter initialEntries={["/board/b-1"]}>
          <InboxPanel
            activeTab="approvals"
            onTabChange={vi.fn()}
            page={page([])}
            counts={{ all: 0, mentions: 0, approvals: 0, system: 0 }}
            loading={false}
            unavailable={false}
            onRetry={vi.fn()}
            onMarkRead={vi.fn()}
            onNavigate={vi.fn()}
            roleOf={() => "ADMIN"}
            invitations={[]}
            invitationActions={{
              busyId: null,
              unavailable: false,
              onAccept: vi.fn(),
              onDecline: vi.fn(),
              onRetry: vi.fn(),
            }}
          />
        </MemoryRouter>
      </I18nProvider>,
    );
    expect(screen.getByText("No approval updates")).toBeVisible();
    expect(
      screen.getByText("Approval decisions happen in Agents"),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Open Agents" })).toHaveAttribute(
      "href",
      "/agents",
    );
  });

  it("marks read on a plain row click, then navigates", async () => {
    const row = item({
      id: "blocked",
      type: "agent.blocked",
      title: "Agent blocked",
      body: "Review the card",
      data: { cardId: "c-1" },
    });
    const { onMarkRead, onNavigate } = renderPanel({
      page: page([row]),
      counts: { all: 1, mentions: 0, approvals: 1, system: 0 },
    });

    const link = screen.getByTestId("inbox-row-link");
    expect(link).toHaveAccessibleName(
      /Unread\..*Agent blocked.*An agent reported a blocker.*Approval.*Open card/s,
    );
    expect(link).toHaveAttribute("href", "/board/b-1?card=c-1");
    await userEvent.click(link);

    expect(onMarkRead).toHaveBeenCalledWith(row);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/board/b-1?card=c-1",
    );
    expect(screen.getByTestId("inbox-unread-dot")).toBeInTheDocument();
  });

  it("leaves the row unread on modifier and middle click", () => {
    const { onMarkRead, onNavigate } = renderPanel({
      page: page([
        item({
          id: "blocked",
          type: "agent.blocked",
          title: "Agent blocked",
          data: { cardId: "c-1" },
        }),
      ]),
      counts: { all: 1, mentions: 0, approvals: 1, system: 0 },
    });
    const link = screen.getByTestId("inbox-row-link");

    fireEvent.click(link, { ctrlKey: true });
    expect(onMarkRead).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledTimes(1);

    fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(onNavigate).toHaveBeenCalledTimes(1);
    fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onMarkRead).not.toHaveBeenCalled();
  });

  it("renders a rich mention row with @You and a bounded excerpt", async () => {
    const row = item({
      id: "mention-rich",
      type: "comment.mention",
      title: "You were mentioned",
      body: "Anna Meyer mentioned you in a comment on card “Checkout flow copy”.",
      data: {
        cardId: "c-1",
        commentId: "cm-1",
        actorId: "u-anna",
        actorName: "Anna Meyer",
        boardTitle: "Website Redesign",
        cardTitle: "Checkout flow copy",
        excerpt: "Could you check this, @Mira? Ask @Bob too.",
      },
    });
    const { onMarkRead, onNavigate } = renderPanel(
      {
        page: page([row]),
        counts: { all: 1, mentions: 1, approvals: 0, system: 0 },
      },
      "/board/b-1",
      VIEWER,
    );

    expect(screen.getByTestId("inbox-mention-title")).toHaveTextContent(
      "Anna Meyer mentioned you",
    );
    expect(screen.getByTestId("inbox-mention-context")).toHaveTextContent(
      "Checkout flow copy · Website Redesign",
    );
    const excerpt = screen.getByTestId("inbox-mention-excerpt");
    expect(excerpt).toHaveTextContent("Could you check this, @You?");
    expect(excerpt).toHaveClass("line-clamp-2");
    expect(screen.getByTestId("inbox-mention-you")).toHaveTextContent("@You");
    expect(within(excerpt).queryByRole("link")).toBeNull();
    expect(
      screen.queryByText(/Anna Meyer mentioned you in a comment on card/),
    ).toBeNull();

    const link = screen.getByTestId("inbox-row-link");
    expect(link).toHaveAttribute("href", "/board/b-1?card=c-1&comment=cm-1");
    expect(link).toHaveAccessibleName(
      /Unread\..*Anna Meyer mentioned you.*Checkout flow copy.*Website Redesign.*@You.*Mention.*Open comment/s,
    );
    expect(screen.getByTestId("inbox-unread-dot")).toBeInTheDocument();

    await userEvent.click(link);
    expect(onMarkRead).toHaveBeenCalledWith(row);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/board/b-1?card=c-1&comment=cm-1",
    );
  });

  it("stacks a long actor name with the mention phrase on a phone width", () => {
    renderPanel(
      {
        page: page([
          item({
            id: "mention-long",
            type: "comment.mention",
            data: {
              cardId: "c-1",
              commentId: "cm-1",
              actorName:
                "Alexandria-Cassandra Van Der Longlastname [QA] mentioned",
              boardTitle: "Website Redesign",
              cardTitle: "Checkout flow copy",
              excerpt: "Could you check this, @Mira?",
            },
          }),
        ]),
        counts: { all: 1, mentions: 1, approvals: 0, system: 0 },
      },
      "/board/b-1",
      VIEWER,
    );

    const title = screen.getByTestId("inbox-mention-title");
    expect(title).toHaveClass("line-clamp-2");
    expect(screen.getByTestId("inbox-mention-actor")).toHaveClass("truncate");
    expect(screen.getByTestId("inbox-mention-actor")).toHaveAttribute(
      "title",
      "Alexandria-Cassandra Van Der Longlastname [QA] mentioned",
    );
    expect(screen.getByTestId("inbox-mention-action")).toHaveTextContent(
      "mentioned you",
    );
    expect(title).toHaveTextContent(/mentioned you$/);
  });

  it("uses a two-line excerpt for a rich mention on the inbox page", () => {
    renderPanel(
      {
        activeTab: "mentions",
        page: page([
          item({
            id: "mention-rich",
            type: "comment.mention",
            data: {
              cardId: "c-1",
              commentId: "cm-1",
              actorName: "Anna Meyer",
              boardTitle: "Website Redesign",
              cardTitle: "Checkout flow copy",
              excerpt: "Could you check this, @Mira?",
            },
          }),
        ]),
      },
      "/inbox",
      VIEWER,
    );

    expect(screen.getByTestId("inbox-mention-excerpt")).toHaveClass(
      "line-clamp-2",
    );
    expect(screen.getByTestId("inbox-mention-you")).toHaveTextContent("@You");
  });

  it("localizes a legacy mention title and keeps its stored body", () => {
    renderPanel({
      page: page([
        item({
          id: "mention-legacy",
          type: "comment.mention",
          title: "You were mentioned",
          body: "Alice mentioned you in a comment on card “Ship it” on board “Launch”.",
          data: {
            cardId: "c-1",
            commentId: "cm-1",
            authorId: "u-alice",
            authorName: "Alice",
          },
        }),
      ]),
      counts: { all: 1, mentions: 1, approvals: 0, system: 0 },
    });

    expect(screen.getByText("Alice mentioned you")).toBeVisible();
    expect(screen.queryByText("You were mentioned")).toBeNull();
    expect(
      screen.getByText(
        "Alice mentioned you in a comment on card “Ship it” on board “Launch”.",
      ),
    ).toBeVisible();
    expect(screen.queryByTestId("inbox-mention-context")).toBeNull();
    expect(screen.queryByTestId("inbox-mention-excerpt")).toBeNull();
    expect(screen.getByTestId("inbox-row-link")).toHaveAttribute(
      "href",
      "/board/b-1?card=c-1&comment=cm-1",
    );
  });

  it("renders a deleted-card row without a link, with a tag and a mark-read action", async () => {
    const { onMarkRead } = renderPanel({
      page: page([
        item({
          id: "mention-deleted",
          type: "comment.mention",
          cardId: "c-gone",
          cardState: "deleted",
          title: "You were mentioned",
          body: "Alice mentioned you in a comment.",
          data: { cardId: "c-gone", commentId: "cm-gone" },
        }),
      ]),
      counts: { all: 1, mentions: 1, approvals: 0, system: 0 },
    });

    expect(screen.getByTestId("inbox-card-deleted")).toHaveTextContent(
      "Card deleted",
    );
    expect(screen.queryByTestId("inbox-row-link")).toBeNull();
    expect(screen.getByText("You were mentioned")).toBeVisible();
    expect(screen.getByTestId("inbox-row")).toHaveAttribute(
      "data-category",
      "mention",
    );

    await userEvent.click(screen.getByTestId("inbox-row-actions"));
    await userEvent.click(screen.getByTestId("inbox-row-mark-read"));
    expect(onMarkRead).toHaveBeenCalledWith(
      expect.objectContaining({ id: "mention-deleted" }),
    );
  });

  it("tags an archived board and links the board, not a dead card route", () => {
    renderPanel({
      page: page([
        item({
          id: "mention-archived",
          type: "comment.mention",
          cardId: "c-live",
          cardState: "live",
          boardArchived: true,
          title: "You were mentioned",
          data: { cardId: "c-live", commentId: "cm-live" },
        }),
      ]),
      counts: { all: 1, mentions: 1, approvals: 0, system: 0 },
    });

    expect(screen.getByTestId("inbox-board-archived")).toHaveTextContent(
      "Archived board",
    );
    expect(screen.getByTestId("inbox-row-link")).toHaveAttribute(
      "href",
      "/board/b-1?card=c-live&comment=cm-live",
    );
    expect(screen.queryByTestId("inbox-card-deleted")).toBeNull();
  });

  it("leaves mark-all to the page shell and hides read actions on invitations", () => {
    const first = renderPanel({
      page: page([item({ id: "m1", type: "comment.mention" })]),
      counts: { all: 1, mentions: 1, approvals: 0, system: 0 },
    });
    expect(screen.queryByTestId("inbox-mark-all")).toBeNull();
    expect(screen.queryByTestId("inbox-footer")).toBeNull();
    first.unmount();

    renderPanel({
      activeTab: "invitations",
      invitations: [INVITATION],
      counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
    });
    expect(screen.queryByTestId("inbox-mark-all")).toBeNull();
    expect(screen.queryByText("Separate from notifications")).toBeNull();
  });

  it("renders approval updates without approve/reject controls", () => {
    renderPanel({
      activeTab: "approvals",
      page: page([
        item({ id: "a1", type: "approval.requested", title: "Approval row" }),
      ]),
      counts: { all: 1, mentions: 0, approvals: 1, system: 0 },
    });

    expect(screen.getByText("Approval needed")).toBeVisible();
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /reject/i })).toBeNull();
  });

  it("retries a failed load and a failed invitation load", async () => {
    const first = renderPanel({
      page: null,
      counts: null,
      loading: false,
      unavailable: true,
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not load the inbox.",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Retry loading the inbox" }),
    );
    expect(first.onRetry).toHaveBeenCalledTimes(1);

    first.unmount();
    const retryInvitations = vi.fn();
    renderPanel({
      activeTab: "invitations",
      invitations: null,
      invitationActions: {
        busyId: null,
        unavailable: true,
        onAccept: vi.fn(),
        onDecline: vi.fn(),
        onRetry: retryInvitations,
      },
    });
    expect(screen.getByRole("alert")).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Retry loading invitations" }),
    );
    expect(retryInvitations).toHaveBeenCalledTimes(1);
  });

  it("runs invitation accept/decline and shows no read state", async () => {
    const { onAccept, onDecline } = renderPanel({
      activeTab: "invitations",
      invitations: [INVITATION],
    });
    const card = screen.getByTestId("invitation-row");
    expect(card).not.toHaveAttribute("data-unread");
    await userEvent.click(within(card).getByTestId("invitation-accept"));
    expect(onAccept).toHaveBeenCalledWith(INVITATION);
    await userEvent.click(within(card).getByTestId("invitation-decline"));
    expect(onDecline).toHaveBeenCalledWith(INVITATION);
  });

  it("disables only the invitation with an in-flight decision", () => {
    renderPanel({
      activeTab: "invitations",
      invitations: [INVITATION, { ...INVITATION, id: "inv-2" }],
      invitationActions: {
        busyId: null,
        busyIds: new Set(["inv-1"]),
        unavailable: false,
        onAccept: vi.fn(),
        onDecline: vi.fn(),
        onRetry: vi.fn(),
      },
    });

    const rows = screen.getAllByTestId("invitation-row");
    expect(within(rows[0]!).getByTestId("invitation-accept")).toBeDisabled();
    expect(within(rows[0]!).getByTestId("invitation-decline")).toBeDisabled();
    expect(
      within(rows[1]!).getByTestId("invitation-accept"),
    ).not.toBeDisabled();
    expect(
      within(rows[1]!).getByTestId("invitation-decline"),
    ).not.toBeDisabled();
  });

  it("disables an expired invitation and keeps the retained list on error", () => {
    renderPanel({
      activeTab: "invitations",
      invitations: [{ ...INVITATION, role: "VIEWER", expiresAt: NOW - 1 }],
      invitationActions: {
        busyId: null,
        unavailable: true,
        onAccept: vi.fn(),
        onDecline: vi.fn(),
        onRetry: vi.fn(),
      },
    });

    expect(screen.getByTestId("invitation-row")).toBeVisible();
    expect(screen.getByTestId("invitation-accept")).toBeDisabled();
    expect(screen.getByText(/expired/i)).toBeVisible();
    // The date itself must not split between "Dec" and "2" on a phone.
    expect(screen.getByTestId("invitation-row").textContent).toContain(
      "\u00A0",
    );
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByTestId("inbox-invitations")).toHaveClass(
      "pb-[max(1rem,env(safe-area-inset-bottom))]",
    );
  });

  it("renders one list without a duplicate page title and uses unique ids", () => {
    const first = renderPanel();
    const panel = screen.getByRole("tabpanel");
    expect(panel.id).not.toBe("inbox-panel-body");
    const tab = screen.getByTestId("inbox-tab-all");
    expect(tab.id).not.toBe("inbox-tab-all");
    expect(tab).toHaveAttribute("aria-controls", panel.id);
    expect(screen.queryByTestId("inbox-mark-all")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Inbox" })).toBeNull();
    first.unmount();
  });

  it("shows Earlier history when everything is read", () => {
    const read = item({
      id: "old-mention",
      type: "comment.mention",
      title: "Read history",
      readAt: NOW + 1,
    });
    renderPanel({
      page: page([read]),
      counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
      invitations: [],
    });

    expect(screen.getByText("Earlier")).toBeVisible();
    expect(screen.getByText("Read history")).toBeVisible();
    expect(screen.queryByText("You’re all caught up")).not.toBeInTheDocument();
  });

  it("keeps counts on unread metrics while showing read rows under Earlier", () => {
    const unread = item({
      id: "new-mention",
      type: "comment.mention",
      title: "New mention",
    });
    const read = item({
      id: "old-mention",
      type: "comment.mention",
      title: "Old mention",
      readAt: NOW + 1,
    });
    const data = page([unread, read]);
    const counts = { all: 1, mentions: 1, approvals: 0, system: 0 };

    renderPanel({ page: data, counts, invitations: [] });
    expect(tab("all")).toHaveTextContent("1");
    expect(screen.getByText("New mention")).toBeVisible();
    expect(screen.getByText("Old mention")).toBeVisible();
    expect(screen.getByText("Earlier")).toBeVisible();
  });

  it("uses one primary Open board CTA in every empty tab", () => {
    for (const activeTab of [
      "all",
      "mentions",
      "invitations",
      "approvals",
      "system",
    ] as const) {
      const view = renderPanel({
        activeTab,
        page: page([]),
        counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
        invitations: [],
        settingsHref: "/inbox?account=preferences",
      });
      expect(screen.getByTestId("inbox-empty-action")).toHaveTextContent(
        "Open board",
      );
      expect(screen.getByTestId("inbox-empty-action")).toHaveAttribute(
        "href",
        "/",
      );
      expect(screen.getByTestId("inbox-empty-settings")).toBeVisible();
      view.unmount();
    }
  });

  it("shows Show more only while an older cursor exists", async () => {
    const onLoadMore = vi.fn();
    const view = renderPanel({
      page: { ...page([]), nextCursor: "cursor-1" },
      hasMore: true,
      onLoadMore,
    });

    const more = screen.getByTestId("inbox-load-more");
    expect(more).toHaveTextContent("Show more");
    await userEvent.click(more);
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    view.unmount();
    renderPanel({ page: page([]), hasMore: false, onLoadMore });
    expect(screen.queryByTestId("inbox-load-more")).toBeNull();
  });

  it("localizes stored English system copy in a Russian UI", async () => {
    await ensureLocale("ru");
    await defaultI18n.changeLanguage("ru");
    renderPanel({
      activeTab: "system",
      page: page([
        item({
          id: "claim",
          type: "claim.expired",
          title: "Card claim expired",
          body: "The claim on card “Ship it” held by agent Atlas expired.",
          data: { agentName: "Atlas" },
        }),
        item({
          id: "assigned",
          type: "card.assigned",
          title: "New card assignment",
          body: "Anna assigned you a card.",
          data: { actorName: "Anna", cardIds: ["c-1"] },
        }),
      ]),
      counts: { all: 2, mentions: 0, approvals: 0, system: 2 },
    });

    expect(screen.getByText("Захват карточки истёк")).toBeVisible();
    expect(
      screen.getByText(
        "Захват карточки агентом Atlas истёк; карточка снова свободна.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Новое назначение")).toBeVisible();
    expect(
      screen.getByText("Anna назначил(а) вам карточки (1)."),
    ).toBeVisible();
    expect(screen.queryByText("Card claim expired")).toBeNull();
  });

  it("localizes stored Russian system copy in an English UI", () => {
    renderPanel({
      activeTab: "approvals",
      page: page([
        item({
          id: "approval",
          type: "approval.requested",
          title: "Требуется подтверждение",
          body: "Агент запросил подтверждение действия.",
          data: { approvalId: "ap-1", risk: "high" },
        }),
      ]),
      counts: { all: 1, mentions: 0, approvals: 1, system: 0 },
    });

    expect(screen.getByText("Approval needed")).toBeVisible();
    expect(
      screen.getByText(
        "An agent requested approval for an action. Open the approval queue in Agents to approve or reject it.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("Требуется подтверждение")).toBeNull();
  });
});

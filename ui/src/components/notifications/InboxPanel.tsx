import { CardReference } from "@/components/board/CardReference";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  ArrowUpRight,
  AtSign,
  Bell,
  Check,
  Link2,
  Mail,
  MoreHorizontal,
  ShieldAlert,
  Undo2,
  X,
} from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type {
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationPage,
  BoardInvitationDto,
  BoardRole,
} from "@janosik/shared";

import { useAuth } from "@/auth/AuthContext";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatDateOnly,
  formatRelative,
  useHour12,
  useI18n,
  type MessageKey,
} from "@/i18n";
import { cn } from "@/lib/utils";
import { routes } from "@/routes";
import { ShowMoreButton } from "@/components/ui/show-more-button";
import {
  attentionTarget,
  type AttentionLinkTarget,
} from "@/utils/attention-nav";
import { shouldLeaveToBrowser } from "@/utils/card-nav";
import type { InboxTab } from "@/utils/inbox-tab";
import {
  mentionExcerptSegments,
  mentionNotificationView,
  viewerMentionLabels,
} from "@/utils/mention-notification";
import { localizedNotificationCopy } from "@/utils/notification-copy";
import { localTransport } from "@/utils/transport-readiness";

/**
 * The shared personal inbox list rendered by `/inbox` in the workspace panel.
 * It is deliberately presentational: the page owns fetching, optimistic read
 * state, invitation mutations and routing. One surface means the bell and a
 * second compact preview cannot drift into different row or count models.
 */
const ALL_TABS: ReadonlyArray<{
  id: InboxTab;
  labelKey: MessageKey;
}> = [
  {
    id: "all",
    labelKey: "notifications.inbox.tab.all",
  },
  {
    id: "mentions",
    labelKey: "notifications.inbox.tab.mentions",
  },
  {
    id: "invitations",
    labelKey: "notifications.inbox.tab.invitations",
  },
  {
    id: "approvals",
    labelKey: "notifications.inbox.tab.approvals",
  },
  {
    id: "system",
    labelKey: "notifications.inbox.tab.system",
  },
];

const TABS = localTransport
  ? ALL_TABS.filter((tab) => tab.id !== "invitations")
  : ALL_TABS;

const ROLE_KEYS = {
  ADMIN: "board.members.role.admin",
  MEMBER: "board.members.role.member",
  VIEWER: "board.members.role.viewer",
} satisfies Record<BoardRole, MessageKey>;

const CATEGORY_PILL_KEYS = {
  mention: "notifications.inbox.pill.mention",
  approval: "notifications.inbox.pill.approval",
  system: "notifications.inbox.pill.system",
} satisfies Record<AttentionNotificationDto["category"], MessageKey>;

const CATEGORY_ICONS = {
  mention: AtSign,
  approval: ShieldAlert,
  system: Bell,
} as const;

export interface InboxInvitationActions {
  /** Legacy single-busy id; kept for callers that render one at a time. */
  busyId: string | null;
  /** Per-invitation busy state for concurrent decisions. */
  busyIds?: ReadonlySet<string>;
  unavailable: boolean;
  onAccept: (invitation: BoardInvitationDto) => void;
  onDecline: (invitation: BoardInvitationDto) => void;
  onRetry: () => void;
}

function invitationBusy(
  actions: InboxInvitationActions,
  invitation: BoardInvitationDto,
): boolean {
  return (
    actions.busyIds?.has(invitation.id) ?? actions.busyId === invitation.id
  );
}

export interface InboxPanelProps {
  activeTab: InboxTab;
  onTabChange: (tab: InboxTab) => void;
  page: AttentionNotificationPage | null;
  counts: AttentionNotificationCounts | null;
  loading: boolean;
  unavailable: boolean;
  onRetry: () => void;
  onMarkRead: (item: AttentionNotificationDto) => void;
  onNavigate: () => void;
  roleOf: (boardId: string) => BoardRole | undefined;
  invitations: BoardInvitationDto[] | null;
  invitationActions: InboxInvitationActions;
  onMarkUnread?: (item: AttentionNotificationDto) => void;
  onCopyLink?: (path: string) => void;
  /** Empty-state settings link (`?account=preferences`). */
  settingsHref?: string;
  /** More rows exist after the loaded page for the active notification tab. */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}

function categoryCount(
  counts: AttentionNotificationCounts | null,
  tab: Exclude<InboxTab, "all" | "invitations">,
): number {
  if (counts === null) return 0;
  if (tab === "mentions") return counts.mentions;
  if (tab === "approvals") return counts.approvals;
  return counts.system;
}

export function InboxPanel({
  activeTab,
  onTabChange,
  page,
  counts,
  loading,
  unavailable,
  onRetry,
  onMarkRead,
  onNavigate,
  roleOf,
  invitations,
  invitationActions,
  onMarkUnread,
  onCopyLink,
  settingsHref,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
}: InboxPanelProps) {
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  const panelId = useId();
  const bodyId = `${panelId}-panel`;
  const tabId = (tab: InboxTab) => `${panelId}-tab-${tab}`;
  const [now, setNow] = useState(() => Date.now());
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const invitationCount = invitations?.length ?? 0;
  const unreadUpdates = counts?.all ?? 0;

  const tabCount = (tab: InboxTab): number => {
    if (tab === "all") return unreadUpdates + invitationCount;
    if (tab === "invitations") return invitationCount;
    return categoryCount(counts, tab);
  };

  // The list stays open across reads and live frames: relative times must not
  // freeze at first paint.
  useEffect(() => {
    let timer: number | undefined;
    const sync = () => {
      window.clearInterval(timer);
      if (!localTransport || localTransport.streamsReady()) {
        timer = window.setInterval(() => setNow(Date.now()), 30_000);
      }
    };
    const unsubscribe = localTransport?.subscribe(sync);
    sync();
    return () => {
      window.clearInterval(timer);
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (scrollRef.current !== null) scrollRef.current.scrollTop = 0;
  }, [activeTab]);

  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft")
      next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    else return;
    event.preventDefault();
    const tab = TABS[next]!;
    onTabChange(tab.id);
    tabRefs.current[next]?.focus();
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-popover text-foreground"
      data-testid="inbox-panel"
    >
      <div
        role="tablist"
        aria-label={t("notifications.inbox.tabListLabel")}
        aria-orientation="horizontal"
        className="sticky top-0 z-10 flex shrink-0 items-end gap-0 border-b border-border/70 bg-popover px-0"
        data-testid="inbox-tabs"
      >
        {TABS.map((tab, index) => {
          const selected = tab.id === activeTab;
          const count = tabCount(tab.id);
          return (
            <button
              key={tab.id}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              id={tabId(tab.id)}
              aria-controls={bodyId}
              aria-selected={selected}
              aria-current={selected ? "page" : undefined}
              tabIndex={selected ? 0 : -1}
              data-testid={`inbox-tab-${tab.id}`}
              onClick={() => onTabChange(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              aria-label={
                count > 0 ? `${t(tab.labelKey)}, ${count}` : t(tab.labelKey)
              }
              title={t(tab.labelKey)}
              className={cn(
                "relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 border-b-2 px-0 pb-1.5 pt-2 text-ui-label font-semibold leading-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-lg:min-h-11 min-[640px]:flex-row min-[640px]:gap-1.5",
                selected
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <span
                className="max-w-full truncate"
                data-testid={`inbox-tab-label-${tab.id}`}
              >
                {t(tab.labelKey)}
              </span>
              {count > 0 ? (
                <span
                  className={cn(
                    "inline-flex h-[1.125rem] min-w-[1.125rem] shrink-0 items-center justify-center rounded-full px-1 text-ui-meta tabular-nums leading-none",
                    tab.id === "invitations"
                      ? "bg-warning/15 text-(--chip-warning)"
                      : "bg-primary/10 text-(--tab-text)",
                  )}
                  data-testid={`inbox-tab-count-${tab.id}`}
                >
                  {count}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div
        ref={scrollRef}
        id={bodyId}
        role="tabpanel"
        aria-labelledby={tabId(activeTab)}
        tabIndex={0}
        data-testid="inbox-scroll"
        data-workspace-scroll="inbox"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {unavailable ? (
          <InlineError
            message={t("notifications.inbox.loadError")}
            retryLabel={t("notifications.inbox.retry")}
            onRetry={onRetry}
          />
        ) : null}

        {activeTab === "invitations" ? (
          <InvitationsTab
            invitations={invitations}
            actions={invitationActions}
            now={now}
            settingsHref={settingsHref}
          />
        ) : page === null ? (
          unavailable ? null : (
            <InboxSkeleton label={t("notifications.inbox.loading")} />
          )
        ) : activeTab === "all" ? (
          <AllTab
            items={page.items}
            invitations={invitations}
            invitationActions={invitationActions}
            now={now}
            lang={lang}
            hour12={hour12}
            settingsHref={settingsHref}
            roleOf={roleOf}
            onNavigate={onNavigate}
            onMarkRead={onMarkRead}
            onMarkUnread={onMarkUnread}
            onCopyLink={onCopyLink}
            empty={
              invitations !== null &&
              invitationCount === 0 &&
              !invitationActions.unavailable &&
              !loading &&
              page.items.length === 0
            }
          />
        ) : (
          <CategoryTab
            tab={activeTab}
            items={page.items.filter(
              (item) =>
                item.category ===
                (activeTab === "mentions"
                  ? "mention"
                  : activeTab === "approvals"
                    ? "approval"
                    : "system"),
            )}
            now={now}
            lang={lang}
            hour12={hour12}
            settingsHref={settingsHref}
            roleOf={roleOf}
            onNavigate={onNavigate}
            onMarkRead={onMarkRead}
            onMarkUnread={onMarkUnread}
            onCopyLink={onCopyLink}
            loading={loading}
          />
        )}

        {activeTab !== "invitations" &&
        page !== null &&
        !unavailable &&
        hasMore &&
        onLoadMore !== undefined ? (
          <div className="px-4 pb-3 pt-1.5">
            <ShowMoreButton
              onClick={onLoadMore}
              loading={loadingMore}
              testId="inbox-load-more"
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function AllTab({
  items,
  invitations,
  invitationActions,
  now,
  lang,
  hour12,
  settingsHref,
  roleOf,
  onNavigate,
  onMarkRead,
  onMarkUnread,
  onCopyLink,
  empty,
}: {
  items: AttentionNotificationDto[];
  invitations: BoardInvitationDto[] | null;
  invitationActions: InboxInvitationActions;
  now: number;
  lang: ReturnType<typeof useI18n>["lang"];
  hour12: boolean;
  settingsHref?: string;
  roleOf: (boardId: string) => BoardRole | undefined;
  onNavigate: () => void;
  onMarkRead: (item: AttentionNotificationDto) => void;
  onMarkUnread?: (item: AttentionNotificationDto) => void;
  onCopyLink?: (path: string) => void;
  empty: boolean;
}) {
  const { t } = useI18n();
  if (empty) {
    return (
      <div className="pb-2" data-testid="inbox-tab-pane">
        <InboxEmpty tab="all" settingsHref={settingsHref} />
      </div>
    );
  }

  const unread = items.filter((item) => item.readAt === null);
  const mentions = unread.filter((item) => item.category === "mention");
  const approvals = unread.filter((item) => item.category === "approval");
  const system = unread.filter((item) => item.category === "system");
  const earlier = items.filter((item) => item.readAt !== null);
  const visibleInvitations = invitations ?? [];

  return (
    <div className="pb-2">
      {invitationActions.unavailable ? (
        <InlineError
          message={t("notifications.invitationsUnavailable")}
          retryLabel={t("notifications.retryInvitations")}
          onRetry={invitationActions.onRetry}
        />
      ) : null}

      {visibleInvitations.length > 0 ? (
        <Section
          title={t("notifications.inbox.sections.waiting")}
          count={invitations?.length ?? 0}
        >
          <ul className="space-y-2 px-4 pb-1">
            {visibleInvitations.map((invitation) => (
              <InvitationCard
                key={invitation.id}
                invitation={invitation}
                busy={invitationBusy(invitationActions, invitation)}
                now={now}
                onAccept={invitationActions.onAccept}
                onDecline={invitationActions.onDecline}
              />
            ))}
          </ul>
        </Section>
      ) : null}

      <CategorySection
        title={t("notifications.inbox.sections.mentions")}
        items={mentions}
        now={now}
        lang={lang}
        hour12={hour12}
        roleOf={roleOf}
        onNavigate={onNavigate}
        onMarkRead={onMarkRead}
        onMarkUnread={onMarkUnread}
        onCopyLink={onCopyLink}
      />
      <CategorySection
        title={t("notifications.inbox.sections.approvals")}
        items={approvals}
        now={now}
        lang={lang}
        hour12={hour12}
        roleOf={roleOf}
        onNavigate={onNavigate}
        onMarkRead={onMarkRead}
        onMarkUnread={onMarkUnread}
        onCopyLink={onCopyLink}
      />
      <CategorySection
        title={t("notifications.inbox.sections.updates")}
        items={system}
        now={now}
        lang={lang}
        hour12={hour12}
        roleOf={roleOf}
        onNavigate={onNavigate}
        onMarkRead={onMarkRead}
        onMarkUnread={onMarkUnread}
        onCopyLink={onCopyLink}
      />
      {earlier.length > 0 ? (
        <Section
          title={t("notifications.inbox.sections.earlier")}
          count={earlier.length}
        >
          <NotificationList
            items={earlier}
            now={now}
            lang={lang}
            hour12={hour12}
            roleOf={roleOf}
            onNavigate={onNavigate}
            onMarkRead={onMarkRead}
            onMarkUnread={onMarkUnread}
            onCopyLink={onCopyLink}
          />
        </Section>
      ) : null}
    </div>
  );
}

function CategorySection({
  title,
  items,
  now,
  lang,
  hour12,
  roleOf,
  onNavigate,
  onMarkRead,
  onMarkUnread,
  onCopyLink,
}: {
  title: string;
  items: AttentionNotificationDto[];
  now: number;
  lang: ReturnType<typeof useI18n>["lang"];
  hour12: boolean;
  roleOf: (boardId: string) => BoardRole | undefined;
  onNavigate: () => void;
  onMarkRead: (item: AttentionNotificationDto) => void;
  onMarkUnread?: (item: AttentionNotificationDto) => void;
  onCopyLink?: (path: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <Section title={title} count={items.length}>
      <NotificationList
        items={items}
        now={now}
        lang={lang}
        hour12={hour12}
        roleOf={roleOf}
        onNavigate={onNavigate}
        onMarkRead={onMarkRead}
        onMarkUnread={onMarkUnread}
        onCopyLink={onCopyLink}
      />
    </Section>
  );
}

function CategoryTab({
  tab,
  items,
  now,
  lang,
  hour12,
  settingsHref,
  roleOf,
  onNavigate,
  onMarkRead,
  onMarkUnread,
  onCopyLink,
  loading,
}: {
  tab: Exclude<InboxTab, "all" | "invitations">;
  items: AttentionNotificationDto[];
  now: number;
  lang: ReturnType<typeof useI18n>["lang"];
  hour12: boolean;
  settingsHref?: string;
  roleOf: (boardId: string) => BoardRole | undefined;
  onNavigate: () => void;
  onMarkRead: (item: AttentionNotificationDto) => void;
  onMarkUnread?: (item: AttentionNotificationDto) => void;
  onCopyLink?: (path: string) => void;
  loading: boolean;
}) {
  const { t } = useI18n();
  const unread = items.filter((item) => item.readAt === null);
  const earlier = items.filter((item) => item.readAt !== null);
  const showEmpty = items.length === 0;
  const approvalNote =
    tab === "approvals" ? <ApprovalNote onNavigate={onNavigate} /> : null;
  return (
    <div className="pb-2" data-testid="inbox-tab-pane">
      {showEmpty ? (
        loading ? (
          <InboxSkeleton label={t("notifications.inbox.loading")} />
        ) : (
          <>
            <InboxEmpty tab={tab} settingsHref={settingsHref} />
            {/* The note must not push the shared empty-state circle down. */}
            {approvalNote}
          </>
        )
      ) : (
        <>
          {approvalNote}
          {unread.length > 0 ? (
            <Section
              title={t("notifications.inbox.sections.new")}
              count={unread.length}
            >
              <NotificationList
                items={unread}
                now={now}
                lang={lang}
                hour12={hour12}
                roleOf={roleOf}
                onNavigate={onNavigate}
                onMarkRead={onMarkRead}
                onMarkUnread={onMarkUnread}
                onCopyLink={onCopyLink}
              />
            </Section>
          ) : null}
          {earlier.length > 0 ? (
            <Section
              title={t("notifications.inbox.sections.earlier")}
              count={earlier.length}
            >
              <NotificationList
                items={earlier}
                now={now}
                lang={lang}
                hour12={hour12}
                roleOf={roleOf}
                onNavigate={onNavigate}
                onMarkRead={onMarkRead}
                onMarkUnread={onMarkUnread}
                onCopyLink={onCopyLink}
              />
            </Section>
          ) : null}
        </>
      )}
    </div>
  );
}

function InvitationsTab({
  invitations,
  actions,
  now,
  settingsHref,
}: {
  invitations: BoardInvitationDto[] | null;
  actions: InboxInvitationActions;
  now: number;
  settingsHref?: string;
}) {
  const { t } = useI18n();
  if (invitations === null) {
    return actions.unavailable ? (
      <InlineError
        message={t("notifications.invitationsUnavailable")}
        retryLabel={t("notifications.retryInvitations")}
        onRetry={actions.onRetry}
      />
    ) : (
      <InboxSkeleton label={t("notifications.loading")} />
    );
  }
  return (
    <div
      className="px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
      data-testid="inbox-invitations"
    >
      {actions.unavailable ? (
        <InlineError
          message={t("notifications.invitationsUnavailable")}
          retryLabel={t("notifications.retryInvitations")}
          onRetry={actions.onRetry}
        />
      ) : null}
      {invitations.length === 0 ? (
        <InboxEmpty tab="invitations" settingsHref={settingsHref} />
      ) : (
        <ul className="space-y-2 pt-3" data-testid="notifications-list">
          {invitations.map((invitation) => (
            <InvitationCard
              key={invitation.id}
              invitation={invitation}
              busy={invitationBusy(actions, invitation)}
              now={now}
              onAccept={actions.onAccept}
              onDecline={actions.onDecline}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <section className="pt-2">
      <div className="flex items-center gap-2 px-4 py-1.5">
        <h2 className="text-ui-meta font-semibold uppercase tracking-[0.08em] text-muted-foreground">
          {title}
        </h2>
        <span
          className="text-ui-meta tabular-nums text-muted-foreground"
          data-testid="inbox-section-count"
        >
          {count}
        </span>
      </div>
      {children}
    </section>
  );
}

function NotificationList({
  items,
  now,
  lang,
  hour12,
  roleOf,
  onNavigate,
  onMarkRead,
  onMarkUnread,
  onCopyLink,
}: {
  items: AttentionNotificationDto[];
  now: number;
  lang: ReturnType<typeof useI18n>["lang"];
  hour12: boolean;
  roleOf: (boardId: string) => BoardRole | undefined;
  onNavigate: () => void;
  onMarkRead: (item: AttentionNotificationDto) => void;
  onMarkUnread?: (item: AttentionNotificationDto) => void;
  onCopyLink?: (path: string) => void;
}) {
  return (
    <ul className="divide-y divide-border/60" data-testid="inbox-list">
      {items.map((item) => (
        <NotificationRow
          key={item.id}
          item={item}
          now={now}
          lang={lang}
          hour12={hour12}
          roleOf={roleOf}
          onNavigate={onNavigate}
          onMarkRead={onMarkRead}
          onMarkUnread={onMarkUnread}
          onCopyLink={onCopyLink}
        />
      ))}
    </ul>
  );
}

function NotificationRow({
  item,
  now,
  lang,
  hour12,
  roleOf,
  onNavigate,
  onMarkRead,
  onMarkUnread,
  onCopyLink,
}: {
  item: AttentionNotificationDto;
  now: number;
  lang: ReturnType<typeof useI18n>["lang"];
  hour12: boolean;
  roleOf: (boardId: string) => BoardRole | undefined;
  onNavigate: () => void;
  onMarkRead: (item: AttentionNotificationDto) => void;
  onMarkUnread?: (item: AttentionNotificationDto) => void;
  onCopyLink?: (path: string) => void;
}) {
  const { t, lang: uiLang } = useI18n();
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const target = attentionTarget(
    // The local memory router opens a card directly by its stable id.
    localTransport ? { ...item, cardIssueKey: undefined } : item,
    location,
    item.boardId === null ? undefined : roleOf(item.boardId),
  );
  const unread = item.readAt === null;
  const Icon = CATEGORY_ICONS[item.category];
  // INBOX-11: lifecycle state is resolved by the server; a legacy row without
  // a resolvable card stays visible but is not a navigation target.
  const cardDeleted = item.cardState === "deleted";
  const boardArchived = item.boardArchived === true;
  // INBOX-06: only new mention rows carry the rich snapshot. A legacy row
  // keeps its localized title/body untouched.
  const mention =
    item.type === "comment.mention" ? mentionNotificationView(item.data) : null;
  const mentionCardTitle = item.cardTitle ?? mention?.cardTitle;
  const mentionSegments =
    mention === null
      ? []
      : mentionExcerptSegments(mention.excerpt, viewerMentionLabels(user));
  const [quoteOpen, quoteClose] = uiLang === "ru" ? ["«", "»"] : ["“", "”"];
  const copy = localizedNotificationCopy(item, t);
  const hintKey =
    target?.kind === "board"
      ? "notifications.inbox.hint.board"
      : item.type === "comment.mention"
        ? "notifications.inbox.hint.comment"
        : target?.kind === "approval"
          ? "notifications.inbox.hint.approval"
          : target?.kind === "card"
            ? "notifications.inbox.hint.card"
            : target?.kind === "account"
              ? "notifications.inbox.hint.account"
              : "notifications.inbox.hint.board";
  const label = t(labelKeyFor(item));
  const showMarkRead = unread && (target === null || !!localTransport);
  const showRowMenu =
    (showMarkRead && onMarkRead !== undefined) ||
    (!unread && onMarkUnread !== undefined) ||
    (target !== null && onCopyLink !== undefined);

  const follow = (
    event: MouseEvent<HTMLAnchorElement>,
    link: AttentionLinkTarget,
  ) => {
    if (!localTransport && shouldLeaveToBrowser(event)) {
      onNavigate();
      return;
    }
    event.preventDefault();
    onMarkRead(item);
    onNavigate();
    navigate(link.path);
  };

  const content = (
    <>
      {unread ? (
        <span className="sr-only">{t("notifications.inbox.unreadAria")}. </span>
      ) : null}
      <span
        className={cn(
          "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
          item.category === "mention" &&
            "bg-primary/10 text-(--agent-tone-primary)",
          item.category === "approval" && "bg-warning/15 text-(--chip-warning)",
          item.category === "system" && "bg-muted text-muted-foreground",
        )}
        aria-hidden="true"
      >
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-start gap-2">
          <span
            data-testid={mention === null ? undefined : "inbox-mention-title"}
            className={cn(
              "line-clamp-2 min-w-0 flex-1 break-words text-ui-body",
              unread ? "font-semibold" : "font-medium",
            )}
          >
            {mention === null ? (
              copy.title
            ) : (
              <>
                <span
                  className="block max-w-full truncate"
                  title={
                    mention.actorName ??
                    t("notifications.inbox.mention.boardMember")
                  }
                  data-testid="inbox-mention-actor"
                >
                  {mention.actorName ??
                    t("notifications.inbox.mention.boardMember")}
                </span>{" "}
                <span className="block" data-testid="inbox-mention-action">
                  {t("notifications.inbox.mention.action")}
                </span>
              </>
            )}
          </span>
          <time
            className="shrink-0 pt-0.5 text-ui-meta text-muted-foreground tabular-nums"
            dateTime={new Date(item.createdAt).toISOString()}
          >
            {formatRelative(item.createdAt, lang, now, hour12)}
          </time>
          {unread ? (
            <span
              className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
              data-testid="inbox-unread-dot"
              aria-hidden="true"
            />
          ) : null}
        </span>
        {mention !== null ? (
          <>
            <span
              data-testid="inbox-mention-context"
              className="mt-0.5 block truncate text-ui-label text-muted-foreground"
              title={[item.cardIssueKey, mentionCardTitle, mention.boardTitle]
                .filter(Boolean)
                .join(" · ")}
            >
              <span className="font-medium text-foreground">
                {[item.cardIssueKey, mentionCardTitle]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {" · "}
              {mention.boardTitle}
            </span>
            {mention.excerpt !== "" ? (
              <span
                data-testid="inbox-mention-excerpt"
                className="mt-0.5 line-clamp-2 block break-words text-ui-body text-muted-foreground"
              >
                {quoteOpen}
                {mentionSegments.map((segment, index) =>
                  segment.you ? (
                    <span
                      key={`you-${index}`}
                      data-testid="inbox-mention-you"
                      className="rounded-sm bg-primary/10 px-0.5 font-semibold text-(--agent-tone-primary)"
                    >
                      {t("notifications.inbox.mention.you")}
                    </span>
                  ) : (
                    <span key={`text-${index}`}>{segment.text}</span>
                  ),
                )}
                {quoteClose}
              </span>
            ) : null}
          </>
        ) : copy.body ? (
          <span className="mt-0.5 line-clamp-2 block break-words text-ui-body text-muted-foreground">
            {copy.body}
          </span>
        ) : null}
        {mention === null && item.cardTitle !== undefined && !cardDeleted ? (
          <span
            data-testid="inbox-card-context"
            className="mt-0.5 block min-w-0 text-ui-label font-medium"
          >
            <CardReference
              title={item.cardTitle}
              issueKey={item.cardIssueKey}
            />
          </span>
        ) : null}
        <span className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-ui-meta">
          <span
            className={cn(
              "shrink-0 rounded-full px-1.5 py-0.5 text-ui-label font-semibold",
              item.category === "mention" &&
                "bg-primary/10 text-(--agent-tone-primary)",
              item.category === "approval" &&
                "bg-warning/15 text-(--chip-warning)",
              item.category === "system" && "bg-muted text-muted-foreground",
            )}
          >
            {label}
          </span>
          {cardDeleted ? (
            <span
              data-testid="inbox-card-deleted"
              className="shrink-0 rounded-full border border-border bg-muted px-1.5 py-0.5 text-ui-label font-semibold text-muted-foreground"
            >
              {t("notifications.inbox.cardDeleted")}
            </span>
          ) : null}
          {boardArchived ? (
            <span
              data-testid="inbox-board-archived"
              className="shrink-0 rounded-full border border-warning/35 bg-warning/10 px-1.5 py-0.5 text-ui-label font-semibold text-(--chip-warning)"
            >
              {t("notifications.inbox.boardArchived")}
            </span>
          ) : null}
          {target ? (
            <span className="truncate font-medium text-muted-foreground">
              {t(hintKey)}
            </span>
          ) : null}
        </span>
      </span>
    </>
  );

  const rowClass = cn(
    "flex w-full items-start gap-3 px-4 py-2.5 text-left transition-colors",
    showRowMenu && "pr-12",
    unread ? "bg-primary/[0.045] hover:bg-primary/[0.07]" : "hover:bg-hover",
  );

  return (
    <li
      data-testid="inbox-row"
      data-category={item.category}
      data-attention-type={item.type}
      data-unread={unread ? "true" : "false"}
      className="relative"
    >
      {target ? (
        <a
          href={target.href}
          data-testid="inbox-row-link"
          className={cn(
            rowClass,
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          )}
          onClick={(event) => follow(event, target)}
          onAuxClick={(event) => {
            if (localTransport) {
              event.preventDefault();
              return;
            }
            if (event.button === 1) onNavigate();
          }}
        >
          {content}
        </a>
      ) : (
        <div className={rowClass}>{content}</div>
      )}
      {showRowMenu ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("notifications.inbox.rowActions", {
                title: copy.title,
              })}
              data-testid="inbox-row-actions"
              className="absolute right-1.5 top-1.5 inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-lg:h-11 max-lg:w-11"
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            {showMarkRead ? (
              <DropdownMenuItem
                onSelect={() => onMarkRead(item)}
                data-testid="inbox-row-mark-read"
                className="max-lg:min-h-11"
              >
                <Check aria-hidden="true" />
                {t("notifications.inbox.markRead")}
              </DropdownMenuItem>
            ) : null}
            {!unread && onMarkUnread !== undefined ? (
              <DropdownMenuItem
                onSelect={() => onMarkUnread(item)}
                data-testid="inbox-row-mark-unread"
                className="max-lg:min-h-11"
              >
                <Undo2 aria-hidden="true" />
                {t("notifications.inbox.markUnread")}
              </DropdownMenuItem>
            ) : null}
            {target !== null && onCopyLink !== undefined ? (
              <DropdownMenuItem
                onSelect={() => onCopyLink(target.path)}
                data-testid="inbox-row-copy-link"
                className="max-lg:min-h-11"
              >
                <Link2 aria-hidden="true" />
                {t("notifications.inbox.copyLink")}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </li>
  );
}

function InvitationCard({
  invitation,
  busy,
  now,
  onAccept,
  onDecline,
}: {
  invitation: BoardInvitationDto;
  busy: boolean;
  now: number;
  onAccept: (invitation: BoardInvitationDto) => void;
  onDecline: (invitation: BoardInvitationDto) => void;
}) {
  const { t, lang } = useI18n();
  const expired = invitation.expiresAt !== null && invitation.expiresAt <= now;
  const inviter =
    invitation.invitedByName ??
    invitation.invitedByEmail ??
    t("notifications.someone");
  return (
    <li
      data-testid="invitation-row"
      data-role={invitation.role}
      className="rounded-lg border border-primary/25 border-l-2 border-l-primary bg-primary/[0.035] px-3 py-2.5"
    >
      <div className="flex items-start gap-3">
        <span
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-ui-label font-bold text-(--agent-tone-primary)"
          aria-hidden="true"
        >
          {boardInitials(invitation.boardTitle)}
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1 text-ui-meta font-semibold uppercase tracking-[0.07em] text-(--agent-tone-primary)">
            <Mail className="h-3 w-3" aria-hidden="true" />
            {t("notifications.inbox.invitationKicker")}
          </p>
          <p
            className="line-clamp-2 break-words text-ui-body font-semibold"
            title={invitation.boardTitle}
          >
            {invitation.boardTitle}
          </p>
          <p className="mt-0.5 text-ui-meta text-muted-foreground">
            {t("notifications.invitedBy", { name: inviter })}
            {" · "}
            {t(ROLE_KEYS[invitation.role])}
            {invitation.role === "VIEWER" && invitation.expiresAt !== null ? (
              <span className={cn(expired && "text-danger")}>
                {" · "}
                {t("notifications.expires", {
                  // Keep "Dec 2" (and localized equivalents) on one line.
                  date: formatDateOnly(invitation.expiresAt, lang).replace(
                    / /g,
                    "\u00A0",
                  ),
                })}
                {expired ? ` (${t("notifications.expired")})` : ""}
              </span>
            ) : null}
          </p>
        </div>
      </div>
      <div className="mt-2 flex items-stretch gap-2 max-[560px]:flex-col">
        <Button
          size="sm"
          data-testid="invitation-accept"
          disabled={busy || expired}
          onClick={() => onAccept(invitation)}
          className="h-8 flex-1 gap-1.5 px-4 text-ui-label max-lg:min-h-11 max-[560px]:w-full max-[560px]:flex-none lg:flex-none"
        >
          <Check className="h-3.5 w-3.5" />
          {t("notifications.accept")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          data-testid="invitation-decline"
          disabled={busy}
          onClick={() => onDecline(invitation)}
          className="h-8 flex-1 gap-1.5 px-4 text-ui-label text-muted-foreground hover:text-foreground max-lg:min-h-11 max-[560px]:w-full max-[560px]:flex-none lg:flex-none"
        >
          <X className="h-3.5 w-3.5" />
          {t("notifications.decline")}
        </Button>
      </div>
    </li>
  );
}

function ApprovalNote({ onNavigate }: { onNavigate: () => void }) {
  const { t } = useI18n();
  return (
    <div className="mx-4 mb-2 mt-2 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/[0.06] px-3 py-2 text-ui-label text-muted-foreground">
      <ShieldAlert
        className="mt-0.5 h-4 w-4 shrink-0 text-warning"
        aria-hidden="true"
      />
      <div className="min-w-0">
        <p className="font-semibold text-foreground">
          {t("notifications.inbox.approvalsNote")}
        </p>
        <p className="mt-0.5">{t("notifications.inbox.approvalsBody")}</p>
        <Link
          to={
            localTransport
              ? routes.agents + "?section=attention"
              : routes.agents
          }
          onClick={onNavigate}
          className="mt-1 inline-flex items-center gap-1 font-semibold text-(--tab-text) underline-offset-2 hover:underline"
        >
          {t("notifications.inbox.openAgents")}
          <ArrowUpRight className="h-3.5 w-3.5" />
        </Link>
      </div>
    </div>
  );
}

function InlineError({
  message,
  retryLabel,
  onRetry,
}: {
  message: string;
  retryLabel: string;
  onRetry: () => void;
}) {
  return (
    <div className="space-y-1.5 px-4 py-2 text-center">
      <p role="alert" className="text-ui-label text-(--agent-tone-danger)">
        {message}
      </p>
      <Button
        variant="outline"
        size="sm"
        onClick={onRetry}
        className="h-8 text-ui-label"
      >
        {retryLabel}
      </Button>
    </div>
  );
}

function InboxSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      data-testid="inbox-skeleton"
      className="divide-y divide-border/60"
    >
      {[0, 1, 2].map((index) => (
        <div key={index} className="space-y-2 px-4 py-3">
          <Skeleton className="h-3.5 w-3/4" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ))}
    </div>
  );
}

const EMPTY_ACTION_KEY = "notifications.inbox.empty.action";

function InboxEmpty({
  tab,
  settingsHref,
}: {
  tab: InboxTab;
  settingsHref?: string;
}) {
  const { t } = useI18n();
  const showActions = settingsHref !== undefined;
  return (
    <div
      className="flex flex-col items-center px-6 py-8 text-center"
      data-testid="inbox-empty"
    >
      <span
        data-testid="inbox-empty-icon"
        className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-(--agent-tone-primary)"
      >
        <Check className="h-5 w-5" aria-hidden="true" />
      </span>
      <h2 className="mt-3 text-ui-body font-semibold">
        {t(`notifications.inbox.empty.${tab}.title` as MessageKey)}
      </h2>
      {!localTransport ? (
        <p className="mt-1 max-w-[19rem] text-ui-label text-muted-foreground">
          {t(`notifications.inbox.empty.${tab}.body` as MessageKey)}
        </p>
      ) : null}
      {showActions ? (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
          <Button asChild className="max-lg:min-h-11">
            <Link to={routes.home} data-testid="inbox-empty-action">
              {t(EMPTY_ACTION_KEY)}
            </Link>
          </Button>
          <Link
            to={settingsHref}
            data-testid="inbox-empty-settings"
            className="inline-flex min-h-9 items-center text-ui-label font-semibold text-(--tab-text) underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
          >
            {t("notifications.inbox.empty.settings")}
          </Link>
        </div>
      ) : null}
    </div>
  );
}

function labelKeyFor(item: AttentionNotificationDto): MessageKey {
  return CATEGORY_PILL_KEYS[item.category];
}

function boardInitials(title: string): string {
  const initials = title
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
  return initials === "" ? "?" : initials;
}

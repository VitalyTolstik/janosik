import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AtSign,
  Check,
  Mail,
  Settings2,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import {
  Link,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import type {
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationPage,
  BoardInvitationDto,
  UserSseEvent,
} from "@janosik/shared";

import { api, ApiError, isApiEnabled } from "@/api/client";
import {
  InboxPanel,
  type InboxInvitationActions,
} from "@/components/notifications/InboxPanel";
import { useToast } from "@/components/Toast";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/hooks/use-media-query";
import { usePersonalEvents } from "@/hooks/use-personal-events";
import { useI18n, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import { routes } from "@/routes";
import { useBoardActions } from "@/store/BoardContext";
import { accountPath } from "@/utils/account-nav";
import { appShareUrl } from "@/utils/app-path";
import { copyText } from "@/utils/clipboard";
import {
  applyInvitationCreated,
  applyInvitationResolved,
  applyNotificationCreated,
  applyNotificationRead,
  applyNotificationReadAll,
  matchesFilter,
  tabAsFilter,
} from "@/utils/inbox-live";
import {
  INBOX_TABS,
  inboxTabFromSearch,
  isInboxTab,
  type InboxTab,
} from "@/utils/inbox-tab";
import {
  announceInboxSummary,
  requestInboxRefresh,
} from "@/utils/inbox-summary-events";
import { localTransport } from "@/utils/transport-readiness";
import {
  announceInvitationsChanged,
  onInvitationsChanged,
} from "@/utils/invitations-events";

/**
 * `/inbox` — the full personal inbox (INBOX-04).
 *
 * The page owns fetching, optimistic read state, invitation decisions and the
 * route-level chrome. The list itself stays in the shared `InboxPanel`, so
 * the bell preview and this page cannot drift into two different row models.
 */

const ZERO_COUNTS: AttentionNotificationCounts = {
  all: 0,
  mentions: 0,
  approvals: 0,
  system: 0,
};

const EMPTY_PAGE: AttentionNotificationPage = {
  items: [],
  nextCursor: null,
  unreadCount: 0,
  counts: ZERO_COUNTS,
};

/** One older-page request; the server still owns cursor boundaries. */
const INBOX_PAGE_SIZE = 10;

const RAIL_COUNT_KEYS: Record<InboxTab, MessageKey> = {
  all: "notifications.inbox.rail.unreadUpdates",
  mentions: "notifications.inbox.tab.mentions",
  invitations: "notifications.inbox.tab.invitations",
  approvals: "notifications.inbox.tab.approvals",
  system: "notifications.inbox.tab.system",
};

function invitationError(error: unknown): MessageKey {
  if (error instanceof ApiError) {
    if (error.offline) return "notifications.errors.offline";
    if (error.status === 409) return "notifications.errors.expired";
    if (error.status === 404) return "notifications.errors.gone";
  }
  return "notifications.errors.generic";
}

function categoryKey(
  category: AttentionNotificationDto["category"],
): "mentions" | "approvals" | "system" {
  return category === "mention"
    ? "mentions"
    : category === "approval"
      ? "approvals"
      : "system";
}

function adjustCounts(
  current: AttentionNotificationCounts | null,
  category: AttentionNotificationDto["category"],
  delta: 1 | -1,
): AttentionNotificationCounts | null {
  if (current === null) return null;
  const key = categoryKey(category);
  return {
    ...current,
    all: Math.max(0, current.all + delta),
    [key]: Math.max(0, current[key] + delta),
  };
}

function currentTabUnread(
  tab: InboxTab,
  counts: AttentionNotificationCounts | null,
): number {
  if (counts === null) return 0;
  if (tab === "all") return counts.all;
  if (tab === "invitations") return 0;
  if (tab === "mentions") return counts.mentions;
  if (tab === "approvals") return counts.approvals;
  return counts.system;
}

/** The API caps one inbox page at 100 rows. */
const MAX_INBOX_PAGE_SIZE = 100;

/**
 * A soft poll keeps the rows the reader already revealed. Once older pages
 * were loaded, re-read exactly that many newest rows: the server's fresh
 * cursor then continues from the window's tail, so a burst of new
 * notifications cannot leave an unfetched gap and the window cannot grow on
 * every poll.
 */
function softPageLimit(previous: AttentionNotificationPage | null): number {
  if (previous === null || previous.items.length <= INBOX_PAGE_SIZE) {
    return INBOX_PAGE_SIZE;
  }
  return Math.min(MAX_INBOX_PAGE_SIZE, previous.items.length);
}

export function InboxPage({ embedded = false }: { embedded?: boolean } = {}) {
  const Surface = embedded ? "section" : "main";
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const [invitationFailure, setInvitationFailure] = useState<{
    id: string;
    message: MessageKey;
  } | null>(null);
  const serverMode = isApiEnabled();
  const wideViewport = useMediaQuery("(min-width: 1080px)");
  const desktopRail = !embedded && wideViewport;
  const { roleOf, refreshBoards } = useBoardActions();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get("tab");
  const activeTab: InboxTab =
    localTransport && rawTab === "invitations"
      ? "all"
      : inboxTabFromSearch(location.search);

  const [page, setPage] = useState<AttentionNotificationPage | null>(
    serverMode ? null : EMPTY_PAGE,
  );
  const [counts, setCounts] = useState<AttentionNotificationCounts | null>(
    serverMode ? null : ZERO_COUNTS,
  );
  const [loading, setLoading] = useState(serverMode);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState(false);
  const unreadOnly = searchParams.get("unread") === "1";
  const toggleUnreadOnly = () => {
    const next = new URLSearchParams(searchParams);
    if (unreadOnly) next.delete("unread");
    else next.set("unread", "1");
    setSearchParams(next, { replace: true, state: location.state });
  };
  const [busy, setBusy] = useState(false);
  const [invitations, setInvitations] = useState<BoardInvitationDto[] | null>(
    serverMode && !localTransport ? null : [],
  );
  const invitationsRef = useRef<BoardInvitationDto[] | null>(null);
  const [invitationsError, setInvitationsError] = useState(false);
  const [invitationBusyIds, setInvitationBusyIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const invitationDecisions = useRef(new Set<string>());

  const pageRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pageRequest = useRef(0);
  const pageVersion = useRef(0);
  const moreRequest = useRef(0);
  const loadingMoreRef = useRef(false);
  const invitationRequest = useRef(0);
  const invitationVersion = useRef(0);
  const loadPageRef = useRef<(tab: InboxTab, soft?: boolean) => Promise<void>>(
    async () => undefined,
  );
  const loadInvitationsRef = useRef<() => Promise<void>>(async () => undefined);
  /** Answered invitations; a delayed created frame must not revive them. */
  const resolvedInvitations = useRef(new Set<string>());
  const pageStateRef = useRef<AttentionNotificationPage | null>(null);
  const countsRef = useRef<AttentionNotificationCounts | null>(null);
  /** Rows this tab already marked read; a delayed duplicate must not revive them. */
  const readIds = useRef(new Set<string>());
  // Stable identity for the cross-surface invitation-change signal.
  const invitationChangeSource = useMemo(() => ({}), []);
  // Stable identity for the badge-count signal consumed by the bell.
  const summarySource = useMemo(() => ({}), []);
  const focusedTab = useRef<InboxTab>(activeTab);
  // Handlers started under one filter may finish after the user switched
  // tabs or pressed "Unread only". Their finally-refetch must read the live
  // filter, not the closure it started with.
  const activeTabRef = useRef(activeTab);
  const unreadOnlyRef = useRef(unreadOnly);
  useLayoutEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);
  useLayoutEffect(() => {
    unreadOnlyRef.current = unreadOnly;
  }, [unreadOnly]);
  const settingsHref = accountPath(
    location.pathname,
    location.search,
    "preferences",
  );

  useEffect(() => {
    const previous = document.title;
    document.title = `${t("notifications.inbox.title")} — Janosik`;
    return () => {
      document.title = previous;
    };
  }, [t]);

  // A real route deserves a real destination: arriving from the bell moves
  // focus to the page title instead of leaving it on a closed popover. The
  // frame lets the closing bell finish its own focus return first.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (!embedded) headingRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [embedded]);

  // Deep links are forgiving: an unknown `?tab=` never crashes or blanks the
  // page. Drop it from the address so back/forward and copied links agree
  // with what is rendered.
  useEffect(() => {
    if (rawTab !== null && !isInboxTab(rawTab)) {
      const next = new URLSearchParams(searchParams);
      next.delete("tab");
      setSearchParams(next, { replace: true });
    }
  }, [rawTab, searchParams, setSearchParams]);

  useEffect(() => {
    if (focusedTab.current === activeTab) return;
    focusedTab.current = activeTab;
    if (pageRef.current !== null) pageRef.current.scrollTop = 0;
    const tab = pageRef.current?.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-tab-${activeTab}"]`,
    );
    tab?.focus({ preventScroll: true });
  }, [activeTab]);

  const loadInvitations = useCallback(async () => {
    if (!serverMode || localTransport) return;
    const request = ++invitationRequest.current;
    const version = invitationVersion.current;
    try {
      const next = await api.listInvitations();
      if (request !== invitationRequest.current) return;
      if (version !== invitationVersion.current) {
        if (request === invitationRequest.current) {
          window.setTimeout(() => {
            if (request === invitationRequest.current) {
              void loadInvitationsRef.current();
            }
          }, 250);
        }
        return;
      }
      setInvitations(
        next.filter((row) => !resolvedInvitations.current.has(row.id)),
      );
      setInvitationsError(false);
    } catch {
      if (request === invitationRequest.current) setInvitationsError(true);
    }
  }, [serverMode]);

  useEffect(() => {
    if (!serverMode) return;
    return onInvitationsChanged(invitationChangeSource, (removedId) => {
      if (removedId !== undefined) {
        setInvitations(
          (current) =>
            current?.filter((row) => row.id !== removedId) ?? current,
        );
      }
      void loadInvitations();
    });
  }, [invitationChangeSource, loadInvitations, serverMode]);

  const loadPage = useCallback(
    async (tab: InboxTab, soft = false) => {
      if (!serverMode) return;
      const request = ++pageRequest.current;
      const version = pageVersion.current;
      if (!soft) {
        moreRequest.current += 1;
        loadingMoreRef.current = false;
        setLoadingMore(false);
        setLoading(true);
        setPage(null);
      } else {
        // A soft snapshot replaces the window; an in-flight Show more is
        // relative to the old cursor and must not merge into the new one.
        moreRequest.current += 1;
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
      setPageError(false);
      try {
        const next = await api.listAttentionNotifications({
          category: tab === "all" || tab === "invitations" ? undefined : tab,
          unreadOnly: unreadOnlyRef.current,
          // The first page is deliberately small; "Show more" follows the
          // server cursor instead of fetching the whole history up front. A
          // soft refresh widens only to the rows already revealed, so a
          // new-notification burst cannot leave an unfetched gap.
          limit: soft ? softPageLimit(pageStateRef.current) : INBOX_PAGE_SIZE,
        });
        if (request !== pageRequest.current) return;
        if (version !== pageVersion.current) {
          // A personal frame landed while this snapshot was in flight. Keep
          // the live row/count and re-read instead of overwriting it.
          if (request === pageRequest.current) {
            window.setTimeout(() => {
              if (request === pageRequest.current) {
                void loadPageRef.current(tab, true);
              }
            }, 250);
          }
          return;
        }
        setPage(next);
        setCounts(next.counts);
        if (soft) {
          moreRequest.current += 1;
          loadingMoreRef.current = false;
          setLoadingMore(false);
        }
      } catch {
        if (request === pageRequest.current) setPageError(true);
      } finally {
        if (request === pageRequest.current) setLoading(false);
      }
    },
    [serverMode],
  );

  useEffect(() => {
    loadPageRef.current = loadPage;
  }, [loadPage]);
  useEffect(() => {
    loadInvitationsRef.current = loadInvitations;
  }, [loadInvitations]);

  /**
   * Append one cursor page. Any newer snapshot (tab switch, live frame or a
   * matching read) bumps a version and discards this page instead of merging
   * stale rows into a list that has already moved on.
   */
  const loadMore = useCallback(async () => {
    if (!serverMode || loadingMoreRef.current) return;
    const current = pageStateRef.current;
    const tab = activeTabRef.current;
    const cursor = current?.nextCursor ?? null;
    if (current === null || cursor === null || tab === "invitations") return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const request = ++moreRequest.current;
    const version = pageVersion.current;
    const unreadOnlyAtStart = unreadOnlyRef.current;
    try {
      const next = await api.listAttentionNotifications({
        category: tab === "all" ? undefined : tab,
        unreadOnly: unreadOnlyAtStart,
        cursor,
        limit: INBOX_PAGE_SIZE,
      });
      if (
        request !== moreRequest.current ||
        version !== pageVersion.current ||
        activeTabRef.current !== tab ||
        unreadOnlyRef.current !== unreadOnlyAtStart
      ) {
        return;
      }
      const latest = pageStateRef.current;
      if (latest === null) return;
      const loaded = new Set(latest.items.map((item) => item.id));
      const merged: AttentionNotificationPage = {
        ...latest,
        items: [
          ...latest.items,
          ...next.items.filter((item) => !loaded.has(item.id)),
        ],
        nextCursor: next.nextCursor,
        counts: next.counts,
      };
      pageStateRef.current = merged;
      countsRef.current = next.counts;
      setPage(merged);
      setCounts(next.counts);
    } catch {
      if (request === moreRequest.current) {
        toast.error(t("notifications.inbox.loadMoreError"));
      }
    } finally {
      if (request === moreRequest.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [serverMode, t, toast]);

  const reloadCurrentPage = useCallback(() => {
    void loadPage(activeTabRef.current, true);
  }, [loadPage]);

  const afterReadChange = localTransport
    ? requestInboxRefresh
    : reloadCurrentPage;

  useEffect(() => {
    pageStateRef.current = page;
  }, [page]);
  useEffect(() => {
    countsRef.current = counts;
  }, [counts]);
  useEffect(() => {
    invitationsRef.current = invitations;
  }, [invitations]);

  // Opening a new page session invalidates the previous page's badge
  // snapshot before either request resolves.
  useEffect(() => {
    announceInboxSummary(summarySource, null, null);
  }, [summarySource]);

  // The bell shows the same count as this page without keeping a second
  // list. Every load, optimistic mutation and live frame publishes whichever
  // components it has; a failed feed stays null so the bell keeps its last
  // known value instead of replacing it with zero.
  useEffect(() => {
    if (counts === null && invitations === null) return;
    announceInboxSummary(
      summarySource,
      counts,
      invitations === null ? null : invitations.length,
    );
  }, [counts, invitations, summarySource]);

  const refreshAll = useCallback(() => {
    reloadCurrentPage();
    void loadInvitations();
  }, [loadInvitations, reloadCurrentPage]);

  /**
   * INBOX-09: the personal stream feeds the page without a reload. Counts
   * always follow the frame; rows follow only when they belong to the open
   * tab and the current unread-only filter. Duplicate frames are idempotent,
   * and a snapshot that started before a frame is discarded by the version
   * guard in `loadPage`/`loadInvitations`.
   */
  const handlePersonalEvent = useCallback(
    (event: UserSseEvent) => {
      switch (event.type) {
        case "notification.created": {
          pageVersion.current += 1;
          const current = pageStateRef.current;
          if (current !== null) {
            const item = readIds.current.has(event.item.id)
              ? { ...event.item, readAt: event.item.readAt ?? Date.now() }
              : event.item;
            const inserted = !current.items.some((row) => row.id === item.id);
            const limit =
              current.items.length > INBOX_PAGE_SIZE
                ? current.items.length + 1
                : INBOX_PAGE_SIZE;
            const result = applyNotificationCreated(
              current,
              countsRef.current,
              item,
              tabAsFilter(activeTabRef.current),
              unreadOnlyRef.current,
              limit,
            );
            pageStateRef.current = result.page;
            countsRef.current = result.counts;
            setPage(result.page);
            if (result.counts !== null) setCounts(result.counts);
            // A full first page was trimmed: its old cursor starts after the
            // row that just fell off. Re-read the visible window so the
            // server hands back a cursor after the new tenth row.
            if (
              inserted &&
              current.items.length >= limit &&
              result.page.items.some((row) => row.id === item.id)
            ) {
              void loadPage(activeTabRef.current, true);
            }
          } else {
            void loadPage(activeTabRef.current, true);
          }
          break;
        }
        case "notification.read": {
          pageVersion.current += 1;
          readIds.current.add(event.id);
          const current = pageStateRef.current;
          if (current === null) break;
          const result = applyNotificationRead(
            current,
            countsRef.current,
            event.id,
            event.unreadCount,
            unreadOnlyRef.current,
            activeTabRef.current,
          );
          pageStateRef.current = result.page;
          countsRef.current = result.counts;
          setPage(result.page);
          if (result.counts !== null) setCounts(result.counts);
          if (!result.found) reloadCurrentPage();
          break;
        }
        case "notification.unread": {
          readIds.current.delete(event.id);
          // In Unread only, the restored row might be outside the current
          // page. Re-read the window and its category counts together.
          reloadCurrentPage();
          break;
        }
        case "notification.read_all": {
          pageVersion.current += 1;
          const current = pageStateRef.current;
          if (current !== null) {
            for (const row of current.items) {
              if (matchesFilter(event.category, row.category)) {
                readIds.current.add(row.id);
              }
            }
          }
          if (current === null) {
            countsRef.current = event.counts;
            setCounts(event.counts);
            break;
          }
          const result = applyNotificationReadAll(
            current,
            event.counts,
            event.category,
            unreadOnlyRef.current,
            activeTabRef.current,
          );
          pageStateRef.current = result.page;
          countsRef.current = result.counts;
          setPage(result.page);
          setCounts(result.counts);
          break;
        }
        case "invitation.created": {
          invitationVersion.current += 1;
          if (resolvedInvitations.current.has(event.invitation.id)) break;
          if (invitationsRef.current === null) {
            void loadInvitations();
            break;
          }
          setInvitations((current) =>
            applyInvitationCreated(current, event.invitation),
          );
          break;
        }
        case "invitation.resolved": {
          invitationVersion.current += 1;
          resolvedInvitations.current.add(event.id);
          setInvitations((current) =>
            applyInvitationResolved(current, event.id),
          );
          if (event.resolution === "accepted") void refreshBoards();
          break;
        }
        case "keepalive":
          break;
      }
    },
    [loadInvitations, loadPage, refreshBoards, reloadCurrentPage],
  );

  usePersonalEvents(handlePersonalEvent, refreshAll, serverMode);

  useEffect(() => {
    if (!serverMode) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch and tab change; the page owns loading state
    void loadPage(activeTab);
    void loadInvitations();
    if (localTransport) return;
    const refresh = () => {
      reloadCurrentPage();
      void loadInvitations();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    // Poll as a fallback for missed events and refetch on visibility changes.
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 30_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    activeTab,
    loadInvitations,
    loadPage,
    reloadCurrentPage,
    serverMode,
    unreadOnly,
  ]);

  const handleTabChange = useCallback(
    (tab: InboxTab) => {
      const next = new URLSearchParams(searchParams);
      if (tab === "all") next.delete("tab");
      else next.set("tab", tab);
      setSearchParams(next);
    },
    [searchParams, setSearchParams],
  );

  const handleMarkRead = (item: AttentionNotificationDto) => {
    if (item.readAt !== null) return;
    pageRequest.current += 1;
    pageVersion.current += 1;
    readIds.current.add(item.id);
    setPage(
      (current) =>
        current && {
          ...current,
          items: current.items.map((row) =>
            row.id === item.id
              ? { ...row, readAt: row.readAt ?? Date.now() }
              : row,
          ),
        },
    );
    setCounts((current) => adjustCounts(current, item.category, -1));
    void api
      .markAttentionRead(item.id)
      .then((updated) => {
        setPage(
          (current) =>
            current && {
              ...current,
              items: current.items.map((row) =>
                row.id === updated.id ? updated : row,
              ),
            },
        );
      })
      .catch(() => {
        readIds.current.delete(item.id);
        toast.error(t("notifications.inbox.markReadError"));
      })
      .finally(afterReadChange);
  };

  const handleMarkUnread = (item: AttentionNotificationDto) => {
    if (item.readAt === null) return;
    pageRequest.current += 1;
    pageVersion.current += 1;
    readIds.current.delete(item.id);
    setPage(
      (current) =>
        current && {
          ...current,
          items: current.items.map((row) =>
            row.id === item.id ? { ...row, readAt: null } : row,
          ),
        },
    );
    setCounts((current) => adjustCounts(current, item.category, 1));
    void api
      .markAttentionUnread(item.id)
      .then((updated) => {
        setPage(
          (current) =>
            current && {
              ...current,
              items: current.items.map((row) =>
                row.id === updated.id ? updated : row,
              ),
            },
        );
      })
      .catch(() => {
        toast.error(t("notifications.inbox.markUnreadError"));
      })
      .finally(afterReadChange);
  };

  const handleMarkAllRead = async () => {
    if (activeTab === "invitations") return;
    setBusy(true);
    try {
      const result = await api.markAllAttentionRead({
        category: activeTab === "all" ? "all" : activeTab,
      });
      pageVersion.current += 1;
      setCounts(result.counts);
    } catch {
      toast.error(t("notifications.inbox.markAllError"));
    } finally {
      setBusy(false);
      afterReadChange();
    }
  };

  const setInvitationBusy = (id: string, busy: boolean) => {
    setInvitationBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleAccept = async (invitation: BoardInvitationDto) => {
    // Decisions are keyed by invitation: two clicks on one card never send a
    // duplicate, while another invitation can still be answered.
    if (invitationDecisions.current.has(invitation.id)) return;
    invitationDecisions.current.add(invitation.id);
    setInvitationBusy(invitation.id, true);
    try {
      await api.acceptInvitation(invitation.id);
      setInvitationFailure((failure) =>
        failure?.id === invitation.id ? null : failure,
      );
      invitationVersion.current += 1;
      resolvedInvitations.current.add(invitation.id);
      setInvitations(
        (current) =>
          current?.filter((row) => row.id !== invitation.id) ?? current,
      );
      announceInvitationsChanged(invitationChangeSource, invitation.id);
      toast.success(
        t("notifications.accepted", { title: invitation.boardTitle }),
      );
      await loadInvitations();
      await refreshBoards().catch(() =>
        toast.error(t("recovery.partialBoards")),
      );
      reloadCurrentPage();
    } catch (error) {
      setInvitationFailure({
        id: invitation.id,
        message: invitationError(error),
      });
      await loadInvitations();
    } finally {
      invitationDecisions.current.delete(invitation.id);
      setInvitationBusy(invitation.id, false);
    }
  };

  const handleDecline = async (invitation: BoardInvitationDto) => {
    if (invitationDecisions.current.has(invitation.id)) return;
    invitationDecisions.current.add(invitation.id);
    setInvitationBusy(invitation.id, true);
    try {
      await api.declineInvitation(invitation.id);
      setInvitationFailure((failure) =>
        failure?.id === invitation.id ? null : failure,
      );
      invitationVersion.current += 1;
      resolvedInvitations.current.add(invitation.id);
      setInvitations(
        (current) =>
          current?.filter((row) => row.id !== invitation.id) ?? current,
      );
      announceInvitationsChanged(invitationChangeSource, invitation.id);
      toast.info(t("notifications.declined", { title: invitation.boardTitle }));
      await loadInvitations();
      reloadCurrentPage();
    } catch (error) {
      setInvitationFailure({
        id: invitation.id,
        message: invitationError(error),
      });
      await loadInvitations();
    } finally {
      invitationDecisions.current.delete(invitation.id);
      setInvitationBusy(invitation.id, false);
    }
  };

  const handleCopyLink = (path: string) => {
    void copyText(appShareUrl(path)).then((copied) => {
      if (copied) toast.success(t("notifications.inbox.linkCopied"));
      else toast.error(t("notifications.inbox.copyError"));
    });
  };

  const invitationActions: InboxInvitationActions = {
    busyId: null,
    busyIds: invitationBusyIds,
    unavailable: invitationsError,
    onAccept: (invitation) => void handleAccept(invitation),
    onDecline: (invitation) => void handleDecline(invitation),
    onRetry: () => void loadInvitations(),
  };

  const invitationCount = invitations?.length ?? 0;
  const tabUnread = currentTabUnread(activeTab, counts);
  const showReadActions = activeTab !== "invitations";
  const railCounts = useMemo<Record<InboxTab, number>>(
    () => ({
      all: counts?.all ?? 0,
      mentions: counts?.mentions ?? 0,
      invitations: invitationCount,
      approvals: counts?.approvals ?? 0,
      system: counts?.system ?? 0,
    }),
    [counts, invitationCount],
  );

  return (
    <Surface
      ref={pageRef}
      aria-labelledby={embedded ? undefined : "inbox-page-title"}
      data-testid="inbox-page"
      className={cn(
        "min-h-0 w-full flex-1 text-foreground",
        embedded ? "flex min-h-0 flex-col" : "overflow-y-auto bg-background",
      )}
    >
      <div
        className={cn(
          "mx-auto w-full",
          embedded
            ? "flex min-h-0 flex-1 flex-col p-4"
            : "max-w-[1200px] px-4 pb-10 pt-5 sm:px-6 sm:pt-7 min-[1080px]:px-8 min-[1080px]:pt-9",
        )}
      >
        <header className="flex shrink-0 flex-wrap items-end justify-between gap-x-6 gap-y-4">
          {embedded ? null : (
            <div className="min-w-0 flex-1 basis-[500px]">
              <p className="text-ui-meta font-semibold uppercase tracking-[0.08em] text-primary">
                {t("notifications.inbox.page.eyebrow")}
              </p>
              <h1
                ref={headingRef}
                id="inbox-page-title"
                tabIndex={-1}
                className="mt-1 text-[26px] font-semibold leading-tight tracking-[-0.025em] focus:outline-none sm:text-[30px]"
              >
                {t("notifications.inbox.title")}
              </h1>
              <p className="mt-1.5 max-w-[70ch] text-ui-body leading-[1.5] text-muted-foreground">
                {t("notifications.inbox.page.description")}
              </p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 max-[560px]:w-full">
            <Button
              type="button"
              variant={unreadOnly ? "secondary" : "outline"}
              aria-pressed={unreadOnly}
              aria-hidden={!showReadActions || undefined}
              disabled={!showReadActions}
              onClick={toggleUnreadOnly}
              data-testid={
                showReadActions ? "inbox-page-unread-only" : undefined
              }
              className={cn(
                "h-9 gap-1.5 max-lg:min-h-11",
                !showReadActions && "invisible",
              )}
            >
              <Mail className="h-4 w-4" aria-hidden="true" />
              {t("notifications.inbox.page.unreadOnly")}
            </Button>
            <Button
              type="button"
              variant="outline"
              aria-hidden={!showReadActions || undefined}
              disabled={!showReadActions || busy || tabUnread === 0}
              onClick={() => void handleMarkAllRead()}
              data-testid={showReadActions ? "inbox-page-mark-all" : undefined}
              className={cn(
                "h-9 gap-1.5 max-lg:min-h-11",
                !showReadActions && "invisible",
              )}
            >
              <Check className="h-4 w-4" aria-hidden="true" />
              {t("notifications.inbox.markAll")}
            </Button>
            {!localTransport && (
              <Button
                asChild
                variant="outline"
                className={cn(
                  "h-9 gap-1.5 max-lg:min-h-11",
                  embedded && "w-9 px-0 max-lg:w-11",
                )}
              >
                <Link
                  to={settingsHref}
                  data-testid="inbox-page-settings"
                  aria-label={
                    embedded
                      ? t("notifications.inbox.page.settings")
                      : undefined
                  }
                  title={
                    embedded
                      ? t("notifications.inbox.page.settings")
                      : undefined
                  }
                >
                  <Settings2 className="h-4 w-4" aria-hidden="true" />
                  <span className={embedded ? "sr-only" : undefined}>
                    {t("notifications.inbox.page.settings")}
                  </span>
                </Link>
              </Button>
            )}
          </div>
        </header>

        <div
          className={cn(
            "grid min-w-0 gap-6",
            embedded
              ? "mt-3 min-h-0 flex-1 grid-rows-[minmax(0,1fr)]"
              : "mt-5 min-[1080px]:mt-7",
            desktopRail &&
              "min-[1080px]:grid-cols-[minmax(0,1fr)_272px] min-[1080px]:items-start",
          )}
        >
          <div
            className={cn(
              "min-w-0 overflow-clip rounded-xl border border-border bg-card shadow-sm",
              embedded && "flex min-h-0 flex-1 flex-col",
            )}
          >
            {invitationFailure ? (
              <RecoveryNotice
                className="m-3 shrink-0"
                kind="warning"
                testId="invitation-recovery"
                title={t("recovery.inviteTitle")}
                detail={t(invitationFailure.message)}
                actions={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setInvitationFailure(null)}
                  >
                    {t("common.close")}
                  </Button>
                }
              />
            ) : null}
            <InboxPanel
              activeTab={activeTab}
              onTabChange={handleTabChange}
              page={page}
              counts={counts}
              loading={loading}
              unavailable={activeTab !== "invitations" && pageError}
              onRetry={() => {
                if (activeTab === "invitations") void loadInvitations();
                else void loadPage(activeTab);
              }}
              onMarkRead={handleMarkRead}
              onMarkUnread={handleMarkUnread}
              onCopyLink={localTransport ? undefined : handleCopyLink}
              onNavigate={() => {}}
              roleOf={roleOf}
              invitations={invitations}
              invitationActions={invitationActions}
              settingsHref={localTransport ? undefined : settingsHref}
              hasMore={activeTab !== "invitations" && page?.nextCursor != null}
              loadingMore={loadingMore}
              onLoadMore={() => void loadMore()}
            />
          </div>

          {desktopRail ? (
            <InboxRail
              counts={railCounts}
              settingsHref={settingsHref}
              onOpenAgents={() => navigate(routes.agents)}
            />
          ) : null}
        </div>
      </div>
    </Surface>
  );
}

function InboxRail({
  counts,
  settingsHref,
  onOpenAgents,
}: {
  counts: Record<InboxTab, number>;
  settingsHref: string;
  onOpenAgents: () => void;
}) {
  const { t } = useI18n();
  const rules: ReadonlyArray<{
    icon: typeof AtSign;
    titleKey: MessageKey;
    bodyKey: MessageKey;
  }> = [
    {
      icon: AtSign,
      titleKey: "notifications.inbox.rail.mentionsTitle",
      bodyKey: "notifications.inbox.rail.mentionsBody",
    },
    {
      icon: Mail,
      titleKey: "notifications.inbox.rail.invitationsTitle",
      bodyKey: "notifications.inbox.rail.invitationsBody",
    },
    {
      icon: ShieldAlert,
      titleKey: "notifications.inbox.rail.approvalsTitle",
      bodyKey: "notifications.inbox.rail.approvalsBody",
    },
  ];

  return (
    <aside
      aria-label={t("notifications.inbox.rail.label")}
      data-testid="inbox-rail"
      className="flex min-w-0 flex-col gap-4"
    >
      <section className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <h2 className="flex items-center gap-2 text-ui-label font-semibold">
          <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
          {t("notifications.inbox.rail.glance")}
        </h2>
        <dl className="mt-3 space-y-1.5" data-testid="inbox-rail-counts">
          {INBOX_TABS.map((tab) => (
            <div
              key={tab}
              className="flex items-center justify-between gap-3 text-ui-label"
            >
              <dt className="text-muted-foreground">
                {t(RAIL_COUNT_KEYS[tab])}
              </dt>
              <dd
                className={cn(
                  "min-w-6 rounded-full px-1.5 text-right font-semibold tabular-nums",
                  tab === "invitations"
                    ? "bg-warning/15 text-(--chip-warning)"
                    : "bg-primary/10 text-(--tab-text)",
                  counts[tab] === 0 && "bg-muted text-muted-foreground",
                )}
              >
                {counts[tab]}
              </dd>
            </div>
          ))}
        </dl>
        <div className="mt-4 border-t border-border/70 pt-3">
          <Link
            to={settingsHref}
            data-testid="inbox-rail-settings"
            className="inline-flex min-h-8 items-center gap-1.5 text-ui-label font-semibold text-(--tab-text) underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
            {t("notifications.inbox.rail.settings")}
          </Link>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <h2 className="text-ui-label font-semibold">
          {t("notifications.inbox.rail.how")}
        </h2>
        <ul className="mt-3 space-y-3">
          {rules.map(({ icon: Icon, titleKey, bodyKey }) => (
            <li key={titleKey} className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-ui-label font-semibold">{t(titleKey)}</p>
                <p className="mt-0.5 text-ui-meta leading-[1.45] text-muted-foreground">
                  {t(bodyKey)}
                </p>
              </div>
            </li>
          ))}
        </ul>
        <button
          type="button"
          onClick={onOpenAgents}
          data-testid="inbox-rail-open-agents"
          className="mt-3 inline-flex min-h-8 items-center text-ui-label font-semibold text-(--tab-text) underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t("notifications.inbox.openAgents")}
        </button>
      </section>
    </aside>
  );
}

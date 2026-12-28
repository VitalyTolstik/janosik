import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type {
  AttentionNotificationCounts,
  BoardInvitationDto,
  UserSseEvent,
} from "@janosik/shared";

import { api, isApiEnabled } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { Button } from "@/components/ui/button";
import { LazyAnimatedIcon } from "@/components/ui/lazy-animated-icon";
import { usePersonalEvents } from "@/hooks/use-personal-events";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { routes } from "@/routes";
import { useBoardActions } from "@/store/BoardContext";
import { localTransport } from "@/utils/transport-readiness";
import { WORKSPACE_SEARCH } from "@/utils/search-params";
import {
  adjustCounts,
  applyInvitationCreated,
  applyInvitationResolved,
} from "@/utils/inbox-live";
import { onInboxSummary } from "@/utils/inbox-summary-events";
import { onInvitationsChanged } from "@/utils/invitations-events";

/**
 * The header bell is the one entrance to the personal inbox (INBOX-12).
 *
 * A click opens `/inbox` in the shared right workspace panel: the same
 * fetch/read/SSE model as the page, not a second compact snapshot. The bell
 * itself only keeps the server badge (unread updates + pending invitations)
 * current, so the count never requires opening the panel. The open page
 * announces its authoritative counts through `inbox-summary-events`, which
 * keeps the badge exact while both surfaces are mounted.
 */

export function NotificationsBell() {
  const { t } = useI18n();
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { refreshBoards } = useBoardActions();
  const params = new URLSearchParams(location.search);
  // `/inbox` owns both feeds while its panel is mounted. The bell keeps only
  // the last summary and resumes its own polling when the panel closes.
  const inboxPageOpen =
    location.pathname === routes.inbox && !params.has("account");
  const inboxListOpen =
    location.pathname === routes.inbox &&
    !params.has("tab") &&
    params.get("unread") !== "1" &&
    !params.has(WORKSPACE_SEARCH) &&
    !params.has("account");
  const inboxPageOpenRef = useRef(inboxPageOpen);
  const focusInboxAfterRoute = useRef(false);
  const [counts, setCounts] = useState<AttentionNotificationCounts | null>(
    null,
  );
  const countsRef = useRef<AttentionNotificationCounts | null>(null);
  const countRequest = useRef(0);
  const countVersion = useRef(0);
  const [invitations, setInvitations] = useState<BoardInvitationDto[] | null>(
    null,
  );
  // null means the open page has not supplied its first invitation snapshot;
  // the bell keeps its own last known count until then.
  const [pageInvitationCount, setPageInvitationCount] = useState<number | null>(
    null,
  );
  // The page's stable summary source identifies one mounted page session.
  const pageSummarySource = useRef<object | null>(null);
  const invitationsRef = useRef<BoardInvitationDto[] | null>(null);
  const invitationRequest = useRef(0);
  const invitationVersion = useRef(0);
  /** Answered invitations; a delayed created frame must not revive them. */
  const resolvedInvitations = useRef(new Set<string>());
  // Stable identity for the cross-surface invitation-change signal.
  const invitationChangeSource = useMemo(() => ({}), []);
  const summarySource = useMemo(() => ({}), []);
  /** Rows this tab already read or counted; delayed frames stay idempotent. */
  const readIds = useRef(new Set<string>());
  const unreadIds = useRef(new Set<string>());
  const loadCountsRef = useRef<() => Promise<void>>(async () => undefined);
  const loadInvitationsRef = useRef<() => Promise<void>>(async () => undefined);

  const loadCounts = useCallback(async () => {
    const request = ++countRequest.current;
    const version = countVersion.current;
    try {
      // The list endpoint is also the count endpoint; one row is enough and
      // the full inbox stays owned by `/inbox`.
      const next = await api.listAttentionNotifications({ limit: 1 });
      if (request !== countRequest.current || version !== countVersion.current)
        return;
      countsRef.current = next.counts;
      setCounts(next.counts);
    } catch {
      // A failed poll keeps the last authoritative badge visible.
    }
  }, []);

  const loadInvitations = useCallback(async () => {
    if (localTransport) return;
    const request = ++invitationRequest.current;
    const version = invitationVersion.current;
    try {
      const next = await api.listInvitations();
      if (request !== invitationRequest.current) return;
      if (version !== invitationVersion.current) {
        // A personal event changed the list while this snapshot was in
        // flight; re-read once from the version that includes it.
        if (request === invitationRequest.current) {
          window.setTimeout(() => {
            if (request === invitationRequest.current) {
              void loadInvitationsRef.current();
            }
          }, 250);
        }
        return;
      }
      const visible = next.filter(
        (row) => !resolvedInvitations.current.has(row.id),
      );
      invitationsRef.current = visible;
      setInvitations(visible);
    } catch {
      // A failed poll keeps the last invitations visible.
    }
  }, []);

  useEffect(() => {
    loadCountsRef.current = loadCounts;
  }, [loadCounts]);
  useEffect(() => {
    loadInvitationsRef.current = loadInvitations;
  }, [loadInvitations]);
  useEffect(() => {
    countsRef.current = counts;
  }, [counts]);
  useEffect(() => {
    invitationsRef.current = invitations;
  }, [invitations]);
  useEffect(() => {
    inboxPageOpenRef.current = inboxPageOpen;
  }, [inboxPageOpen]);

  const refresh = useCallback(() => {
    void loadCounts();
    void loadInvitations();
  }, [loadCounts, loadInvitations]);

  useEffect(() => {
    if (!isApiEnabled() || user === null) return;
    return onInvitationsChanged(invitationChangeSource, (removedId) => {
      if (removedId !== undefined) {
        setInvitations(
          (current) =>
            current?.filter((row) => row.id !== removedId) ?? current,
        );
      }
      // The page refetches its own invitation snapshot; a second request from
      // the bell would only duplicate it.
      if (!inboxPageOpenRef.current) void loadInvitations();
    });
  }, [invitationChangeSource, loadInvitations, user]);

  // The open page owns rows and optimistic read state; its server-backed
  // counts are authoritative for the badge while both surfaces are mounted.
  useEffect(() => {
    if (!isApiEnabled() || user === null) return;
    return onInboxSummary(
      summarySource,
      (next, nextInvitationCount, nextSummarySource) => {
        countVersion.current += 1;
        const newPageSession = pageSummarySource.current !== nextSummarySource;
        pageSummarySource.current = nextSummarySource;
        if (newPageSession) {
          // A page opened through a link/Back does not pass through the bell
          // handler; invalidate the old page snapshot as soon as the new
          // session announces itself.
          setPageInvitationCount(null);
        }
        if (next !== null) {
          countsRef.current = next;
          setCounts(next);
        }
        // A null invitation component means the page feed is loading/failed.
        // Keep the last known badge rather than replacing it with zero.
        if (nextInvitationCount !== null)
          setPageInvitationCount(nextInvitationCount);
      },
    );
  }, [summarySource, user]);

  /**
   * One personal frame updates the badge without a full snapshot. The stream
   * is shared with `/inbox`, so the page hears the same frame independently.
   */
  const handlePersonalEvent = useCallback(
    (event: UserSseEvent) => {
      switch (event.type) {
        case "notification.created": {
          if (readIds.current.has(event.item.id)) break;
          if (event.item.readAt !== null) break;
          if (unreadIds.current.has(event.item.id)) break;
          unreadIds.current.add(event.item.id);
          countVersion.current += 1;
          const current = countsRef.current;
          if (current === null) {
            void loadCountsRef.current();
            break;
          }
          const next = adjustCounts(current, event.item.category, 1);
          countsRef.current = next;
          setCounts(next);
          break;
        }
        case "notification.read":
        case "notification.unread": {
          if (event.type === "notification.read") {
            readIds.current.add(event.id);
            unreadIds.current.delete(event.id);
          } else {
            readIds.current.delete(event.id);
            unreadIds.current.add(event.id);
          }
          countVersion.current += 1;
          const current = countsRef.current;
          if (current === null) {
            void loadCountsRef.current();
            break;
          }
          // `unreadCount` is the authoritative global total. The category
          // split is not in this frame; the next poll or the open page's
          // summary restores it, and the bell badge only renders `all`.
          const next = {
            ...current,
            all: Math.max(0, event.unreadCount),
          };
          countsRef.current = next;
          setCounts(next);
          break;
        }
        case "notification.read_all": {
          countVersion.current += 1;
          countsRef.current = event.counts;
          setCounts(event.counts);
          if (event.category === "all") unreadIds.current.clear();
          break;
        }
        case "invitation.created": {
          invitationVersion.current += 1;
          if (resolvedInvitations.current.has(event.invitation.id)) break;
          if (invitationsRef.current === null) {
            if (!inboxPageOpenRef.current) void loadInvitations();
            break;
          }
          const next = applyInvitationCreated(
            invitationsRef.current,
            event.invitation,
          );
          invitationsRef.current = next;
          setInvitations(next);
          break;
        }
        case "invitation.resolved": {
          invitationVersion.current += 1;
          resolvedInvitations.current.add(event.id);
          const next = applyInvitationResolved(
            invitationsRef.current,
            event.id,
          );
          invitationsRef.current = next;
          setInvitations(next);
          if (event.resolution === "accepted") void refreshBoards();
          break;
        }
        case "keepalive":
          break;
      }
    },
    [loadInvitations, refreshBoards],
  );

  usePersonalEvents(
    handlePersonalEvent,
    inboxPageOpen ? undefined : refresh,
    isApiEnabled() && user !== null,
  );

  useEffect(() => {
    if (!isApiEnabled() || user === null || inboxPageOpen) return;
    refresh();
    // The local stream always refreshes on resume, including a tray reveal.
    if (localTransport) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    // No replay cursor on the personal stream: the low-frequency poll heals
    // a frame missed while the tab was hidden or offline.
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
  }, [inboxPageOpen, refresh, user]);

  const focusInboxHeading = useCallback(() => {
    const panel = document.querySelector<HTMLElement>(
      '[data-testid="inbox-workspace-panel"]',
    );
    if (!panel || panel.closest('[hidden], [inert], [aria-hidden="true"]'))
      return false;
    const heading = panel.querySelector<HTMLElement>("h2");
    (heading ?? panel).focus({
      preventScroll: true,
    });
    return true;
  }, []);

  // A tab reset is a route update. Let the InboxPage tab effect settle, then
  // move focus from the bell to the panel heading after the new paint.
  useEffect(() => {
    if (!inboxListOpen || !focusInboxAfterRoute.current) return;
    focusInboxAfterRoute.current = false;
    const frame = window.requestAnimationFrame(focusInboxHeading);
    return () => window.cancelAnimationFrame(frame);
  }, [focusInboxHeading, inboxListOpen]);

  if (!isApiEnabled() || user === null) return null;

  const invitationCount =
    inboxPageOpen && pageInvitationCount !== null
      ? pageInvitationCount
      : (invitations?.length ?? 0);
  const unreadUpdates = counts?.all ?? 0;
  const count = invitationCount + unreadUpdates;
  const badge = String(count);
  const updates = t("notifications.inbox.unreadUpdates", {
    count: unreadUpdates,
  });
  const summary = localTransport
    ? updates
    : `${updates} · ${t("notifications.inbox.invitations", {
        count: invitationCount,
      })}`;
  const onInbox = location.pathname === routes.inbox;

  const openInbox = () => {
    if (inboxListOpen && focusInboxHeading()) return;
    // A bell press always lands on the full All tab. The workspace navigation
    // keeps the current board context and filters outside the panel route.
    focusInboxAfterRoute.current = true;
    // Entering from outside the page starts a fresh summary session. While it
    // loads, fall back to the bell's own last known invitation list.
    if (!inboxPageOpen) setPageInvitationCount(null);
    navigate(routes.inbox, { replace: onInbox });
  };

  return (
    <Button
      variant="ghost"
      size="icon"
      aria-current={onInbox ? "page" : undefined}
      aria-label={
        count > 0
          ? t("notifications.ariaNew", { count, summary })
          : t("notifications.inbox.title")
      }
      data-testid="notifications-bell"
      data-workspace-keep-open=""
      onClick={openInbox}
      className={cn(
        "relative max-lg:h-11 max-lg:w-11 max-lg:min-w-11 max-lg:shrink-0 lg:h-8 lg:w-8 lg:min-w-8",
        onInbox
          ? "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
          : count > 0
            ? "text-primary hover:text-primary"
            : "text-muted-foreground hover:text-foreground",
      )}
    >
      <LazyAnimatedIcon name="bell" size={16} />
      {count > 0 ? (
        <span
          aria-hidden="true"
          data-testid="notifications-badge"
          className="pointer-events-none absolute -right-0.5 -top-0.5 flex h-[1.125rem] min-w-[1.125rem] items-center justify-center rounded-full bg-action-danger px-1 text-ui-meta font-semibold leading-none text-white"
        >
          {badge}
        </span>
      ) : null}
    </Button>
  );
}

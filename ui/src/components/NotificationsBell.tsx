import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMediaQuery } from "@/hooks/use-media-query";
import type {
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationPage,
  BoardInvitationDto,
  UserSseEvent,
} from "@janosik/shared";

import { api, ApiError, isApiEnabled } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { InboxPanel } from "@/components/notifications/InboxPanel";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { LazyAnimatedIcon } from "@/components/ui/lazy-animated-icon";
import { usePersonalEvents } from "@/hooks/use-personal-events";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { routes } from "@/routes";
import { useBoardActions } from "@/store/BoardContext";
import {
  applyInvitationCreated,
  applyInvitationResolved,
  applyNotificationCreated,
  applyNotificationRead,
  applyNotificationReadAll,
  matchesFilter,
  tabAsFilter,
} from "@/utils/inbox-live";
import type { InboxTab } from "@/utils/inbox-tab";
import {
  announceInvitationsChanged,
  onInvitationsChanged,
} from "@/utils/invitations-events";

/**
 * The header bell is a preview of the personal inbox (INBOX-03). Desktop
 * opens a compact panel; phone/tablet opens the same panel as a bottom sheet.
 * The shared InboxPanel owns tabs/grouping/rows so `/inbox` (INBOX-04) can
 * reuse it without forking markup.
 */

type Translate = ReturnType<typeof useI18n>["t"];

function invitationError(error: unknown, t: Translate): string {
  if (error instanceof ApiError) {
    if (error.offline) return t("notifications.errors.offline");
    if (error.status === 409) return t("notifications.errors.expired");
    if (error.status === 404) return t("notifications.errors.gone");
  }
  return t("notifications.errors.generic");
}

function decrementCategory(
  counts: AttentionNotificationCounts | null,
  category: AttentionNotificationDto["category"],
): AttentionNotificationCounts | null {
  if (counts === null) return null;
  const key =
    category === "mention"
      ? "mentions"
      : category === "approval"
        ? "approvals"
        : "system";
  return {
    ...counts,
    all: Math.max(0, counts.all - 1),
    [key]: Math.max(0, counts[key] - 1),
  };
}

export function NotificationsBell() {
  const { t } = useI18n();
  const { user } = useAuth();
  const navigate = useNavigate();
  const { roleOf, refreshBoards } = useBoardActions();
  const toast = useToast();
  const mobile = useMediaQuery("(max-width: 1023px)");
  const [invitations, setInvitations] = useState<BoardInvitationDto[] | null>(
    null,
  );
  const invitationsRef = useRef<BoardInvitationDto[] | null>(null);
  const [invitationsError, setInvitationsError] = useState(false);
  const [invitationBusyId, setInvitationBusyId] = useState<string | null>(null);
  const invitationRequest = useRef(0);
  const invitationVersion = useRef(0);
  /** Answered invitations; a delayed created frame must not revive them. */
  const resolvedInvitations = useRef(new Set<string>());
  // Stable identity for the cross-surface invitation-change signal.
  const invitationChangeSource = useMemo(() => ({}), []);
  const [page, setPage] = useState<AttentionNotificationPage | null>(null);
  const [counts, setCounts] = useState<AttentionNotificationCounts | null>(
    null,
  );
  const pageRef = useRef<AttentionNotificationPage | null>(null);
  const countsRef = useRef<AttentionNotificationCounts | null>(null);
  /** Rows this tab already marked read; a delayed duplicate must not revive them. */
  const readIds = useRef(new Set<string>());
  const [pageError, setPageError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<InboxTab>("all");
  const activeTabRef = useRef<InboxTab>("all");
  const pageRequest = useRef(0);
  const pageVersion = useRef(0);
  const loadPageRef = useRef<(tab: InboxTab, soft?: boolean) => Promise<void>>(
    async () => undefined,
  );
  const loadInvitationsRef = useRef<() => Promise<void>>(async () => undefined);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const bellRef = useRef<HTMLButtonElement>(null);
  const [sideOffset, setSideOffset] = useState(12);

  const loadInvitations = useCallback(async () => {
    const request = ++invitationRequest.current;
    const version = invitationVersion.current;
    try {
      const next = await api.listInvitations();
      if (request !== invitationRequest.current) return;
      if (version !== invitationVersion.current) {
        // A personal event changed the list while this snapshot was in
        // flight; the next refresh (or this retry) must start from the
        // version that includes it.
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
      // A failed poll keeps the last invitations visible.
      if (request === invitationRequest.current) setInvitationsError(true);
    }
  }, []);

  useEffect(() => {
    if (!isApiEnabled() || user === null) return;
    return onInvitationsChanged(invitationChangeSource, (removedId) => {
      if (removedId !== undefined) {
        setInvitations(
          (current) =>
            current?.filter((row) => row.id !== removedId) ?? current,
        );
      }
      void loadInvitations();
    });
  }, [invitationChangeSource, loadInvitations, user]);

  const loadPage = useCallback(async (tab: InboxTab, soft = false) => {
    const request = ++pageRequest.current;
    const version = pageVersion.current;
    if (!soft) setLoading(true);
    setPageError(false);
    try {
      const next = await api.listAttentionNotifications({
        category: tab === "all" || tab === "invitations" ? undefined : tab,
        unreadOnly: true,
        limit: 20,
      });
      // A response for a tab the user already left must not repaint the new
      // tab with the old category's rows or counts.
      if (request !== pageRequest.current || activeTabRef.current !== tab) {
        return;
      }
      if (version !== pageVersion.current) {
        // A personal event landed while this snapshot was in flight. Discard
        // it and re-read once instead of letting the stale list overwrite
        // the row/count the stream just applied.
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
    } catch {
      if (request === pageRequest.current && activeTabRef.current === tab) {
        setPageError(true);
      }
    } finally {
      if (request === pageRequest.current && activeTabRef.current === tab) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    loadPageRef.current = loadPage;
  }, [loadPage]);
  useEffect(() => {
    loadInvitationsRef.current = loadInvitations;
  }, [loadInvitations]);

  useEffect(() => {
    pageRef.current = page;
  }, [page]);
  useEffect(() => {
    countsRef.current = counts;
  }, [counts]);
  useEffect(() => {
    invitationsRef.current = invitations;
  }, [invitations]);

  const refresh = useCallback(() => {
    void loadInvitations();
    void loadPage(activeTabRef.current, true);
  }, [loadInvitations, loadPage]);

  /**
   * INBOX-09: apply one personal frame without a reload. Every branch bumps
   * the snapshot version first, so a list request that started before this
   * frame is discarded instead of overwriting it. Duplicate frames are
   * no-ops: created rows are keyed by id and a read frame only decrements a
   * still-unread row.
   */
  const handlePersonalEvent = useCallback(
    (event: UserSseEvent) => {
      switch (event.type) {
        case "notification.created": {
          pageVersion.current += 1;
          const current = pageRef.current;
          if (current !== null) {
            const item = readIds.current.has(event.item.id)
              ? { ...event.item, readAt: event.item.readAt ?? Date.now() }
              : event.item;
            const result = applyNotificationCreated(
              current,
              countsRef.current,
              item,
              tabAsFilter(activeTabRef.current),
              true,
              20,
            );
            pageRef.current = result.page;
            countsRef.current = result.counts;
            setPage(result.page);
            if (result.counts !== null) setCounts(result.counts);
          } else {
            // No snapshot yet (initial load/error): read it instead of
            // dropping the frame on the floor.
            void loadPage(activeTabRef.current, true);
          }
          break;
        }
        case "notification.read": {
          pageVersion.current += 1;
          readIds.current.add(event.id);
          const current = pageRef.current;
          if (current === null) break;
          const result = applyNotificationRead(
            current,
            countsRef.current,
            event.id,
            event.unreadCount,
            true,
            activeTabRef.current,
          );
          pageRef.current = result.page;
          countsRef.current = result.counts;
          setPage(result.page);
          if (result.counts !== null) setCounts(result.counts);
          // An unseen row (already evicted or outside this tab's page) means
          // the per-category badge needs a wider snapshot than one frame.
          if (!result.found) void loadPage(activeTabRef.current, true);
          break;
        }
        case "notification.read_all": {
          pageVersion.current += 1;
          const current = pageRef.current;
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
            true,
            activeTabRef.current,
          );
          pageRef.current = result.page;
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
    [loadInvitations, loadPage, refreshBoards],
  );

  usePersonalEvents(
    handlePersonalEvent,
    refresh,
    isApiEnabled() && user !== null,
  );

  /**
   * The phone board header stacks two rows, so the bell in the first row sits
   * ~50 px above the header's bottom edge. Measure both boxes instead of
   * hard-coding one offset: the popover must clear the header on every layout.
   * The bottom sheet does not use this anchor.
   */
  const updateSideOffset = useCallback(() => {
    const trigger = bellRef.current;
    const header = trigger?.closest("header");
    if (!trigger || !header) {
      setSideOffset(12);
      return;
    }
    const triggerRect = trigger.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    setSideOffset(
      Math.max(12, Math.ceil(headerRect.bottom - triggerRect.bottom + 6)),
    );
  }, []);

  useEffect(() => {
    if (!open || mobile) return;
    updateSideOffset();
    window.addEventListener("resize", updateSideOffset);
    return () => window.removeEventListener("resize", updateSideOffset);
  }, [open, mobile, updateSideOffset]);

  useEffect(() => {
    if (!isApiEnabled() || user === null) return;
    const refresh = () => {
      void loadInvitations();
      void loadPage(activeTab, true);
    };
    refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    // There is no per-user SSE channel yet: a low-frequency poll keeps a
    // long-lived tab from hiding a mention/invitation until focus changes.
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
  }, [activeTab, loadInvitations, loadPage, user]);

  if (!isApiEnabled() || user === null) return null;

  const invitationCount = invitations?.length ?? 0;
  const unreadUpdates = counts?.all ?? 0;
  const count = invitationCount + unreadUpdates;
  const badge = String(count);
  const summary = `${t("notifications.inbox.unreadUpdates", { count: unreadUpdates })} · ${t(
    "notifications.inbox.invitations",
    { count: invitationCount },
  )}`;

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    if (activeTab !== "all") {
      activeTabRef.current = "all";
      setActiveTab("all");
      setPage(null);
      void loadPage("all");
    } else {
      void loadPage("all", true);
    }
    void loadInvitations();
  };

  const handleTabChange = (tab: InboxTab) => {
    activeTabRef.current = tab;
    setActiveTab(tab);
    if (tab === "invitations") return;
    setPage(null);
    void loadPage(tab);
  };

  const handleMarkRead = (item: AttentionNotificationDto) => {
    if (item.readAt !== null) return;
    // Invalidate an in-flight refresh before the optimistic update; the next
    // list response reconciles the authoritative state.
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
    setCounts((current) => decrementCategory(current, item.category));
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
      .finally(() => {
        void loadPage(activeTab, true);
      });
  };

  const handleMarkAllRead = async () => {
    if (activeTab === "invitations") return;
    setBusy(true);
    try {
      await api.markAllAttentionRead({
        category: activeTab === "all" ? "all" : activeTab,
      });
      pageVersion.current += 1;
    } catch {
      toast.error(t("notifications.inbox.markAllError"));
    } finally {
      setBusy(false);
      void loadPage(activeTab, true);
    }
  };

  const handleAccept = async (invitation: BoardInvitationDto) => {
    setInvitationBusyId(invitation.id);
    try {
      await api.acceptInvitation(invitation.id);
      // Drop the decision immediately: on a phone the sheet closes before the
      // refetch lands, and the badge must not keep counting an answered card.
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
      setOpen(false);
      await loadInvitations();
      await refreshBoards();
      void loadPage(activeTab, true);
    } catch (error) {
      toast.error(invitationError(error, t));
      await loadInvitations();
    } finally {
      setInvitationBusyId(null);
    }
  };

  const handleDecline = async (invitation: BoardInvitationDto) => {
    setInvitationBusyId(invitation.id);
    try {
      await api.declineInvitation(invitation.id);
      invitationVersion.current += 1;
      resolvedInvitations.current.add(invitation.id);
      setInvitations(
        (current) =>
          current?.filter((row) => row.id !== invitation.id) ?? current,
      );
      announceInvitationsChanged(invitationChangeSource, invitation.id);
      toast.info(t("notifications.declined", { title: invitation.boardTitle }));
      await loadInvitations();
      void loadPage(activeTab, true);
    } catch (error) {
      toast.error(invitationError(error, t));
      await loadInvitations();
    } finally {
      setInvitationBusyId(null);
    }
  };

  const trigger = (
    <Button
      ref={bellRef}
      variant="ghost"
      size="icon"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={
        count > 0
          ? t("notifications.ariaNew", { count, summary })
          : t("notifications.inbox.title")
      }
      data-testid="notifications-bell"
      className={cn(
        "relative max-lg:h-11 max-lg:w-11 max-lg:min-w-11 max-lg:shrink-0 lg:h-8 lg:w-8 lg:min-w-8",
        count > 0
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

  const panel = (
    <InboxPanel
      mode="bell"
      sheet={mobile}
      activeTab={activeTab}
      onTabChange={handleTabChange}
      page={page}
      counts={counts}
      loading={loading}
      // Invitations have their own feed/error. A failed notification fetch
      // must not paint an inbox error (or a dead retry) on their tab.
      unavailable={activeTab === "invitations" ? false : pageError}
      onRetry={() => {
        if (activeTab === "invitations") void loadInvitations();
        else void loadPage(activeTab);
      }}
      busy={busy}
      onMarkRead={handleMarkRead}
      onMarkAllRead={() => void handleMarkAllRead()}
      onNavigate={() => setOpen(false)}
      onClose={() => setOpen(false)}
      roleOf={roleOf}
      invitations={invitations}
      invitationActions={{
        busyId: invitationBusyId,
        unavailable: invitationsError,
        onAccept: (invitation) => void handleAccept(invitation),
        onDecline: (invitation) => void handleDecline(invitation),
        onRetry: () => void loadInvitations(),
      }}
      onOpenInbox={() => {
        setOpen(false);
        navigate(routes.inbox);
      }}
    />
  );

  if (mobile) {
    return (
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogTrigger asChild>{trigger}</DialogTrigger>
        <DialogContent
          hideClose
          aria-modal="true"
          aria-describedby={undefined}
          data-testid="invitations-panel"
          aria-label={t("notifications.inbox.title")}
          className="fixed inset-x-0 bottom-0 top-auto m-0 flex max-h-[92dvh] w-full max-w-none flex-col gap-0 rounded-t-2xl border-t p-0 pb-0 data-[state=open]:slide-in-from-bottom-4 sm:mx-auto sm:max-w-[560px]"
        >
          {panel}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={sideOffset}
        collisionPadding={8}
        aria-label={t("notifications.inbox.title")}
        data-testid="invitations-panel"
        className="flex max-h-[min(820px,var(--radix-popover-content-available-height))] w-[456px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-xl border bg-popover/95 p-0 shadow-xl backdrop-blur-md"
      >
        {panel}
      </PopoverContent>
    </Popover>
  );
}

import type {
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationPage,
  BoardInvitationDto,
  NotificationCategoryFilter,
} from "@janosik/shared";
import type { InboxTab } from "@/utils/inbox-tab";

/**
 * Pure state transitions for personal SSE frames (INBOX-09). Both the header
 * bell and `/inbox` keep their own snapshot, so the same event must produce
 * the same row/count result in both. Duplicate frames are idempotent: a row
 * is keyed by id, a read frame never decrements a row twice, and read-all
 * replaces counts with the server's authoritative totals.
 */

export type CountKey = "mentions" | "approvals" | "system";

export function countKey(
  category: AttentionNotificationDto["category"],
): CountKey {
  return category === "mention"
    ? "mentions"
    : category === "approval"
      ? "approvals"
      : "system";
}

export function adjustCounts(
  counts: AttentionNotificationCounts,
  category: AttentionNotificationDto["category"],
  delta: 1 | -1,
): AttentionNotificationCounts {
  const key = countKey(category);
  return {
    ...counts,
    all: Math.max(0, counts.all + delta),
    [key]: Math.max(0, counts[key] + delta),
  };
}

export function matchesFilter(
  filter: NotificationCategoryFilter,
  category: AttentionNotificationDto["category"],
): boolean {
  if (filter === "all") return true;
  if (filter === "mentions") return category === "mention";
  if (filter === "approvals") return category === "approval";
  return category === "system";
}

export function tabAsFilter(tab: InboxTab): NotificationCategoryFilter {
  if (tab === "mentions") return "mentions";
  if (tab === "approvals") return "approvals";
  if (tab === "system") return "system";
  return "all";
}

export function unreadForFilter(
  counts: AttentionNotificationCounts,
  tab: InboxTab,
): number {
  if (tab === "invitations") return 0;
  const filter = tabAsFilter(tab);
  return filter === "all" ? counts.all : counts[countKeyOfFilter(filter)];
}

function countKeyOfFilter(filter: NotificationCategoryFilter): CountKey {
  return filter === "mentions"
    ? "mentions"
    : filter === "approvals"
      ? "approvals"
      : "system";
}

/**
 * Add or replace one created notification. A locally-read row keeps its read
 * timestamp if a delayed duplicate still says `readAt: null`; that is the
 * stale-overwrite guard for "mark read" racing the stream or a poll.
 */
export function applyNotificationCreated(
  page: AttentionNotificationPage,
  counts: AttentionNotificationCounts | null,
  item: AttentionNotificationDto,
  filter: NotificationCategoryFilter,
  unreadOnly: boolean,
  limit: number,
): {
  page: AttentionNotificationPage;
  counts: AttentionNotificationCounts | null;
} {
  const index = page.items.findIndex((row) => row.id === item.id);
  if (index !== -1) {
    const existing = page.items[index]!;
    const merged =
      existing.readAt !== null && item.readAt === null
        ? { ...item, readAt: existing.readAt }
        : item;
    if (unreadOnly && merged.readAt !== null) {
      return {
        page: {
          ...page,
          items: page.items.filter((row) => row.id !== item.id),
        },
        counts,
      };
    }
    const items = [...page.items];
    items[index] = merged;
    return { page: { ...page, items }, counts };
  }

  const unread = item.readAt === null;
  const nextCounts =
    unread && counts !== null ? adjustCounts(counts, item.category, 1) : counts;
  const visible =
    matchesFilter(filter, item.category) && (!unreadOnly || unread);
  if (!visible) {
    return { page, counts: nextCounts };
  }
  const items = [item, ...page.items]
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, limit);
  return {
    page: {
      ...page,
      items,
      unreadCount: unread ? page.unreadCount + 1 : page.unreadCount,
      ...(nextCounts === null ? {} : { counts: nextCounts }),
    },
    counts: nextCounts,
  };
}

/**
 * Apply another tab's single read. `unreadCount` is the recipient's global
 * total, so `counts.all` follows the server instead of racing a second
 * decrement. The per-category count moves only when this tab still has the
 * row unread; `found: false` lets the caller reconcile an unseen row with a
 * soft refetch.
 */
export function applyNotificationRead(
  page: AttentionNotificationPage,
  counts: AttentionNotificationCounts | null,
  id: string,
  unreadCount: number,
  unreadOnly: boolean,
  tab: InboxTab,
): {
  page: AttentionNotificationPage;
  counts: AttentionNotificationCounts | null;
  found: boolean;
} {
  const index = page.items.findIndex((row) => row.id === id);
  if (index === -1) {
    const nextCounts =
      counts === null ? null : { ...counts, all: Math.max(0, unreadCount) };
    return {
      page: nextCounts === null ? page : { ...page, counts: nextCounts },
      counts: nextCounts,
      found: false,
    };
  }
  const row = page.items[index]!;
  const wasUnread = row.readAt === null;
  let items = page.items;
  if (wasUnread) {
    const readAt = Date.now();
    items = page.items
      .map((entry) => (entry.id === id ? { ...entry, readAt } : entry))
      .filter((entry) => !unreadOnly || entry.readAt === null);
  } else if (unreadOnly) {
    items = page.items.filter((entry) => entry.id !== id);
  }
  let nextCounts = counts;
  if (counts !== null) {
    if (wasUnread) {
      const adjusted = adjustCounts(counts, row.category, -1);
      // `unreadCount` already reflects this read server-side; only the
      // category moves locally.
      nextCounts = { ...adjusted, all: Math.max(0, unreadCount) };
    } else {
      nextCounts = { ...counts, all: Math.max(0, unreadCount) };
    }
  }
  return {
    page: {
      ...page,
      items,
      unreadCount: unreadForFilter(nextCounts ?? page.counts, tab),
      ...(nextCounts === null ? {} : { counts: nextCounts }),
    },
    counts: nextCounts,
    found: true,
  };
}

/** Apply another tab's read-all: counts are authoritative, rows follow it. */
export function applyNotificationReadAll(
  page: AttentionNotificationPage,
  serverCounts: AttentionNotificationCounts,
  category: NotificationCategoryFilter,
  unreadOnly: boolean,
  tab: InboxTab,
): { page: AttentionNotificationPage; counts: AttentionNotificationCounts } {
  const readAt = Date.now();
  const items = page.items
    .map((row) =>
      matchesFilter(category, row.category) && row.readAt === null
        ? { ...row, readAt }
        : row,
    )
    .filter((row) => !unreadOnly || row.readAt === null);
  return {
    page: {
      ...page,
      items,
      unreadCount: unreadForFilter(serverCounts, tab),
      counts: serverCounts,
    },
    counts: serverCounts,
  };
}

export function applyInvitationCreated(
  list: BoardInvitationDto[] | null,
  invitation: BoardInvitationDto,
): BoardInvitationDto[] | null {
  if (list === null) return null;
  const index = list.findIndex((row) => row.id === invitation.id);
  if (index === -1) return [invitation, ...list];
  const next = [...list];
  next[index] = invitation;
  return next;
}

export function applyInvitationResolved(
  list: BoardInvitationDto[] | null,
  id: string,
): BoardInvitationDto[] | null {
  if (list === null) return null;
  return list.filter((row) => row.id !== id);
}

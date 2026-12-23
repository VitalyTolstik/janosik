import type { AttentionNotificationCounts } from "@janosik/shared";

/**
 * Cross-surface signal for the personal inbox badge (INBOX-12).
 *
 * `/inbox` owns the row snapshot and applies optimistic read state plus live
 * frames; the header bell must show the same server count without keeping a
 * second list. The page announces each authoritative snapshot here, and the
 * bell applies it without refetching. `null` means that component is not
 * available yet (loading/failure); the bell keeps its last known value for it.
 * The source check lets a surface ignore its own announcement.
 */
export interface InboxSummaryChange {
  source: object;
  counts: AttentionNotificationCounts | null;
  invitationCount: number | null;
}

type InboxSummaryListener = (change: InboxSummaryChange) => void;

const listeners = new Set<InboxSummaryListener>();

// A local read can commit after navigation unmounts the inbox. Ask the
// current owner of the list or badge to reconcile the committed state.
const refreshListeners = new Set<() => void>();
export function onInboxRefresh(listener: () => void): () => void {
  refreshListeners.add(listener);
  return () => {
    refreshListeners.delete(listener);
  };
}
export function requestInboxRefresh(): void {
  for (const refresh of refreshListeners) refresh();
}

/**
 * The page can mount and announce before the bell's auth-gated subscription
 * exists (CI/full-suite timing). Keep the last snapshot so a late subscriber
 * can adopt it immediately instead of waiting for the next poll.
 */
let latest: InboxSummaryChange | null = null;

export function announceInboxSummary(
  source: object,
  counts: AttentionNotificationCounts | null,
  invitationCount: number | null,
): void {
  const change: InboxSummaryChange = { source, counts, invitationCount };
  latest = change;
  for (const listener of [...listeners]) listener(change);
}

/** Test/reset hook for an authenticated surface tree being torn down. */
export function resetInboxSummary(): void {
  latest = null;
}

export function onInboxSummary(
  source: object,
  listener: (
    counts: AttentionNotificationCounts | null,
    invitationCount: number | null,
    summarySource: object,
  ) => void,
): () => void {
  const wrapped: InboxSummaryListener = (change) => {
    if (change.source !== source)
      listener(change.counts, change.invitationCount, change.source);
  };
  listeners.add(wrapped);
  if (latest !== null && latest.source !== source) {
    listener(latest.counts, latest.invitationCount, latest.source);
  }
  return () => {
    listeners.delete(wrapped);
  };
}

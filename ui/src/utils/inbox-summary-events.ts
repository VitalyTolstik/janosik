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

export function announceInboxSummary(
  source: object,
  counts: AttentionNotificationCounts | null,
  invitationCount: number | null,
): void {
  const change: InboxSummaryChange = { source, counts, invitationCount };
  for (const listener of [...listeners]) listener(change);
}

export function onInboxSummary(
  source: object,
  listener: (
    counts: AttentionNotificationCounts | null,
    invitationCount: number | null,
  ) => void,
): () => void {
  const wrapped: InboxSummaryListener = (change) => {
    if (change.source !== source)
      listener(change.counts, change.invitationCount);
  };
  listeners.add(wrapped);
  return () => {
    listeners.delete(wrapped);
  };
}

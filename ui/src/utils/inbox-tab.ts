/**
 * Shared `/inbox` tab vocabulary (INBOX-04).
 *
 * Kept out of the component modules so the bell, the page and the URL parser
 * can share one list without making Fast Refresh treat a component file as a
 * mixed module. The route's `?tab=` values are exactly these ids.
 */
export type InboxTab =
  "all" | "mentions" | "invitations" | "approvals" | "system";

export const INBOX_TABS = [
  "all",
  "mentions",
  "invitations",
  "approvals",
  "system",
] as const satisfies readonly InboxTab[];

export function isInboxTab(value: string | null): value is InboxTab {
  return value !== null && (INBOX_TABS as readonly string[]).includes(value);
}

/** Unknown or missing `?tab=` falls back to All; the page canonicalizes it. */
export function inboxTabFromSearch(search: string): InboxTab {
  const value = new URLSearchParams(search).get("tab");
  return isInboxTab(value) ? value : "all";
}

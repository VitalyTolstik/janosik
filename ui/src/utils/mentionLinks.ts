import type { MouseEvent as ReactMouseEvent } from "react";
import { isMentionHref, mentionIdFromHref } from "@janosik/shared";

/** The anchor a click landed on, if the event target is inside one. */
function clickedAnchor(event: ReactMouseEvent): HTMLAnchorElement | null {
  const target = event.target instanceof Element ? event.target : null;
  return target?.closest("a") ?? null;
}

/**
 * One interception point for every description/comment viewer.
 *
 * A mention is an internal profile link, never a navigation target. The
 * reserved `.invalid` address is swallowed before the browser can act on it,
 * including malformed lookalikes (query/hash/traversal) that never open a
 * profile. Returns true when the click belonged to the mention family, so the
 * caller can skip its other anchor handling.
 */
export function handleMentionLinkClick(
  event: ReactMouseEvent,
  openProfile: (userId: string) => void,
): boolean {
  const href = clickedAnchor(event)?.getAttribute("href");
  if (!isMentionHref(href)) return false;
  event.preventDefault();
  event.stopPropagation();
  const userId = mentionIdFromHref(href);
  if (userId !== null) openProfile(userId);
  return true;
}

/**
 * Middle-click/auxclick must not open a new tab on the reserved mention URL.
 * The result is intentionally ignored: an ordinary link keeps its browser
 * behaviour.
 */
export function handleMentionLinkAuxClick(event: ReactMouseEvent): boolean {
  const href = clickedAnchor(event)?.getAttribute("href");
  if (!isMentionHref(href)) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

import type { MouseEvent } from "react";

import { isSameCardIssueKey, type Board, type Card } from "@janosik/shared";

import { appPath, appShareUrl } from "./app-path";
import { markdownLink } from "./clipboard";

export const CARD_KEY_PARAM = "cardKey";

/**
 * Middle-click / modifier-click card opening (the browser affordances the
 * board surfaces lacked): every card-like element on the board, calendar
 * and table used to be a `<button>` with JS navigation, so a wheel click
 * had nothing to open — there was no URL behind the element.
 *
 * The helper turns such elements into real link targets:
 * - `cardHref(boardId, cardId)` builds the deep link (`/board/:id?card=…`)
 *   — mounting the board opens the card dialog all by itself;
 * - `isModifiedClick` / `shouldOpenInNewTab` let the plain left click stay
 *   an SPA transition while middle-click and Cmd/Ctrl+click hand the href
 *   to the browser (new tab / new window);
 * - `openCardInNewTab` is the `onAuxClick` fallback for middle-clicks on
 *   elements that are not anchors (buttons, chips, table rows) — for real
 *   `<a href>` the browser handles it natively.
 *
 * A `window.open(..., "_blank", "noopener")` inside `auxclick` counts as a
 * user activation in every evergreen browser, so no popup blocker trip.
 */

/**
 * Own-property card lookup: ids come from `?card=` in the URL, and a bare
 * `cards[id]` / `id in cards` accepts `constructor` or `__proto__`, which are
 * not cards. The deep link must be inert instead of mounting the dialog with
 * a prototype member.
 */
export function hasCard(
  board: Pick<Board, "cards"> &
    Pick<Partial<Board>, "archivedCardIds" | "columns">,
  cardId: string | null,
): boolean {
  return (
    cardId !== null &&
    (Object.prototype.hasOwnProperty.call(board.cards, cardId) ||
      board.archivedCardIds?.includes(cardId) === true ||
      board.columns?.some((column) => column.cardIds.includes(cardId)) === true)
  );
}

/** The router-relative deep link (for `navigate` and `appShareUrl`). */
export function cardPath(
  boardId: string,
  cardId: string,
  issueKey?: string,
): string {
  const params = issueKey
    ? new URLSearchParams({ [CARD_KEY_PARAM]: issueKey })
    : new URLSearchParams({ card: cardId });
  return `/board/${boardId}?${params}`;
}

export function cardReferenceTitle(title: string, issueKey?: string): string {
  if (!issueKey) return title;
  const trimmed = title.trimStart();
  const prefix = trimmed.match(
    /^([a-z0-9]+-[0-9]+)(?=$|[\s:·–—-])\s*[:·–—-]?\s*/i,
  );
  return prefix && isSameCardIssueKey(prefix[1], issueKey)
    ? trimmed.slice(prefix[0].length)
    : title;
}

export function namedCardLink(
  boardId: string,
  card: Pick<Card, "id" | "title" | "issueKey">,
): string {
  const url = appShareUrl(cardPath(boardId, card.id, card.issueKey));
  const title = cardReferenceTitle(card.title, card.issueKey);
  const label = [card.issueKey, title].filter(Boolean).join(" · ");
  return markdownLink(label, url);
}

/** The deep link that opens a board with the card dialog up. */
export function cardHref(boardId: string, cardId: string): string {
  // Site-root-relative (TASK-151, C9): a new tab must land on `/app/…`, not
  // `/board/…` (which nginx answers with the marketing site / 404).
  return appPath(cardPath(boardId, cardId));
}

/** True when the click already carries the browser's own open-in-new-tab intent. */
export function isModifiedClick(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

/**
 * Should this mouse event leave the element to the browser? Left click
 * without modifiers stays in the SPA (`false`); everything the browser
 * treats as "open elsewhere" (any modifier, any non-primary button —
 * middle, right, back/forward) returns `true`.
 */
export function shouldLeaveToBrowser(
  event: Pick<
    MouseEvent,
    "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey"
  >,
): boolean {
  return event.button !== 0 || isModifiedClick(event);
}

/** Open a card in a new tab from an `auxclick` (middle-click) on a non-anchor. */
export function openCardInNewTab(boardId: string, cardId: string): void {
  window.open(cardHref(boardId, cardId), "_blank", "noopener,noreferrer");
}

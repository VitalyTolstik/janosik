/** Pure layout rules shared by the two right-side notification surfaces. */

/** Space between the toast bottom/header top and the bottom margin. */
const STACK_GAP = 16;
/** One toast card must fit above the announcement stack reserve. */
const TOAST_CARD_MIN = 80;
/** The toast max-height subtracts the announcement reserve (4.5rem = 72px). */
const ANNOUNCEMENT_RESERVE = 72;
/** `base` adds 8 px before the max-height calc. */
const CHROME_GAP = 8;

/**
 * Never let measured chrome leave less than one toast card, the announcement
 * stack reserve and the gaps on a very short viewport.
 */
export function clampToastTopBase(
  chromeBottom: number,
  viewportHeight: number,
): number {
  const reserve =
    CHROME_GAP + STACK_GAP + ANNOUNCEMENT_RESERVE + TOAST_CARD_MIN;
  return Math.min(chromeBottom, Math.max(0, viewportHeight - reserve));
}

/** The height the toast region gets for a given measured chrome bottom. */
export function toastRegionMaxHeight(
  viewportHeight: number,
  chromeBottom: number,
): number {
  const base = clampToastTopBase(chromeBottom, viewportHeight) + CHROME_GAP;
  return Math.max(0, viewportHeight - base - STACK_GAP - ANNOUNCEMENT_RESERVE);
}

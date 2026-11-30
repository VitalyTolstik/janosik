/** Pure layout rules shared by the two right-side notification surfaces. */

/** Below this usable height the announcement stack collapses to a pill. */
export const ANNOUNCEMENT_COMPACT_HEIGHT = 120;

/** Space between the toast bottom/header top and the bottom margin. */
const STACK_GAP = 16;
const BOTTOM_GAP = 16;

/** Usable height between the top chrome/toast bottom and the bottom margin. */
export function announcementAvailableHeight(input: {
  viewportHeight: number;
  toastBottom: number;
  topBase: number;
}): number {
  return Math.max(
    0,
    input.viewportHeight -
      Math.max(input.toastBottom, input.topBase) -
      STACK_GAP -
      BOTTOM_GAP,
  );
}

/** Short landscape windows collapse announcements instead of clipping them. */
export function shouldCollapseAnnouncements(input: {
  viewportHeight: number;
  toastBottom: number;
  topBase: number;
}): boolean {
  return announcementAvailableHeight(input) < ANNOUNCEMENT_COMPACT_HEIGHT;
}

/** Never let measured chrome push a toast below the viewport. */
export function clampToastTopBase(
  chromeBottom: number,
  viewportHeight: number,
): number {
  return Math.min(chromeBottom, Math.max(0, viewportHeight - 120));
}

import { expect, type Locator, type Page } from "@playwright/test";

/** Shared browser steps for the calendar, table and watch projections. */

export type BoardViewName = "Board" | "Table" | "Calendar" | "Watch";

export function viewSwitcher(page: Page): Locator {
  return page.getByRole("group", { name: "View", exact: true });
}

export async function openView(page: Page, view: BoardViewName): Promise<void> {
  const id = `view-${view.toLowerCase()}`;
  const segment = viewSwitcher(page).getByTestId(id);
  if (await segment.isVisible()) {
    await segment.click();
    return;
  }
  // JC-130: below 480 px the switcher is a single dropdown button naming
  // the current view; the segments live inside the menu instead.
  await viewSwitcher(page).getByRole("button").first().click();
  await page.getByTestId(id).click();
}

export async function openCalendar(page: Page): Promise<void> {
  await openView(page, "Calendar");
  await expect(page.getByTestId("calendar-day").first()).toBeVisible();
}

export async function openTable(page: Page): Promise<void> {
  await openView(page, "Table");
  await expect(page.getByRole("table")).toBeVisible();
}

export async function openWatch(page: Page): Promise<void> {
  await openView(page, "Watch");
  await expect(page.getByTestId("watch-view")).toBeVisible();
}

/**
 * Local day key exactly as CalendarView builds `data-date` (unpadded month
 * and day, month is zero-based). Keeping one helper avoids tests that parse
 * a UI format by hand.
 */
export function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function todayKey(now = new Date()): string {
  return dayKey(now);
}

export function dateFromDayKey(key: string): Date {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month, day);
}

export function calendarDay(page: Page, key: string): Locator {
  return page.locator(`[data-testid="calendar-day"][data-date="${key}"]`);
}

export function calendarChip(page: Page, title: string): Locator {
  return page.getByTestId("calendar-chip").filter({ hasText: title });
}

/**
 * Native HTML5 drag via a real mouse path. Playwright's `dragTo` no longer
 * starts Chrome's native drag for these buttons in the CI browser; the same
 * pointer sequence a user performs (down, small move, path, up) does.
 */
export async function dragChipToDay(
  page: Page,
  source: Locator,
  key: string,
): Promise<void> {
  const target = calendarDay(page, key);
  await source.scrollIntoViewIfNeeded();
  const sourceBox = await source.boundingBox();
  const targetBox = await target.boundingBox();
  if (!sourceBox || !targetBox)
    throw new Error("Calendar chip or target day is hidden");
  await page.mouse.move(
    sourceBox.x + sourceBox.width / 2,
    sourceBox.y + sourceBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    sourceBox.x + sourceBox.width / 2 + 10,
    sourceBox.y + sourceBox.height / 2,
    { steps: 5 },
  );
  await page.mouse.move(
    targetBox.x + targetBox.width / 2,
    targetBox.y + targetBox.height / 2,
    { steps: 20 },
  );
  await page.mouse.up();
}

export function tableRow(page: Page, title: string): Locator {
  return page.getByTestId("table-row").filter({ hasText: title });
}

export function unscheduledCard(page: Page, title: string): Locator {
  return page
    .getByTestId("unscheduled-list")
    .getByRole("button")
    .filter({ has: page.getByText(title, { exact: true }) });
}

/**
 * Force the native drag/drop sequence in the DOM. Negative drag tests cannot
 * rely on a synthetic mouse path alone: if the pointer misses the target, the
 * due date also stays unchanged and the test would pass for the wrong reason.
 * Dispatching the events directly is deterministic and proves the element
 * never puts a card id into the transfer (disabled drag), on top of the
 * visible `draggable="false"` assertion. Returns the transferred card id
 * length (0 when drag is disabled).
 */
export async function attemptDropOnDay(
  page: Page,
  title: string,
  key: string,
): Promise<number> {
  return page.evaluate(
    ({ title, key }) => {
      const chip = [
        ...document.querySelectorAll<HTMLElement>(
          '[data-testid="calendar-chip"]',
        ),
      ].find((element) => element.textContent?.includes(title));
      const day = document.querySelector<HTMLElement>(
        `[data-testid="calendar-day"][data-date="${key}"]`,
      );
      if (!chip || !day) throw new Error("Chip or target day is not visible");
      const data = new DataTransfer();
      chip.dispatchEvent(
        new DragEvent("dragstart", {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
        }),
      );
      day.dispatchEvent(
        new DragEvent("dragover", {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
        }),
      );
      day.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
        }),
      );
      return data.getData("text/plain").length;
    },
    { title, key },
  );
}

/** All day keys currently rendered, left to right. */
export async function visibleDayKeys(page: Page): Promise<string[]> {
  return page
    .getByTestId("calendar-day")
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-date") ?? ""),
    );
}

/**
 * A day next to today that is guaranteed to be in the rendered grid. The
 * month grid can start or end exactly on today (e.g. a 28-day February), so
 * blindly using "tomorrow" is not stable; the drag tests only need a
 * different visible day, and the API assertion derives the expected date
 * from the returned key.
 */
export async function adjacentVisibleDay(
  page: Page,
): Promise<{ key: string; date: Date }> {
  const keys = await visibleDayKeys(page);
  const today = todayKey();
  const index = keys.indexOf(today);
  if (index === -1) throw new Error("Today is not visible in the grid");
  const key = keys[index + 1] ?? keys[index - 1];
  if (!key) throw new Error("The grid has no adjacent day");
  return { key, date: dateFromDayKey(key) };
}

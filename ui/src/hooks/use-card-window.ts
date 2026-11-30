import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type UIEventHandler,
} from "react";

/**
 * One rendered gap row: an 8px AddCardZone followed by the 132px card tile.
 * Both are fixed-size, so the virtual list can compute exact offsets without
 * measuring every card (TASK-139). The tile gained a 16px issue-key line
 * (`JC-001`) above the title; keep this constant in step with `CardItem`.
 */
export const CARD_ROW_HEIGHT = 140;

/**
 * The compact face (TASK-142) is a 64px two-line tile: a 16px issue-key row
 * above the 24px title/meta row (plus padding). Its row is 64 + 8 = 72px. The
 * spacer geometry and the j/k scroll target must use the same height as the
 * mounted card — otherwise the window drifts from the real scroll position.
 */
export const COMPACT_CARD_ROW_HEIGHT = 72;

/** Rows kept mounted above and below the viewport to absorb fast scrolling. */
const OVERSCAN = 4;

/**
 * Height used before the column has been laid out (and in jsdom, where every
 * element reports a zero height). Deliberately small: the first paint renders
 * ~8 rows per column, then the layout effect measures the real height and
 * fills the rest — with 12 columns every extra initial row is 12 more cards
 * on the boot path.
 */
const INITIAL_VIEWPORT_HEIGHT = 360;

/** The `ul`'s 4px top padding, i.e. where the first AddCardZone starts. */
const LIST_PADDING_TOP = 4;

export interface CardWindowRange {
  /** First mounted card index. */
  start: number;
  /** One past the last mounted card index. */
  end: number;
}

interface CardWindow {
  scrollRef: RefObject<HTMLDivElement>;
  onScroll: UIEventHandler<HTMLDivElement>;
  range: CardWindowRange;
  /** Scroll the column so the card at `index` is visible. */
  scrollToIndex: (index: number) => void;
  offsetAt: (index: number) => number;
}

export interface WindowRow {
  key: string;
  height: number;
}

export function rowOffsets(rows: readonly WindowRow[]): number[] {
  const offsets = [0];
  for (const row of rows)
    offsets.push(offsets[offsets.length - 1] + row.height);
  return offsets;
}

function rowAt(offsets: readonly number[], pixel: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (offsets[mid] <= pixel) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function computeRange(
  count: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  offsets?: readonly number[],
): CardWindowRange {
  const totalHeight = offsets?.[count] ?? count * rowHeight;
  // Clamp a stale scroll offset after rows are removed.
  const top = Math.min(
    Math.max(0, scrollTop - LIST_PADDING_TOP),
    Math.max(0, totalHeight - viewportHeight),
  );
  const bottom = top + viewportHeight;
  const bottomIndex = offsets ? rowAt(offsets, bottom) : undefined;
  return {
    start: Math.max(
      0,
      (offsets ? rowAt(offsets, top) : Math.floor(top / rowHeight)) - OVERSCAN,
    ),
    end: Math.min(
      count,
      (offsets && bottomIndex !== undefined
        ? bottomIndex + (offsets[bottomIndex] < bottom ? 1 : 0)
        : Math.ceil(bottom / rowHeight)) + OVERSCAN,
    ),
  };
}

export function anchoredScrollTop(
  previous: readonly WindowRow[],
  previousOffsets: readonly number[],
  next: readonly WindowRow[],
  nextOffsets: readonly number[],
  scrollTop: number,
): number {
  if (scrollTop <= LIST_PADDING_TOP || next.length === 0) return scrollTop;
  const first = Math.min(
    previous.length - 1,
    rowAt(previousOffsets, scrollTop - LIST_PADDING_TOP),
  );
  const byKey = new Map(next.map(({ key }, index) => [key, index]));
  for (let index = first; index >= 0; index--) {
    const target = byKey.get(previous[index].key);
    if (target !== undefined) {
      return index === first
        ? Math.max(0, nextOffsets[target] + scrollTop - previousOffsets[index])
        : nextOffsets[target] + LIST_PADDING_TOP;
    }
  }
  return 0;
}

/**
 * Windowed card rows for one column (TASK-139).
 *
 * The board now caps at 12 columns × 1000 cards (12,000). The old 2400-card
 * maximum (12 × 200) mounted every card and used ~68k DOM nodes, ~1.1 GB
 * heap and froze the main thread for almost 4 s; only the rows around each
 * column's own scroll position are mounted now, with fixed-height spacers
 * keeping the scrollbar geometry unchanged.
 *
 * `SortableContext` still receives the complete id array, so drag indices and
 * collisions keep using the real column order; the few mounted neighbouring
 * rows (plus dnd-kit's cached active node) are enough to drag through the
 * overscan while auto-scrolling mounts the next rows.
 *
 * Kept dependency-free deliberately: the whole logic is a scroll offset and
 * a fixed row height, and the critical-path bundle budget is tight.
 */
export function useCardWindow(
  count: number,
  rowHeight: number = CARD_ROW_HEIGHT,
  rows?: readonly WindowRow[],
): CardWindow {
  const scrollRef = useRef<HTMLDivElement>(null);
  const offsets = useMemo(() => rows && rowOffsets(rows), [rows]);
  const previous = useRef<{ rows: readonly WindowRow[]; offsets: number[] }>();
  const offsetAt = useCallback(
    (index: number) => offsets?.[index] ?? index * rowHeight,
    [offsets, rowHeight],
  );
  const [viewport, setViewport] = useState({
    scrollTop: 0,
    height: INITIAL_VIEWPORT_HEIGHT,
  });

  const readViewport = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const next = {
      scrollTop: el.scrollTop,
      height: el.clientHeight || INITIAL_VIEWPORT_HEIGHT,
    };
    setViewport((prev) =>
      prev.scrollTop === next.scrollTop && prev.height === next.height
        ? prev
        : next,
    );
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    readViewport();
    const observer = new ResizeObserver(readViewport);
    observer.observe(el);
    return () => observer.disconnect();
  }, [readViewport]);

  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = rows && offsets ? { rows, offsets } : undefined;
    const el = scrollRef.current;
    if (!el || !old || !rows || !offsets || old.rows === rows) return;
    el.scrollTop = anchoredScrollTop(
      old.rows,
      old.offsets,
      rows,
      offsets,
      viewport.scrollTop,
    );
    readViewport();
  }, [rows, offsets, viewport.scrollTop, readViewport]);

  const scrollToIndex = useCallback(
    (index: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const height = el.clientHeight || INITIAL_VIEWPORT_HEIGHT;
      const top = LIST_PADDING_TOP + offsetAt(index);
      const bottom = LIST_PADDING_TOP + offsetAt(index + 1);
      if (top >= el.scrollTop && bottom <= el.scrollTop + height) return;

      const nextTop = top < el.scrollTop ? top : bottom - height;
      el.scrollTop = nextTop;
      setViewport({ scrollTop: nextTop, height });
    },
    [offsetAt],
  );

  return {
    scrollRef,
    onScroll: readViewport,
    range: computeRange(
      count,
      viewport.scrollTop,
      viewport.height,
      rowHeight,
      offsets,
    ),
    scrollToIndex,
    offsetAt,
  };
}

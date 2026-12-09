import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * Observed inline size of an element (JC-130 follow-up).
 *
 * The board toolbar keeps one row from 320 to 2560 px, but its width is not
 * the viewport: the workspace side panel narrows the board container instead.
 * Sizing the compact ladder from the viewport left the row overflowing behind
 * the panel whenever it was open on a wide screen. `undefined` until observed
 * (SSR / ResizeObserver-less environments) so callers can fall back to their
 * previous viewport-based behaviour.
 */
export function useElementWidth<T extends HTMLElement>(
  ref: RefObject<T | null>,
): number | undefined {
  const [width, setWidth] = useState<number | undefined>(undefined);

  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const report = (width: number) => {
      // jsdom and hidden subtrees measure 0; treat that as "unknown" so
      // callers keep their viewport fallback instead of switching into
      // compact mode on a phantom zero-width container.
      if (width > 0) setWidth(width);
    };
    report(node.getBoundingClientRect().width);
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        report(entry.contentRect.width);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);

  return width;
}

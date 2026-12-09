import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * Observed inline size of an element (JC-130 follow-up).
 *
 * The workspace side panel can narrow the board toolbar without changing the
 * viewport. Returns `undefined` until measured so the caller can fall back
 * to viewport-based sizing.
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

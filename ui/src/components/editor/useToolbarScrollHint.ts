import { useEffect, type RefObject } from "react";

/**
 * The MDXEditor toolbars are nowrap strips: on narrow surfaces they scroll
 * sideways with no visible affordance (JC-128 review nit). Mirror the live
 * scroll state onto `data-scroll-start/end` data attributes so CSS can fade
 * the clipped edge (see the `.janosik-mdx-toolbar` rules in index.css).
 *
 * MDXEditor may mount (or replace, on a language re-key or a plugin change)
 * the toolbar after this effect runs, so a MutationObserver waits for the
 * node instead of giving up on the first miss; a ResizeObserver covers layout
 * changes (theme, font load) that alter the overflow. A toolbar that fits
 * never gets the fade.
 *
 * Wire it to the wrapper div that contains the MDXEditor instance — every
 * editable surface (card description, comment composer) shares the behavior.
 */
export function useToolbarScrollHint(
  wrapperRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (wrapper === null) return;
    let toolbar: HTMLElement | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const update = () => {
      if (toolbar === null) return;
      const max = toolbar.scrollWidth - toolbar.clientWidth;
      toolbar.dataset.scrollStart = String(toolbar.scrollLeft <= 0);
      toolbar.dataset.scrollEnd = String(toolbar.scrollLeft >= max - 1);
    };
    const detach = () => {
      toolbar?.removeEventListener("scroll", update);
      resizeObserver?.disconnect();
      resizeObserver = null;
      toolbar = null;
    };
    const attach = (element: HTMLElement) => {
      detach();
      toolbar = element;
      element.addEventListener("scroll", update, { passive: true });
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(update);
        resizeObserver.observe(element);
      }
      update();
    };

    const findToolbar = () => {
      if (toolbar !== null && wrapper.contains(toolbar)) {
        update();
        return;
      }
      const element = wrapper.querySelector<HTMLElement>(
        ".janosik-mdx-toolbar",
      );
      if (element === null) detach();
      else attach(element);
    };
    findToolbar();
    const mutation = new MutationObserver(findToolbar);
    mutation.observe(wrapper, { childList: true, subtree: true });

    return () => {
      mutation.disconnect();
      detach();
    };
  }, [wrapperRef]);
}

import { useLayoutEffect, type RefObject } from "react";

type ScrollPosition = { left: number; top: number };
export type WorkspaceScrollPositions = Map<string, Map<string, ScrollPosition>>;

/** Keep logical scrollports independent of DOM lifetime and list reordering. */
export function useWorkspaceScroll(
  root: RefObject<HTMLElement>,
  key: string,
  positions: WorkspaceScrollPositions,
  selector = "[data-workspace-scroll]",
  outlet?: HTMLElement | null,
) {
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    let saved = positions.get(key);
    if (!saved) {
      saved = new Map();
      positions.set(key, saved);
      if (positions.size > 48) {
        const oldest = positions.keys().next();
        if (!oldest.done) positions.delete(oldest.value);
      }
    }

    const identify = (node: HTMLElement) => node.dataset.workspaceScroll ?? "";
    const scrollports = () =>
      element.matches(selector)
        ? [element]
        : Array.from(element.querySelectorAll<HTMLElement>(selector));
    const pending = new Map(saved);
    const restore = () => {
      for (const node of scrollports()) {
        const id = identify(node);
        const point = pending.get(id);
        if (!point) continue;
        node.scrollTop = point.top;
        node.scrollLeft = point.left;
        if (node.scrollTop === point.top && node.scrollLeft === point.left) {
          pending.delete(id);
        }
      }
    };
    if (pending.size === 0 && element.matches(selector)) {
      element.scrollTo?.(0, 0);
    }
    restore();

    // Async rows may arrive after mount. Retry only until the saved offset fits,
    // or the user starts using a scrollport themselves.
    const resize =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(restore);
    const observe = () => {
      if (pending.size === 0) {
        resize?.disconnect();
        mutations.disconnect();
        return;
      }
      for (const node of scrollports()) {
        resize?.observe(node);
        for (const child of node.children) resize?.observe(child);
      }
      restore();
    };
    const mutations = new MutationObserver(observe);
    if (pending.size > 0) {
      mutations.observe(element, { childList: true, subtree: true });
      observe();
    }
    const record = (event: Event) => {
      const node = event.target;
      if (
        !(node instanceof HTMLElement) ||
        !node.matches(selector) ||
        !node.isConnected
      )
        return;
      const id = identify(node);
      const point = pending.get(id);
      if (point && node.scrollTop <= point.top && node.scrollLeft <= point.left)
        return;
      pending.delete(id);
      saved.set(id, { top: node.scrollTop, left: node.scrollLeft });
    };
    const takeControl = () => {
      for (const node of scrollports()) {
        const id = identify(node);
        if (!pending.has(id) && node.isConnected)
          saved.set(id, { top: node.scrollTop, left: node.scrollLeft });
      }
      pending.clear();
    };
    element.addEventListener("scroll", record, true);
    for (const event of ["pointerdown", "wheel", "keydown"]) {
      element.addEventListener(event, takeControl, true);
    }
    return () => {
      for (const node of scrollports()) {
        const id = identify(node);
        // A detached scrollport reports 0. Do not overwrite the position the
        // scroll listener already captured while the board was still mounted.
        if (!pending.has(id) && node.isConnected)
          saved.set(id, { top: node.scrollTop, left: node.scrollLeft });
      }
      mutations.disconnect();
      resize?.disconnect();
      element.removeEventListener("scroll", record, true);
      for (const event of ["pointerdown", "wheel", "keydown"]) {
        element.removeEventListener(event, takeControl, true);
      }
    };
  }, [key, outlet, positions, root, selector]);
}

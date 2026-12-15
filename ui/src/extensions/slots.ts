import { createContext, lazy, useContext } from "react";

import type { AppSlots, PageSlot } from "./contract";

function preparePage<Props extends { role: string }>(page?: PageSlot<Props>) {
  if (!page) return;
  if (!/^x-[a-z0-9][a-z0-9-]*$/.test(page.key)) {
    throw new Error(`Invalid extension key: ${page.key}`);
  }
  return { ...page, Page: lazy(page.load) };
}

/** Create stable lazy component identities once, outside the render tree. */
export function prepareSlots(slots: AppSlots) {
  return {
    boardAction: slots.boardAction,
    boardPanel: preparePage(slots.boardPanel),
    settingsPage: preparePage(slots.settingsPage),
    userPage: preparePage(slots.userPage),
  };
}

export const SlotsContext = createContext(prepareSlots({}));

export function useSlots() {
  return useContext(SlotsContext);
}

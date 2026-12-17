import { createContext, lazy, useContext, useSyncExternalStore } from "react";

import type { AppSlots, PageSlot } from "./contract";

export function isExtensionKey(key: string) {
  return typeof key === "string" && /^x-[a-z0-9][a-z0-9-]*$/.test(key);
}

function preparePage<Props extends { role: string }>(page?: PageSlot<Props>) {
  if (!page) return;
  if (!isExtensionKey(page.key)) {
    throw new Error(`Invalid extension key: ${page.key}`);
  }
  return { ...page, Page: lazy(page.load) };
}

/** Create stable lazy component identities once, outside the render tree. */
export function prepareSlots(slots: AppSlots) {
  const visibility = slots.boardPanel && slots.boardVisibility;
  return {
    formatQuotaError: slots.formatQuotaError,
    signupSubtitle: slots.signupSubtitle,
    boardAction: slots.boardAction,
    boardPanel: preparePage(slots.boardPanel),
    boardVisibility: visibility && {
      subscribe: (listener: () => void) => visibility.subscribe(listener),
      getSnapshot: () => visibility.getSnapshot(),
    },
    settingsPage: preparePage(slots.settingsPage),
    userListPage: preparePage(slots.userListPage),
    userPage: preparePage(slots.userPage),
  };
}

export const SlotsContext = createContext(prepareSlots({}));

export function useSlots() {
  return useContext(SlotsContext);
}

const alwaysVisible = {
  subscribe: () => () => {},
  getSnapshot: () => true,
};

/** Treat a hidden panel as absent when resolving routes and verifying access. */
export function useVisibleBoardPanel() {
  const { boardPanel, boardVisibility = alwaysVisible } = useSlots();
  const visible = useSyncExternalStore(
    boardVisibility.subscribe,
    boardVisibility.getSnapshot,
  );
  return visible ? boardPanel : undefined;
}

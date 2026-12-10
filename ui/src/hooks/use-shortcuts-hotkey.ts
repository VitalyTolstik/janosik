import { useEffect, useRef } from "react";

import { isEditableTarget, isShortcutHelpKey } from "@/utils/keyboard";
import { findOpenOverlay } from "@/utils/overlay";
import { WORKSPACE_SEARCH } from "@/components/workspace/workspace-route";

/**
 * "?" opens the shortcut sheet directly (Jira/Notion/GitHub convention).
 * Shared by the standalone Help menu and the Board menu so both board and
 * non-board routes keep the shortcut without mounting two listeners.
 */
export function useShortcutsHotkey(openShortcuts: () => void) {
  const openRef = useRef(openShortcuts);
  useEffect(() => {
    openRef.current = openShortcuts;
  });

  useEffect(() => {
    let afterClose: MutationObserver | undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        !isShortcutHelpKey(event)
      )
        return;
      const overlay = findOpenOverlay();
      const outlet = overlay?.parentElement;
      if (
        outlet &&
        overlay?.dataset.testid === "search-workspace-panel" &&
        !new URLSearchParams(window.location.search).has(WORKSPACE_SEARCH)
      ) {
        // The URL has closed the search, but React has not removed its
        // focused input yet. Open help once the route transition commits.
        event.preventDefault();
        afterClose?.disconnect();
        afterClose = new MutationObserver(() => {
          if (overlay.isConnected) return;
          afterClose?.disconnect();
          if (!findOpenOverlay()) openRef.current();
        });
        afterClose.observe(outlet, { childList: true });
      } else if (!overlay && !isEditableTarget(event.target)) {
        event.preventDefault();
        openRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      afterClose?.disconnect();
    };
  }, []);
}

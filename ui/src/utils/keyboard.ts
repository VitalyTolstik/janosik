import { isOverlayOpen } from "@/utils/overlay";

export function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
  );
}

/** Board hotkeys remain available beside the panel while the board has focus. */
export function isBoardShortcutBlocked(target: EventTarget | null): boolean {
  return (
    isEditableTarget(target) ||
    (target instanceof Element &&
      target.closest("[data-workspace-panel]") !== null) ||
    document.querySelector("[data-workspace-page][inert]") !== null ||
    isOverlayOpen()
  );
}

/** Use the typed Latin letter when layouts remap physical key positions. */
export function shortcutLetterCode(event: KeyboardEvent): string {
  return /^[a-z]$/i.test(event.key)
    ? `Key${event.key.toUpperCase()}`
    : event.code;
}

export function isShortcutHelpKey(event: KeyboardEvent): boolean {
  return !event.ctrlKey && !event.metaKey && !event.altKey && event.key === "?";
}

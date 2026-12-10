import {
  PRIVATE_MARKDOWN_REFERENCE,
  PRIVATE_REFERENCE_FRAGMENT,
} from "@janosik/shared";

/**
 * Copy text to the clipboard with a legacy fallback.
 *
 * In an embedded browser (and some kiosk/webview deployments) the async
 * Clipboard API is present but permission-denied:
 * `navigator.clipboard.writeText()` rejects with `NotAllowedError:
 * Write permission denied` while a hidden textarea + `document.execCommand`
 * still works. Both card-link actions (the card details key row and the card
 * context menu) share this helper so they cannot drift.
 *
 * Resolves `true` on success and `false` when both paths fail — callers show
 * exactly one toast per action instead of an unhandled rejection.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied / not focused / insecure context: fall through.
  }
  return copyTextWithTextarea(text);
}

/**
 * Legacy path: a focused, selected off-screen textarea plus
 * `document.execCommand("copy")`. Restores the previous selection so a copy
 * from inside an input does not move the caret.
 */
export function copyTextWithTextarea(text: string): boolean {
  if (typeof document === "undefined" || document.body === null) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.tabIndex = -1;
  // Position off-screen but keep it rendered: `display: none` and
  // `visibility: hidden` are not selectable in every browser.
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.width = "1px";
  textarea.style.height = "1px";
  textarea.style.opacity = "0";

  const selection = document.getSelection();
  const previous =
    selection !== null && selection.rangeCount > 0
      ? selection.getRangeAt(0).cloneRange()
      : null;
  // Restore the invoking control after the temporary textarea is removed;
  // otherwise the copy button loses focus (and its hover/focus styling).
  const previousFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  // Keep the textarea inside a dialog's focus scope when copying in a modal.
  const container =
    previousFocus?.closest('[role="dialog"], [role="alertdialog"]') ??
    document.body;
  container.appendChild(textarea);
  let copied: boolean;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    textarea.remove();
    if (previousFocus !== null && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
    if (previous !== null && selection !== null) {
      try {
        selection.removeAllRanges();
        selection.addRange(previous);
      } catch {
        // The old range's node may have unmounted while the fallback ran.
      }
    }
  }
  return copied;
}

/** Named member link that public descriptions and comments can redact. */
export function privateMarkdownLink(label: string, url: string): string {
  const text = label
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("[", "&#91;")
    .replaceAll("]", "&#93;")
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replace(/[\\*_~`]/g, "\\$&");
  const destination = (url + PRIVATE_REFERENCE_FRAGMENT).replace(
    /[()<>\s]/g,
    (char) =>
      char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char),
  );
  return "[" + text + "](" + destination + ")";
}

/** Keep the literal angle brackets that the editor escaped in a reference label. */
export function normalizePrivateReferenceMarkdown(markdown: string): string {
  if (!markdown.includes(PRIVATE_REFERENCE_FRAGMENT)) return markdown;
  return markdown.replace(PRIVATE_MARKDOWN_REFERENCE, (reference) =>
    reference.replace(/(?<!\\)((?:\\\\)*)\\</g, "$1&lt;"),
  );
}

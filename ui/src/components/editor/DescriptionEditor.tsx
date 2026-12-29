import "@mdxeditor/editor/style.css";

import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  MDXEditor,
  maxLengthPlugin,
  type MDXEditorMethods,
  type Translation,
} from "@mdxeditor/editor";

import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";
import { useOpenProfile } from "@/components/board/UserProfileDialog";
import { sanitizeMarkdownForImport } from "@/utils/sanitizeMarkdown";
import { normalizePrivateReferenceMarkdown } from "@/utils/clipboard";
import { emojify } from "@/utils/emoji";
import {
  handleAttachmentImageOpen,
  handleAttachmentLinkClick,
} from "@/utils/embedAttachments";
import {
  handleMentionLinkAuxClick,
  handleMentionLinkClick,
} from "@/utils/mentionLinks";
import {
  descriptionEditorPlugins,
  descriptionViewerPlugins,
  editorTranslation,
  janosikIconFor,
  publicViewerPlugins,
} from "@/components/editor/plugins";
import { MediaDirectiveProvider } from "@/components/editor/MediaDirective";
import { JanosikLinkEditorContext } from "@/components/editor/janosik-link-context";
import { useToolbarScrollHint } from "@/components/editor/useToolbarScrollHint";

/** Imperative operations used by the card and admin forms. */
export interface DescriptionEditorHandle {
  /** Insert markdown at the current cursor position. */
  insertMarkdown: (markdown: string) => void;
  focus: () => void;
}

interface DescriptionEditorProps {
  /** Current markdown — treated as the initial value (like a defaultValue). */
  value: string;
  /** Fired on every edit; `updateCard` handles persistence/debounce. */
  onChange?: (markdown: string) => void;
  /** Shown when the description is empty. */
  placeholder?: string;
  /** VIEWER mode (TASK-35): rendered content, no toolbar, no edits. */
  readOnly?: boolean;
  className?: string;
  /** Extra classes for the content surface (e.g. `janosik-md-flush`). */
  contentClassName?: string;
  /** Accessible name of the editable surface; defaults to MDXEditor's own. */
  ariaLabel?: string;
  /** Reject typed/pasted text past this length (plain-text characters). */
  maxLength?: number;
  /**
   * How embedded attachment links/images resolve.
   *
   * - `authenticated` (default): the app's session client fetches blobs and
   *   opens the fullscreen viewer. Used by every signed-in surface.
   * - `none`: the viewer leaves URLs to the browser and never calls the API.
   *   The public share rewrites attachment URLs to its token URLs first, so
   *   an anonymous visitor can load them (or they were stripped when the
   *   share hides attachments).
   */
  attachmentHandling?: "authenticated" | "none";
  /** Wrapper test id, for surfaces that drive the editor from E2E. */
  testId?: string;
}

/**
 * WYSIWYG markdown editor for the card description (MDXEditor).
 *
 * The dialog remounts the editor for every card (`key={cardId}` upstream),
 * so the `value` prop is read once on mount — afterwards the editor owns its
 * state and streams changes up through `onChange`. Normalization-only
 * emissions (whitespace/bullet char fixes on mount) are dropped so that
 * merely opening a card doesn't dirty `updatedAt`. Incoming markdown is
 * stripped of raw HTML first (see `sanitizeMarkdownForImport`) — the image
 * plugin's HTML visitor has an `innerHTML` sink that `suppressHtmlProcessing`
 * does not cover.
 *
 * The wrapper div owns two delegated concerns: pasted-file embedding is
 * handled by the dialog (capture phase above this component), and clicks on
 * body-embedded attachment links are rerouted through the authenticated API
 * client here (capture phase below the dialog's handlers).
 *
 * Theming, typography and the lucide icon set live in index.css under the
 * `janosik-mdx` class; both themes come from the design tokens automatically.
 */
export const DescriptionEditor = forwardRef<
  DescriptionEditorHandle,
  DescriptionEditorProps
>(function DescriptionEditor(
  {
    value,
    onChange,
    placeholder,
    readOnly = false,
    className,
    contentClassName,
    ariaLabel,
    maxLength,
    attachmentHandling = "authenticated",
    testId,
  },
  ref,
) {
  const { lang } = useI18n();
  const openProfile = useOpenProfile();
  const methodsRef = useRef<MDXEditorMethods | null>(null);
  const authenticatedAttachments = attachmentHandling === "authenticated";
  const plugins = useMemo(() => {
    if (readOnly) {
      return authenticatedAttachments
        ? descriptionViewerPlugins
        : publicViewerPlugins;
    }
    return maxLength === undefined
      ? descriptionEditorPlugins
      : [...descriptionEditorPlugins, maxLengthPlugin(maxLength)];
  }, [authenticatedAttachments, maxLength, readOnly]);
  // MDXEditor hardcodes its contenteditable aria-label in a translation key.
  // Callers that label the field themselves (epic form) override just that
  // string; every other editor string keeps the app catalog.
  const translation = useCallback<Translation>(
    (key, defaultValue, interpolations) =>
      key === "contentArea.editableMarkdown" && ariaLabel
        ? ariaLabel
        : editorTranslation(key, defaultValue, interpolations),
    [ariaLabel],
  );

  useImperativeHandle(
    ref,
    () => ({
      insertMarkdown: (markdown: string) => {
        methodsRef.current?.insertMarkdown(markdown);
      },
      focus: () => methodsRef.current?.focus(),
    }),
    [],
  );

  // Capture phase: mention links open the member profile instead of the
  // reserved `.invalid` href, and attachment links must be intercepted
  // before Lexical's own click handling (link toolbar in edit mode) sees
  // them. Images open the fullscreen viewer — single click when read-only,
  // double click in edit mode so a plain click keeps the image selection.
  const onLinkClickCapture = (event: ReactMouseEvent) => {
    if (handleMentionLinkClick(event, openProfile)) return;
    if (!authenticatedAttachments) return;
    handleAttachmentLinkClick(event);
    if (readOnly) handleAttachmentImageOpen(event);
  };
  const onImageDoubleClickCapture = (event: ReactMouseEvent) => {
    if (authenticatedAttachments && !readOnly) handleAttachmentImageOpen(event);
  };

  const onEditorKeyDownCapture = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    if (
      event.key !== "Tab" ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !target.matches(".janosik-md-content[contenteditable=true]")
    )
      return;
    const anchor = target.ownerDocument.getSelection()?.anchorNode;
    const element = anchor instanceof Element ? anchor : anchor?.parentElement;
    const structuredBlock = element?.closest("li, td, th");
    // Keep list indentation and table navigation in their own blocks. For
    // ordinary text, let the browser advance focus without Lexical's list
    // plugin consuming Tab on the root editor.
    if (!structuredBlock || !target.contains(structuredBlock))
      event.stopPropagation();
  };

  // JC-128 review nit: the nowrap toolbar scrolls sideways on narrow
  // surfaces; the shared hook fades the clipped edge as a scroll hint.
  const wrapperRef = useRef<HTMLDivElement>(null);
  useToolbarScrollHint(wrapperRef);

  const markdown = sanitizeMarkdownForImport(
    normalizePrivateReferenceMarkdown(value),
  );
  return (
    <div
      ref={wrapperRef}
      data-testid={testId}
      onClickCapture={onLinkClickCapture}
      onAuxClickCapture={handleMentionLinkAuxClick}
      onDoubleClickCapture={onImageDoubleClickCapture}
      onKeyDownCapture={onEditorKeyDownCapture}
    >
      <MediaDirectiveProvider authenticated={authenticatedAttachments}>
        <JanosikLinkEditorContext.Provider value={readOnly ? null : methodsRef}>
          <MDXEditor
            ref={methodsRef}
            // Re-key on language change so toolbar tooltips/labels re-resolve.
            key={lang}
            className={cn(
              "janosik-mdx",
              readOnly ? "janosik-mdx-readonly" : "janosik-mdx-edit",
              className,
            )}
            contentEditableClassName={cn(
              "janosik-md-content",
              contentClassName,
            )}
            readOnly={readOnly}
            markdown={readOnly ? emojify(markdown) : markdown}
            onChange={(markdown, initialNormalize) => {
              if (!readOnly && !initialNormalize) {
                onChange?.(normalizePrivateReferenceMarkdown(markdown));
              }
            }}
            placeholder={placeholder}
            suppressHtmlProcessing
            translation={translation}
            iconComponentFor={janosikIconFor}
            plugins={plugins}
          />
        </JanosikLinkEditorContext.Provider>
      </MediaDirectiveProvider>
    </div>
  );
});

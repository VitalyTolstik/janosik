import {
  BlockTypeSelect,
  BoldItalicUnderlineToggles,
  CodeToggle,
  CreateLink,
  ListsToggle,
  StrikeThroughSupSubToggles,
  UndoRedo,
  Separator,
  codeBlockPlugin,
  directivesPlugin,
  headingsPlugin,
  imagePlugin,
  linkDialogPlugin,
  linkPlugin,
  listsPlugin,
  markdownShortcutPlugin,
  quotePlugin,
  tablePlugin,
  thematicBreakPlugin,
  toolbarPlugin,
  type RealmPlugin,
} from "@mdxeditor/editor";

import { JanosikLinkToolbar } from "@/components/editor/JanosikLinkPicker";
import { editorTranslation } from "@/components/editor/editor-i18n";
import { PlainTextCodeBlockEditor } from "@/components/editor/PlainTextCodeBlock";
import { janosikIconFor } from "@/components/editor/janosik-icons";
import {
  audioDirectiveDescriptor,
  videoDirectiveDescriptor,
} from "@/components/editor/MediaDirective";
import { attachmentImagePreviewHandler } from "@/utils/embedAttachments";

/**
 * Shared plugin set for the card-description MDXEditor instances.
 *
 * The curated feature set for a kanban card (TASK-2): headings, bold/italic,
 * strikethrough, inline code, links, bullet/numbered/check lists, quotes and
 * thematic breaks. Tables and images have no toolbar buttons on purpose —
 * the plugins stay enabled only so legacy markdown (seed data, imported JSON
 * from the TASK-1 era) keeps round-tripping without errors. Code blocks are
 * fully editable via the CodeMirror descriptor (TASK-21).
 *
 * Raw HTML is never rendered: `suppressHtmlProcessing` keeps HTML tags as
 * literal text, so pasted/imported markup can't inject anything.
 *
 * The arrays are module-level singletons: MDXEditor warns when plugins are
 * re-created on every render, and the descriptors are stateless — safe to
 * share between instances (each editor applies them into its own realm).
 */

/**
 * Plugins that parse/serialize content — used by both edit and read-only.
 *
 * `imagePreviewHandler` is optional: the authenticated app resolves embedded
 * attachment URLs to blob object URLs (a plain <img> fetch cannot send the
 * Bearer header), while the anonymous share must leave already-public URLs
 * untouched and never reach for the session client.
 */
function createContentPlugins(
  imagePreviewHandler?: (src: string) => Promise<string>,
): RealmPlugin[] {
  return [
    headingsPlugin(),
    listsPlugin(),
    quotePlugin(),
    linkPlugin(),
    markdownShortcutPlugin(),
    // Embedded pasted media (TASK-48): `::video{src="…"}` / `::audio{src="…"}`
    // leaf directives render as real players in every editor surface.
    directivesPlugin({
      directiveDescriptors: [
        videoDirectiveDescriptor,
        audioDirectiveDescriptor,
      ],
    }),
    codeBlockPlugin({
      defaultCodeBlockLanguage: "txt",
      // TASK-21: without any descriptor `MdastCodeVisitor.testNode` never
      // matches `code` mdast nodes — the import throws mid-document (truncated
      // content) and the library permanently mutes onChange (silent data loss:
      // edits stopped saving). The catch-all plain-text descriptor (see
      // PlainTextCodeBlock) makes code blocks importable and editable at
      // ~zero bundle cost; the stock CodeMirror editor would add ~430 KB.
      codeBlockEditorDescriptors: [
        { match: () => true, priority: 1, Editor: PlainTextCodeBlockEditor },
      ],
    }),
    imagePlugin({
      disableImageResize: true,
      disableImageSettingsButton: true,
      allowSetImageDimensions: false,
      // Body-embedded attachments (pasted images) resolve to authenticated
      // blob object URLs — plain <img> fetches cannot send the Bearer header.
      ...(imagePreviewHandler ? { imagePreviewHandler } : {}),
    }),
    tablePlugin(),
    thematicBreakPlugin(),
  ];
}

const contentPlugins = createContentPlugins(attachmentImagePreviewHandler);

/** Toolbar + link dialog — edit mode only (read-only previews skip the UI). */
const uiPlugins: RealmPlugin[] = [
  // The "Link title" (HTML title attribute) field is noise for a kanban
  // card — the dialog keeps URL + anchor text (anchor text only shows up
  // when the cursor is collapsed, i.e. there is nothing to attach to).
  linkDialogPlugin({ showLinkTitleField: false }),
  toolbarPlugin({
    toolbarClassName: "janosik-mdx-toolbar",
    toolbarContents: () => (
      <>
        <UndoRedo />
        <Separator />
        <BlockTypeSelect />
        <Separator />
        <BoldItalicUnderlineToggles options={["Bold", "Italic"]} />
        <StrikeThroughSupSubToggles options={["Strikethrough"]} />
        <CodeToggle />
        <Separator />
        <ListsToggle options={["bullet", "number", "check"]} />
        <CreateLink />
        <JanosikLinkToolbar />
      </>
    ),
  }),
];

export const descriptionEditorPlugins: RealmPlugin[] = [
  ...contentPlugins,
  ...uiPlugins,
];

/** Read-only description (VIEWER, TASK-35): content only, no toolbar. */
export const descriptionViewerPlugins: RealmPlugin[] = [...contentPlugins];

/**
 * Read-only viewer for the anonymous `/share/:token` contour. Same content
 * engine, but no authenticated image resolver: shares rewrite embedded
 * attachment URLs to their public token URLs (or strip them when the share
 * does not expose attachments), so the default `<img src>` path is correct
 * and no session API is touched.
 */
export const publicViewerPlugins: RealmPlugin[] = createContentPlugins();

/**
 * The comment composer's plugin set (TASK-37): the same content engine as
 * the description, but a compact toolbar — character formatting, lists and
 * links only. No block-type select and no undo buttons: a comment is short
 * prose, headings via markdown shortcuts still work for those who type them.
 */
export const commentEditorPlugins: RealmPlugin[] = [
  ...contentPlugins,
  toolbarPlugin({
    toolbarClassName: "janosik-mdx-toolbar",
    toolbarContents: () => (
      <>
        <BoldItalicUnderlineToggles options={["Bold", "Italic"]} />
        <StrikeThroughSupSubToggles options={["Strikethrough"]} />
        <CodeToggle />
        <Separator />
        <ListsToggle options={["bullet", "number", "check"]} />
        <CreateLink />
        <JanosikLinkToolbar />
      </>
    ),
  }),
];

export { editorTranslation, janosikIconFor };

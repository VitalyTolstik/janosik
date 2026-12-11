import {
  LIMITS,
  mentionIdFromHref,
  parseCommentMentions,
} from "@janosik/shared";

import { attachmentIdFromUrl } from "@/utils/embedAttachments";
import { autolinkMarkdown } from "@/utils/linkify";
import { markdownCodeLookup, markdownCodeRanges } from "@/utils/markdown-code";
import { publicAttachmentUrl } from "@/share/share-api";

/**
 * Markdown preparation for the anonymous share contour.
 *
 * The stored body is the same markdown the signed-in board renders, but the
 * public page has two extra constraints:
 *
 * 1. It has no session, so every body-embedded attachment URL must become a
 *    `/share/:token/attachments/:id/content` URL. When the share does not
 *    expose attachments, those embeds are removed instead of rendering a
 *    broken image or a link that always 404s.
 * 2. Mentions are profile links, and the public roster knows only the board's
 *    members. A mention of somebody outside it stays plain `@Name`, exactly
 *    like the old plain-text preview; a token hidden in code stays literal
 *    text too.
 *
 * The result is still untrusted markdown: `DescriptionEditor` runs it through
 * `sanitizeMarkdownForImport` (raw HTML is stripped) and Lexical neutralizes
 * every non-http(s)/mailto/tel URL before it reaches an anchor.
 */

/** Scan full URL candidates once, then inspect each for the attachment path. */
const URL_CANDIDATE =
  /https?:\/\/[^\s)"'<>`]+|\/[A-Za-z0-9._~!$&'*+,;=:@%/-]*/g;

/** Images, Markdown links and audio/video directives rendered by the viewer. */
const EMBED =
  /(::(?:video|audio)\{[^}]*\})|(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/** A well-formed mention markdown token (the family used by `mentionMarkdown`). */
const MENTION_TOKEN =
  /\[@?([^\]\n]+)\]\((https:\/\/janosik\.invalid\/mention\/[^)\s]*)\)/gi;

function mapAttachmentUrls(
  markdown: string,
  replace: (attachmentId: string) => string,
): string {
  if (!markdown.includes("/attachments/")) return markdown;

  const inCode = markdownCodeLookup(markdown);
  return markdown.replace(URL_CANDIDATE, (url, offset: number) => {
    if (inCode(offset)) return url;
    const id = attachmentIdFromUrl(url);
    if (id === null) return url;

    // Absolute matches include their URL suffix. Keep text after the path
    // of relative matches, as the original attachment syntax does.
    if (!url.startsWith("/")) return replace(id);
    const path = `/attachments/${id}/content`;
    return replace(id) + url.slice(url.indexOf(path) + path.length);
  });
}

/** Rewrite every stored attachment URL to its public token URL. */
export function rewritePublicAttachments(
  markdown: string,
  token: string,
): string {
  return mapAttachmentUrls(markdown, (id) => publicAttachmentUrl(token, id));
}

/** Clean up gaps left by removed embeds while preserving literal code. */
function tidyMarkdown(markdown: string): string {
  const clean = (text: string) =>
    text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end } of markdownCodeRanges(markdown)) {
    const gap = clean(markdown.slice(cursor, start));
    parts.push(
      cursor === 0 ? gap.trimStart() : gap,
      markdown.slice(start, end),
    );
    cursor = end;
  }
  const last = clean(markdown.slice(cursor));
  parts.push(cursor === 0 ? last.trim() : last.trimEnd());
  return parts.join("");
}

/** Remove attachment embeds from a body when the share exposes no attachments.
 * Images disappear; attachment links keep their visible label; video/audio
 * players disappear; a bare leftover URL is dropped.
 */
export function stripAttachmentEmbeds(markdown: string): string {
  if (!markdown.includes("/attachments/")) return markdown;

  const inCode = markdownCodeLookup(markdown);
  const withoutEmbeds = markdown.replace(
    EMBED,
    (
      match,
      directive: string | undefined,
      bang: string | undefined,
      label: string | undefined,
      href: string | undefined,
      offset: number,
    ) => {
      if (inCode(offset)) return match;
      if (directive !== undefined) {
        const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(directive);
        return attachmentIdFromUrl(src?.[1] ?? src?.[2]) === null ? match : "";
      }
      if (attachmentIdFromUrl(href) === null) return match;
      return bang === "!" ? "" : (label ?? "");
    },
  );
  return tidyMarkdown(mapAttachmentUrls(withoutEmbeds, () => ""));
}

/**
 * Keep a mention link only for a current board member outside code spans;
 * everything else collapses to its visible `@Name`.
 */
export function pruneUnknownMentions(
  markdown: string,
  memberIds: ReadonlySet<string>,
): string {
  if (!/janosik\.invalid\/mention\//i.test(markdown)) return markdown;

  // `parseCommentMentions` already skips code spans/fences, so its indexes
  // distinguish a live token from the same syntax shown as an example.
  const liveTokens = new Set(
    parseCommentMentions(markdown).map((token) => token.index),
  );
  return markdown.replace(
    MENTION_TOKEN,
    (match, label: string, href: string, offset: number) => {
      const userId = mentionIdFromHref(href);
      return userId !== null && memberIds.has(userId) && liveTokens.has(offset)
        ? match
        : `@${label}`;
    },
  );
}

export interface PublicMarkdownOptions {
  token: string;
  includeAttachments: boolean;
  memberIds: ReadonlySet<string>;
  /** Legacy plain-text comments: bare URLs become links, like CommentBody. */
  autolink?: boolean;
}

/** Prepare one stored description/comment body for the public viewer. */
export function preparePublicMarkdown(
  markdown: string,
  {
    token,
    includeAttachments,
    memberIds,
    autolink = false,
  }: PublicMarkdownOptions,
): string {
  const withAttachments = includeAttachments
    ? rewritePublicAttachments(markdown, token)
    : stripAttachmentEmbeds(markdown);
  const withMentions = pruneUnknownMentions(withAttachments, memberIds);
  return autolink ? autolinkMarkdown(withMentions) : withMentions;
}

/** Bound oversized legacy source without cutting a generated Markdown link. */
export function preparePublicCommentMarkdown(
  text: string,
  options: Pick<
    PublicMarkdownOptions,
    "token" | "includeAttachments" | "memberIds"
  >,
): string {
  const limit = LIMITS.comment;
  let source = text;
  if (text.length > limit) {
    // Strings are bounded in UTF-16 units at write time. Keep a surrogate
    // pair whole when the legacy cutoff falls between its halves.
    const safeSlice = (value: string, end: number) =>
      value.slice(0, end).replace(/[\uD800-\uDBFF]$/, "");
    source = safeSlice(text, limit);
    for (const match of text.matchAll(MENTION_TOKEN)) {
      const start = match.index ?? 0;
      if (start >= limit) break;
      if (start + match[0].length > limit) {
        source = safeSlice(text.slice(0, start) + `@${match[1]}`, limit);
        break;
      }
    }
  }
  return preparePublicMarkdown(source, { ...options, autolink: true });
}

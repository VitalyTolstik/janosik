import { mentionIdFromHref, parseCommentMentions } from "@janosik/shared";

import { attachmentIdFromUrl } from "@/utils/embedAttachments";
import { autolinkMarkdown } from "@/utils/linkify";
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

/**
 * Any URL that ends in an attachment blob path: an absolute URL or a
 * same-origin path. Both alternatives are bounded, so a long markdown body
 * without attachment URLs cannot trigger pathological backtracking.
 */
const ATTACHMENT_URL =
  /https?:\/\/[^\s)"'<>]+|\/[A-Za-z0-9._~!$&'*+,;=:@%/-]*\/attachments\/[A-Za-z0-9-]+\/content/g;

/** `![alt](url "title")` and `[label](url "title")` in one pass. */
const IMAGE_OR_LINK = /(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/** `::video{src="…"}` / `::audio{src="…"}` leaf directives. */
const MEDIA_DIRECTIVE = /::(?:video|audio)\{[^}]*\}/g;

/** A well-formed mention markdown token (the family used by `mentionMarkdown`). */
const MENTION_TOKEN =
  /\[@?([^\]\n]+)\]\((https:\/\/janosik\.invalid\/mention\/[^)\s]*)\)/gi;

/** Rewrite every stored attachment URL to its public token URL. */
export function rewritePublicAttachments(
  markdown: string,
  token: string,
): string {
  return markdown.replace(ATTACHMENT_URL, (match) => {
    const id = attachmentIdFromUrl(match);
    return id === null ? match : publicAttachmentUrl(token, id);
  });
}

/**
 * Remove attachment embeds from a body when the share exposes no attachments.
 * Images disappear; attachment links keep their visible label; video/audio
 * players disappear; a bare leftover URL is dropped.
 */
export function stripAttachmentEmbeds(markdown: string): string {
  const withoutDirectives = markdown.replace(MEDIA_DIRECTIVE, (block) => {
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(block);
    const url = src?.[1] ?? src?.[2];
    return url !== undefined && attachmentIdFromUrl(url) !== null ? "" : block;
  });
  const withoutLinks = withoutDirectives.replace(
    IMAGE_OR_LINK,
    (match, bang: string, label: string, href: string) => {
      if (attachmentIdFromUrl(href) === null) return match;
      return bang === "!" ? "" : label;
    },
  );
  return withoutLinks
    .replace(ATTACHMENT_URL, (url) =>
      attachmentIdFromUrl(url) === null ? url : "",
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Keep a mention link only for a current board member outside code spans;
 * everything else collapses to its visible `@Name`.
 */
export function pruneUnknownMentions(
  markdown: string,
  memberIds: ReadonlySet<string>,
): string {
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

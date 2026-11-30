/**
 * INBOX-06 — render metadata for rich mention rows.
 *
 * New `comment.mention` rows store a small, non-sensitive snapshot in
 * `data`: the actor, board/card titles and a plain-text excerpt. Rows written
 * before that change carry only ids (and the legacy `authorName` alias), so a
 * missing snapshot must fall back to the stored `title`/`body`.
 */
export interface MentionNotificationView {
  actorName: string | null;
  boardTitle: string;
  cardTitle: string;
  excerpt: string;
}

export interface MentionExcerptSegment {
  text: string;
  /** True for the signed-in recipient's own mention; render the `@You` label. */
  you: boolean;
}

function stringField(
  data: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = data?.[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * The rich-row snapshot, or `null` for a legacy row whose stored title/body
 * must be rendered unchanged. A partial snapshot (for example an old mention
 * row that only has `authorName` and ids) is deliberately treated as legacy:
 * the localized body still carries the complete context.
 */
export function mentionNotificationView(
  data: Record<string, unknown> | null,
): MentionNotificationView | null {
  const boardTitle = stringField(data, "boardTitle");
  const cardTitle = stringField(data, "cardTitle");
  if (boardTitle === null || cardTitle === null) return null;
  return {
    actorName:
      stringField(data, "actorName") ?? stringField(data, "authorName"),
    boardTitle,
    cardTitle,
    excerpt: stringField(data, "excerpt") ?? "",
  };
}

/**
 * Labels the mention picker may have written for the signed-in user: the
 * display name when set, otherwise the email local part (the same rule as
 * `mentionMemberLabel` in the composer).
 */
export function viewerMentionLabels(
  user: { displayName?: string | null; email?: string | null } | null,
): string[] {
  if (user === null) return [];
  const labels = new Set<string>();
  const displayName = user.displayName?.trim();
  if (displayName) labels.add(displayName);
  const email = user.email?.trim();
  if (email) {
    labels.add(email);
    const localPart = email.split("@")[0]?.trim();
    if (localPart) labels.add(localPart);
  }
  return [...labels];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Split an excerpt into plain and `@You` segments. Only exact `@Label`
 * occurrences for one of the viewer's labels are marked; every other mention
 * stays plain text, and nothing becomes a link. The result is text-only so
 * React escapes it.
 */
export function mentionExcerptSegments(
  excerpt: string,
  labels: readonly string[],
): MentionExcerptSegment[] {
  if (excerpt === "") return [];
  const candidates = [...new Set(labels.map((label) => label.trim()))]
    .filter((label) => label !== "")
    .sort((left, right) => right.length - left.length);
  if (candidates.length === 0) return [{ text: excerpt, you: false }];

  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_@])@(?:${candidates
      .map(escapeRegExp)
      .join("|")})(?![\\p{L}\\p{N}_-])`,
    "giu",
  );
  const segments: MentionExcerptSegment[] = [];
  let cursor = 0;
  for (const match of excerpt.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      segments.push({ text: excerpt.slice(cursor, start), you: false });
    }
    segments.push({ text: "", you: true });
    cursor = start + match[0].length;
  }
  if (cursor < excerpt.length) {
    segments.push({ text: excerpt.slice(cursor), you: false });
  }
  return segments;
}

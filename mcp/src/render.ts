/**
 * Markdown renderers for the domain objects. Kept in one place so `get_board`,
 * `get_card`, `search_cards` and the activity feeds speak the same visual
 * language (headers, id in parentheses, badges) instead of drifting apart.
 */

import type {
  ActivityFeedEntry,
  AttachmentDto,
  Board,
  BoardMemberDto,
  BoardShareDto,
  BoardSummary,
  Card,
  CommentDto,
  Epic,
  Label,
} from "@janosik/shared";
import {
  boardEpicProgress,
  DEFAULT_CARD_PRIORITY,
  DEFAULT_COMMENT_KIND,
  epicOf,
  formatEpicIssueKey,
} from "@janosik/shared";

import { bullets, code, formatTimestamp } from "./format.js";

type EpicReference = Pick<Epic, "id" | "title" | "issueNumber">;

function epicTitle(epic: EpicReference): string {
  return epic.issueNumber === undefined
    ? epic.title
    : `${formatEpicIssueKey(epic.issueNumber)} ${epic.title}`;
}

function labelsById(labels: Label[]): Map<string, Label> {
  return new Map(labels.map((label) => [label.id, label]));
}

/** The card fields that drive its face badges, shared by boards and pages. */
export interface BadgeFace {
  priority?: Card["priority"];
  dueDate?: number;
  assigneeId?: string;
  claimedBy?: string;
  labelIds: string[];
  checklists?: Card["checklists"];
  /** Pre-computed counts for a read-model summary card. */
  checklist?: { done: number; total: number };
  archivedAt?: number;
  /** Archive flag for a read-model summary card (it has no archivedAt). */
  archived?: boolean;
  links?: Card["links"];
  /** Pre-computed count for a read-model summary card. */
  linkCount?: number;
  blocked?: boolean;
}

/** The badges a card carries on its face, as a short bracketed suffix. */
function faceBadges(face: BadgeFace, labels: Map<string, Label>): string {
  const parts: string[] = [];
  const priority = face.priority ?? DEFAULT_CARD_PRIORITY;
  if (priority !== DEFAULT_CARD_PRIORITY) parts.push(priority);
  if (face.dueDate !== undefined) {
    parts.push(`due ${formatTimestamp(face.dueDate)}`);
  }
  if (face.assigneeId) parts.push(`@${face.assigneeId}`);
  if (face.claimedBy) parts.push(`claimed @${face.claimedBy}`);
  if (face.blocked === true) parts.push("blocked");
  if (face.labelIds.length > 0) {
    const names = face.labelIds.map((id) => labels.get(id)?.name ?? id);
    parts.push(names.join(", "));
  }
  const checklist = checklistText(face);
  if (checklist) parts.push(checklist);
  if (face.archived === true || face.archivedAt !== undefined) {
    parts.push("archived");
  }
  const linkCount = face.linkCount ?? face.links?.length ?? 0;
  if (linkCount > 0) parts.push(`${linkCount} link(s)`);
  return parts.length > 0 ? ` [${parts.join("; ")}]` : "";
}

function cardBadges(card: Card, labels: Map<string, Label>): string {
  return faceBadges(card, labels);
}

function checklistText(face: BadgeFace): string | null {
  if (face.checklists && face.checklists.length > 0) {
    let done = 0;
    let total = 0;
    for (const list of face.checklists) {
      for (const item of list.items) {
        total += 1;
        if (item.done) done += 1;
      }
    }
    return total > 0 ? `${done}/${total}` : null;
  }
  if (face.checklist && face.checklist.total > 0) {
    return `${face.checklist.done}/${face.checklist.total}`;
  }
  return null;
}

/** One board-list row. */
export function renderBoardSummaries(boards: BoardSummary[]): string {
  if (boards.length === 0) return "No boards yet.";
  const lines = boards.map((board) => {
    const archived = board.archivedAt !== undefined ? " (archived)" : "";
    return `${board.title}${archived} — ${code(board.id)} · ${board.role} · ${board.counters.columns} col / ${board.counters.cards} cards`;
  });
  return `# Boards (${boards.length})\n\n${bullets(lines)}`;
}

function cardTitleWithKey({
  issueKey,
  title,
}: {
  issueKey?: string;
  title: string;
}): string {
  if (issueKey === undefined) return title;
  const text = title.trimStart();
  const startsWithKey =
    text.slice(0, issueKey.length).toUpperCase() === issueKey.toUpperCase() &&
    !/[\p{L}\p{N}]/u.test(text[issueKey.length] ?? "");
  return startsWithKey ? title : `${issueKey} ${title}`;
}

/** A full board: columns, their cards, labels and a summary header. */
export function renderBoard(
  board: Board,
  progress = boardEpicProgress(board),
  columnWip: Readonly<Record<string, { current: number }>> = {},
): string {
  const labels = labelsById(board.labels);
  const epics = new Map(board.epics?.map((epic) => [epic.id, epic]));
  const allCards = Object.values(board.cards);
  const archived = allCards.filter((card) => card.archivedAt !== undefined);
  const header =
    `# ${board.title}\n\n` +
    `${code(board.id)} · ${board.columns.length} column(s), ` +
    `${allCards.length - archived.length} card(s)` +
    (archived.length > 0 ? `, ${archived.length} archived` : "");

  const columns = board.columns.map((column) => {
    const wip =
      column.wipLimit !== undefined
        ? ` — WIP ${columnWip[column.id]?.current ?? column.cardIds.length}/${column.wipLimit}`
        : "";
    const cards = column.cardIds
      .map((id) => board.cards[id])
      .filter((card): card is Card => card !== undefined)
      .map((card) => {
        const epic =
          card.epicId === undefined ? undefined : epics.get(card.epicId);
        const membership = epic ? ` [epic: ${epicTitle(epic)}]` : "";
        return `${cardTitleWithKey(card)}${cardBadges(card, labels)}${membership} — ${code(card.id)}`;
      });
    return `## ${column.title}${wip}\n${code(column.id)}\n\n${bullets(cards, "_(empty)_")}`;
  });

  const labelList =
    board.labels.length > 0
      ? `\n\n## Labels\n\n${bullets(
          board.labels.map(
            (label) => `${label.name} (${label.color}) — ${code(label.id)}`,
          ),
        )}`
      : "";

  const archive =
    archived.length > 0
      ? `\n\n## Archived (${archived.length})\n\n${bullets(
          archived.map(
            (card) => `${cardTitleWithKey(card)} — ${code(card.id)}`,
          ),
        )}`
      : "";

  const epicList = board.epics?.length
    ? `\n\n## Epics\n\n${bullets(
        board.epics.map((epic) => {
          const count = progress.get(epic.id);
          return `${epicTitle(epic)} (${epic.status}, ${count?.done ?? 0}/${count?.total ?? 0} done) — ${code(epic.id)}`;
        }),
      )}`
    : "";

  return `${header}\n\n${columns.join("\n\n")}${epicList}${labelList}${archive}`;
}

/** One card on a paged board read. */
export interface BoardPageCardFace extends BadgeFace {
  id: string;
  title: string;
  columnId: string;
  issueKey?: string;
  epicId?: string;
}

/** A bounded page of a board read (see `board-page.ts`). */
export interface BoardPageView {
  board: { id: string; title: string };
  columns: Array<{
    id: string;
    title: string;
    count: number;
    wipLimit?: number | null;
  }>;
  cards: BoardPageCardFace[];
  labels: Label[];
  epics?: EpicReference[];
  detail: "summary" | "full";
  count: number;
  total: number;
  nextCursor: string | null;
  reducedCardIds: string[];
  omittedMetadata?: { labels: number; epics: number; workflow: boolean };
  scope: {
    columnId: string | null;
    epicId: string | null;
    includeArchived: boolean;
  };
}

/**
 * One card line on a page: key, title, badges, epic membership and id.
 */
function pageCardLine(
  card: BoardPageCardFace,
  labels: Map<string, Label>,
  epics: Map<string, EpicReference>,
): string {
  const epic = card.epicId === undefined ? undefined : epics.get(card.epicId);
  const membership = epic ? ` [epic: ${epicTitle(epic)}]` : "";
  return `${cardTitleWithKey(card)}${faceBadges(card, labels)}${membership} — ${code(card.id)}`;
}

/**
 * A page of a board: metadata, the cards returned in board order and an
 * explicit next cursor. Unlike `renderBoard`, columns are not expanded per
 * page card and a column with no cards on this page is not shown as empty.
 */
export function renderBoardPage(view: BoardPageView): string {
  const labels = labelsById(view.labels);
  const epics = new Map(view.epics?.map((epic) => [epic.id, epic]));
  const byColumn = new Map<string, BoardPageCardFace[]>();
  const isArchived = (card: BoardPageCardFace) =>
    card.archived === true || card.archivedAt !== undefined;
  for (const card of view.cards) {
    if (isArchived(card)) continue;
    const list = byColumn.get(card.columnId) ?? [];
    list.push(card);
    byColumn.set(card.columnId, list);
  }
  const archived = view.cards.filter(isArchived);
  const columnIds = new Set(view.columns.map((column) => column.id));
  const loose = view.cards.filter(
    (card) => !isArchived(card) && !columnIds.has(card.columnId),
  );
  const columnLine = view.columns
    .map((column) => `${column.title} ${column.count}`)
    .join(" · ");
  const scope: string[] = [];
  if (view.scope.columnId !== null) {
    scope.push(
      `column: ${view.columns.find((column) => column.id === view.scope.columnId)?.title ?? view.scope.columnId}`,
    );
  }
  if (view.scope.epicId !== null) {
    scope.push(
      `epic: ${epics.get(view.scope.epicId)?.title ?? view.scope.epicId}`,
    );
  }
  if (view.scope.includeArchived) scope.push("including archived");
  const header =
    `# ${view.board.title}\n\n` +
    `${code(view.board.id)} · ${view.columns.length} column(s) · ` +
    `${view.total} card(s) · detail: ${view.detail} · page: ${view.count}` +
    (scope.length > 0 ? ` · ${scope.join(" · ")}` : "") +
    (columnLine !== "" ? `\n\n${columnLine}` : "");

  const sections = view.columns.flatMap((column) => {
    const cards = byColumn.get(column.id) ?? [];
    if (cards.length === 0) return [];
    const wip =
      column.wipLimit !== undefined && column.wipLimit !== null
        ? ` — WIP ${column.count}/${column.wipLimit}`
        : "";
    return [
      `## ${column.title} (${column.count})${wip}\n${code(column.id)}\n\n${bullets(
        cards.map((card) => pageCardLine(card, labels, epics)),
      )}`,
    ];
  });
  if (loose.length > 0) {
    sections.push(
      `## Other (${loose.length})\n\n${bullets(
        loose.map((card) => pageCardLine(card, labels, epics)),
      )}`,
    );
  }
  if (archived.length > 0) {
    const titleOf = new Map(
      view.columns.map((column) => [column.id, column.title]),
    );
    sections.push(
      `## Archived (${archived.length})\n\n${bullets(
        archived.map((card) => {
          const from = titleOf.get(card.columnId);
          return (
            pageCardLine(card, labels, epics) +
            (from !== undefined ? ` [from: ${from}]` : "")
          );
        }),
      )}`,
    );
  }

  const body =
    sections.length > 0 ? sections.join("\n\n") : "_(no cards on this page)_";
  const more =
    view.nextCursor !== null
      ? ` · next_cursor = ${code(view.nextCursor)}`
      : " · end";
  const footer = `\n\n_showing ${view.count} of ${view.total}${more}_`;
  const reduced =
    view.reducedCardIds.length > 0
      ? `\n\n_${view.reducedCardIds.length} card(s) shown as summary because ` +
        "the full document exceeds the page budget — read them with " +
        "janosik_get_card._"
      : "";
  const metadata =
    view.omittedMetadata === undefined
      ? ""
      : `\n\n_Omitted ${view.omittedMetadata.labels} label(s), ` +
        `${view.omittedMetadata.epics} epic(s)` +
        (view.omittedMetadata.workflow ? ", and the workflow" : "") +
        " to fit the page._";
  return `${header}\n\n${body}${footer}${reduced}${metadata}`;
}

/** A single card in full: fields, description, checklists and links. */
export function renderCard(
  card: Card,
  board: Pick<Board, "labels" | "epics">,
): string {
  const byId = labelsById(board.labels);
  const epic = epicOf(board, card.epicId);
  const lines: string[] = [
    `# ${card.title}`,
    "",
    `${code(card.id)}${card.issueKey !== undefined ? ` · ${card.issueKey}` : ""}`,
    `- priority: ${card.priority ?? DEFAULT_CARD_PRIORITY}`,
    `- due: ${formatTimestamp(card.dueDate)}`,
    `- assignee: ${card.assigneeId ?? "—"}`,
    `- claimed: ${
      card.claimedBy
        ? `@${card.claimedBy} until ${formatTimestamp(card.leaseUntil)}`
        : "—"
    }`,
    `- labels: ${
      card.labelIds.length > 0
        ? card.labelIds.map((id) => byId.get(id)?.name ?? id).join(", ")
        : "—"
    }`,
    `- created: ${formatTimestamp(card.createdAt)}`,
    `- updated: ${formatTimestamp(card.updatedAt)}`,
  ];
  if (epic) lines.push(`- epic: ${epic.title} (${code(epic.id)})`);
  if (card.archivedAt !== undefined) lines.push("- archived: yes");
  if (card.description) lines.push("", "## Description", "", card.description);

  if (card.acceptanceCriteria && card.acceptanceCriteria.length > 0) {
    lines.push("", "## Acceptance criteria");
    lines.push(bullets(card.acceptanceCriteria));
  }
  if (card.definitionOfDone && card.definitionOfDone.length > 0) {
    lines.push("", "## Definition of done");
    lines.push(bullets(card.definitionOfDone));
  }

  if (card.checklists && card.checklists.length > 0) {
    lines.push("", "## Checklists");
    for (const list of card.checklists) {
      lines.push("", `### ${list.title} — ${code(list.id)}`);
      lines.push(
        bullets(
          list.items.map(
            (item) =>
              `${item.done ? "[x]" : "[ ]"} ${item.text} — ${code(item.id)}`,
          ),
          "_(no items)_",
        ),
      );
    }
  }
  if (card.links && card.links.length > 0) {
    lines.push("", "## Links");
    lines.push(
      bullets(
        card.links.map(
          (link) =>
            `${link.type} → ${code(link.targetCardId)} — ${code(link.id)}`,
        ),
      ),
    );
  }
  return lines.join("\n");
}

export function renderMembers(members: BoardMemberDto[]): string {
  if (members.length === 0) return "No members.";
  return `# Members (${members.length})\n\n${bullets(
    members.map(
      (member) =>
        `${member.displayName ?? member.email} <${member.email}> — ${member.role}` +
        (member.expiresAt
          ? ` (expires ${formatTimestamp(member.expiresAt)})`
          : "") +
        ` — ${code(member.userId)}`,
    ),
  )}`;
}

export function renderComments(
  comments: CommentDto[],
  nextCursor: string | null,
): string {
  if (comments.length === 0) return "No comments.";
  const lines = comments.map((comment) => {
    const kind =
      comment.kind !== DEFAULT_COMMENT_KIND ? ` [${comment.kind}]` : "";
    return `${formatTimestamp(comment.createdAt)} · ${comment.authorId} · ${code(comment.id)}${kind}\n  ${comment.text}`;
  });
  const more = nextCursor
    ? `\n\n_more: next_cursor = ${code(nextCursor)}_`
    : "";
  return `# Comments (${comments.length})\n\n${bullets(lines)}${more}`;
}

export function renderActivity(
  entries: ActivityFeedEntry[],
  nextCursor: string | null,
): string {
  if (entries.length === 0) return "No activity.";
  const lines = entries.map((entry) => {
    const changes = entry.changes
      ?.map(
        (change) =>
          `${change.field}: ${change.from ?? "—"} → ${change.to ?? "—"}`,
      )
      .join("; ");
    const detail = changes
      ? ` (${changes})`
      : entry.detail
        ? ` — ${entry.detail}`
        : "";
    const card = entry.cardId ? ` card ${code(entry.cardId)}` : "";
    return `${formatTimestamp(entry.at)} · ${entry.actorId} · ${entry.type}${card}${detail}`;
  });
  const more = nextCursor
    ? `\n\n_more: next_cursor = ${code(nextCursor)}_`
    : "";
  return `# Activity (${entries.length})\n\n${bullets(lines)}${more}`;
}

export function renderShares(
  shares: BoardShareDto[],
  urlFor: (token: string) => string,
): string {
  if (shares.length === 0) return "No share links.";
  return `# Share links (${shares.length})\n\n${bullets(
    shares.map((share) => {
      const state = share.revokedAt ? "revoked" : "active";
      return `${share.mode} · ${state} · ${share.views} views · ${urlFor(share.token)} — ${code(share.id)}`;
    }),
  )}`;
}

export function renderAttachments(attachments: AttachmentDto[]): string {
  if (attachments.length === 0) return "No attachments.";
  return `# Attachments (${attachments.length})\n\n${bullets(
    attachments.map(
      (file) =>
        `${file.fileName} (${file.mimeType}, ${file.sizeBytes} bytes)` +
        `${file.transcodeStatus !== "none" ? ` · ${file.transcodeStatus}` : ""} — ${code(file.id)}`,
    ),
  )}`;
}

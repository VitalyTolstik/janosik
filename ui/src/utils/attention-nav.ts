import type { AttentionNotificationDto, BoardRole } from "@janosik/shared";

import { appPath } from "./app-path";
import { accountHref, accountPath, type AccountSection } from "./account-nav";
import { routes } from "@/routes";

import { cardHref, cardPath } from "./card-nav";

/**
 * Where one attention row leads (TASK-177.6).
 *
 * `data` is deliberately a small, non-sensitive record. Only the fields with
 * a known meaning are read; a row whose context is missing or malformed gets
 * no link at all rather than a dead link to nowhere.
 */
export type AttentionLinkKind = "card" | "approval" | "board" | "account";

export interface AttentionLinkTarget {
  kind: AttentionLinkKind;
  /** Router-relative path for the SPA navigation. */
  path: string;
  /** Site-root-relative href for the anchor (deploy base included). */
  href: string;
}

/** Fields attentionTarget reads; `cardState`/`boardArchived` are INBOX-11. */
export interface AttentionTargetItem {
  type: AttentionNotificationDto["type"];
  boardId: string | null;
  data: Record<string, unknown> | null;
  cardId?: string | null;
  cardState?: AttentionNotificationDto["cardState"];
  boardArchived?: boolean;
}

/** The current location the bell is open over. */
export interface AttentionLocation {
  pathname: string;
  search: string;
}

function stringField(
  data: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = data?.[key];
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Approvals authority is the `/agents` Attention queue (INBOX-03): the board
 * scope narrows it to this board, and an optional approval id focuses the
 * exact request. The inbox never duplicates approve/reject controls.
 */
export function approvalPath(
  boardId: string,
  approvalId: string | null,
): string {
  const search = new URLSearchParams({ section: "attention", board: boardId });
  if (approvalId !== null) search.set("approval", approvalId);
  return `${routes.agents}?${search.toString()}`;
}

function cardTarget(
  boardId: string,
  cardId: string,
  commentId: string | null = null,
): AttentionLinkTarget {
  if (commentId === null) {
    return {
      kind: "card",
      path: cardPath(boardId, cardId),
      href: cardHref(boardId, cardId),
    };
  }
  // TASK-177.12: a mention opens the exact comment. `BoardSection` already
  // reads `?comment=` and hands it to `CardComments` as a focus id.
  const query = new URLSearchParams({ card: cardId, comment: commentId });
  const path = `/board/${boardId}?${query.toString()}`;
  return {
    kind: "card",
    path,
    href: appPath(path),
  };
}

function boardTarget(
  boardId: string,
  query?: URLSearchParams,
): AttentionLinkTarget {
  const suffix = query === undefined ? "" : `?${query.toString()}`;
  const path = `${routes.board(boardId)}${suffix}`;
  return { kind: "board", path, href: appPath(path) };
}

/**
 * INBOX-11: an archived board is only routable through an explicit
 * `?card=`/`?archived=1` deep link. Prefer the card when the row has one;
 * a multi-card assignment batch uses `archived=1` so its copy-link still
 * opens the read-only board instead of being redirected home.
 */
function archivedBoardTarget(
  boardId: string,
  cardId: string | null,
  options: { commentId?: string | null; assigneeId?: string | null } = {},
): AttentionLinkTarget {
  const query = new URLSearchParams();
  if (cardId !== null) query.set("card", cardId);
  else query.set("archived", "1");
  if (options.commentId != null) query.set("comment", options.commentId);
  if (options.assigneeId != null) query.set("f.assignee", options.assigneeId);
  return boardTarget(boardId, query);
}

function accountTarget(
  location: AttentionLocation,
  section: AccountSection,
): AttentionLinkTarget {
  return {
    kind: "account",
    path: accountPath(location.pathname, location.search, section),
    href: accountHref(location.pathname, location.search, section),
  };
}

/**
 * Resolve one row to its real destination. `location` is the current page:
 * the account panel has no route of its own, so its link stays where the
 * bell is open and keeps that page's filters. `role` is the caller's role on
 * the row's board — only an ADMIN can open the approvals tab, because the
 * control dialog intentionally shows Pause to everyone else.
 */
export function attentionTarget(
  item: AttentionTargetItem,
  location: AttentionLocation,
  role: BoardRole | undefined,
): AttentionLinkTarget | null {
  const boardId = item.boardId;
  const cardId = item.cardId ?? stringField(item.data, "cardId");
  const cardDeleted = item.cardState === "deleted";
  const boardArchived = item.boardArchived === true;

  if (
    item.type === "agent.blocked" ||
    item.type === "agent.needs_human" ||
    item.type === "claim.expired" ||
    item.type === "comment.mention"
  ) {
    if (boardId === null || cardId === null) return null;
    // INBOX-11: a deleted card is a tombstone, never a navigation target. The
    // row stays readable, but opening it cannot resolve a card.
    if (cardDeleted) return null;
    // An archived board is read-only but still reachable through the explicit
    // card deep link that `BoardContext` permits.
    if (boardArchived) {
      return archivedBoardTarget(boardId, cardId, {
        commentId:
          item.type === "comment.mention"
            ? stringField(item.data, "commentId")
            : null,
      });
    }
    return cardTarget(
      boardId,
      cardId,
      item.type === "comment.mention"
        ? stringField(item.data, "commentId")
        : null,
    );
  }

  if (item.type === "card.assigned") {
    if (boardId === null) return null;
    if (cardDeleted) return null;
    const assigneeId = stringField(item.data, "assigneeId");
    // A single assignment opens that card. A coalesced batch has no single
    // card to focus, so the board filter lists exactly the cards now assigned
    // to the recipient (TASK-177.20). Archived boards use the safe
    // `?card=`/`?archived=1` route so the destination is not redirected home.
    if (boardArchived) {
      return archivedBoardTarget(boardId, cardId, { assigneeId });
    }
    if (cardId !== null) return cardTarget(boardId, cardId);
    if (assigneeId === null) return null;
    const query = new URLSearchParams({ "f.assignee": assigneeId });
    return boardTarget(boardId, query);
  }

  if (item.type.startsWith("approval.")) {
    if (boardId === null) return null;
    if (role === "ADMIN") {
      const approvalId = stringField(item.data, "approvalId");
      const path = approvalPath(boardId, approvalId);
      return { kind: "approval", path, href: appPath(path) };
    }
    // `AgentControlDialog` opens Pause for a non-admin even when asked for
    // the approvals tab, so a non-admin gets the board instead of a
    // misleading approvals deep link. Approval payloads do not carry a
    // card id, so there is no card destination to offer here.
    return boardTarget(boardId);
  }

  if (item.type === "quota.exceeded") {
    // A board/plan limit raised while creating a board has no board yet.
    if (boardId === null) return accountTarget(location, "profile");
    return boardTarget(boardId);
  }

  if (item.type === "token.revoked") return accountTarget(location, "tokens");

  return null;
}

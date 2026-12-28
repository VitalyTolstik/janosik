import type {
  Board,
  BoardAction,
  JournalEntityKind,
  JournalEntityRef,
} from "@janosik/shared";
import type { LoggedRequest, RequestLogEntry } from "./request-log";
import { domainLinks, domainTargets } from "./journal-domains";
import {
  JournalLinks,
  addReturned,
  boardContents,
  collections,
  entityRef,
  noteFacts,
  object,
} from "./journal-links";

export {
  JournalLinks,
  addReturned,
  boardResponseLinks,
  commandRef,
  entityRef,
  noteEntity,
  noteFacts,
  searchRef,
  useJournalNamespace,
} from "./journal-links";

type Kind = JournalEntityKind;

const touched: ReadonlyMap<string, Kind> = new Map([
  ["board", "board"],
  ["column", "column"],
  ["epic", "epic"],
  ["card", "card"],
  ["label", "label"],
  ["checklist", "checklist"],
  ["checklistItem", "item"],
]);

/** Use normalized, persisted changes rather than the submitted mutation.
 * Both snapshots are needed for removal, moves, and association changes. */
export function commandLinks(
  links: JournalLinks,
  before: Board,
  after: Board,
  touches: string[],
  action: BoardAction,
  commandId: string,
  runId?: string | null,
) {
  const boardId = before.id;
  links.add("board", boardId, "scope", boardId);
  links.add("command", commandId, "target", boardId);
  links.add("run", runId, "parent", boardId);
  if (
    action.type === "SET_CARD_LABEL" &&
    before.labels.some((l) => l.id === action.labelId)
  )
    links.add("label", action.labelId, "target", boardId);
  if (
    action.type === "DUPLICATE_CARD" &&
    Object.hasOwn(before.cards, action.cardId)
  ) {
    links.add(
      "card",
      action.cardId,
      "source",
      boardId,
      before.cards[action.cardId].issueKey,
    );
  }
  if (action.type === "ADD_CARD_LINK" || action.type === "REMOVE_CARD_LINK") {
    const card = (action.type === "ADD_CARD_LINK" ? after : before).cards[
      action.cardId
    ];
    const link = card?.links?.find((l) => l.id === action.linkId);
    if (link) {
      links.add("link", link.id, "target", boardId);
      links.add(
        "card",
        link.targetCardId,
        "destination",
        boardId,
        before.cards[link.targetCardId]?.issueKey,
      );
    }
  }
  if (action.type === "DUPLICATE_COLUMN") {
    const source = before.columns.find((c) => c.id === action.columnId);
    if (source) {
      links.add("column", source.id, "source", boardId);
      if (
        !before.columns.some((c) => c.id === action.newColumnId) &&
        after.columns.some((c) => c.id === action.newColumnId)
      )
        links.add("column", action.newColumnId, "destination", boardId);
      for (const id of source.cardIds)
        if (Object.hasOwn(before.cards, id))
          links.add("card", id, "source", boardId, before.cards[id].issueKey);
    }
  }
  const cards = new Set<string>();
  const epics = new Set<string>();
  for (const token of touches) {
    const colon = token.indexOf(":");
    const kind = touched.get(token.slice(0, colon));
    if (colon < 1 || !kind) continue;
    const id = token.slice(colon + 1);
    if (kind === "card") cards.add(id);
    else if (kind === "epic") epics.add(id);
    else links.add(kind, id, "target", boardId);
  }
  for (const id of cards) {
    const prev = Object.hasOwn(before.cards, id) ? before.cards[id] : undefined;
    const next = Object.hasOwn(after.cards, id) ? after.cards[id] : undefined;
    links.add("card", id, "target", boardId, next?.issueKey ?? prev?.issueKey);
    for (const card of [prev, next]) {
      if (!card) continue;
      if (
        !prev ||
        !next ||
        action.type === "SET_CARD_LABEL" ||
        action.type === "DELETE_LABEL" ||
        action.type === "RESTORE_LABEL"
      ) {
        for (const label of card.labelIds ?? [])
          if (
            !prev ||
            !next ||
            prev.labelIds.includes(label) !== next.labelIds.includes(label)
          )
            links.add("label", label, "target", boardId);
      }
      for (const check of card.checklists ?? []) {
        if (
          !prev ||
          !next ||
          ("checklistId" in action && action.checklistId === check.id) ||
          (action.type === "RESTORE_CHECKLIST" &&
            (check.id === action.checklist.id ||
              prev.checklists?.findIndex((list) => list.id === check.id) !==
                next.checklists?.findIndex((list) => list.id === check.id)))
        ) {
          links.add("checklist", check.id, "parent", boardId);
          if (
            !prev ||
            !next ||
            action.type === "DELETE_CHECKLIST" ||
            (action.type === "RESTORE_CHECKLIST" &&
              action.checklist.id === check.id)
          )
            for (const item of check.items)
              links.add("item", item.id, "target", boardId);
        }
      }
      if (card?.epicId) epics.add(card.epicId);
      if (card?.assigneeId)
        links.add("user", card.assigneeId, "target", boardId);
    }
  }
  const moving =
    action.type === "MOVE_CARD" ||
    action.type === "DUPLICATE_CARD" ||
    action.type === "MOVE_COLUMN";
  for (const [board, role] of [
    [before, "source"],
    [after, "destination"],
  ] as const) {
    for (const column of board.columns) {
      if (column.cardIds.some((id) => cards.has(id)))
        links.add("column", column.id, moving ? role : "parent", boardId);
    }
    for (const epic of board.epics ?? []) {
      if (epics.has(epic.id))
        links.add(
          "epic",
          epic.id,
          "target",
          boardId,
          epic.issueNumber ? "EP-" + epic.issueNumber : undefined,
        );
    }
  }
  for (const id of epics) links.add("epic", id, "target", boardId);
  return links;
}

export function replayLinks(
  links: JournalLinks,
  boardId: string,
  id: string,
  touches: string[],
  runId: string | null,
) {
  links.add("board", boardId, "scope", boardId);
  links.add("command", id, "target", boardId);
  links.add("run", runId, "parent", boardId);
  for (const token of touches) {
    const colon = token.indexOf(":");
    const kind = touched.get(token.slice(0, colon));
    if (colon > 0 && kind)
      links.add(kind, token.slice(colon + 1), "target", boardId);
  }
}

/** Restore only relations proven by the original, board-scoped command.
 * Touches describe writes, so they omit read-only sources and link targets.
 * A stored no-op has no such proof, even if its payload names a real ID. */
export function storedCommandLinks(
  links: JournalLinks,
  boardId: string,
  stored: {
    id: string;
    boardId: string;
    touches: string[];
    runId: string | null;
    payload: unknown;
  },
  removed?: import("./journal-replay").RemovedLink,
) {
  if (stored.boardId !== boardId) return;
  const { id, touches, runId } = stored;
  replayLinks(links, boardId, id, touches, runId);
  const action = object(stored.payload);
  if (!action || (action.boardId !== undefined && action.boardId !== boardId))
    return;
  const wrote = (kind: string, value: unknown) =>
    typeof value === "string" && touches.includes(kind + ":" + value);
  if (
    action.type === "DUPLICATE_COLUMN" &&
    wrote("column", action.newColumnId)
  ) {
    links.add("column", action.columnId, "source", boardId);
    links.add("column", action.newColumnId, "destination", boardId);
  }
  if (action.type === "DUPLICATE_CARD" && wrote("card", action.newCardId))
    links.add("card", action.cardId, "source", boardId);
  if (!wrote("card", action.cardId)) return;
  switch (action.type) {
    case "ADD_CARD_LINK":
      links.add("link", action.linkId, "target", boardId);
      links.add("card", action.targetCardId, "destination", boardId);
      break;
    case "REMOVE_CARD_LINK":
      links.add("link", action.linkId, "target", boardId);
      if (
        removed &&
        typeof action.linkId === "string" &&
        removed.ref === entityRef("link", action.linkId)
      )
        links.addRecordedDestination(removed.destination, boardId, removed.key);
      break;
    case "SET_CARD_LABEL":
      links.add("label", action.labelId, "target", boardId);
      break;
    case "MOVE_CARD":
      if (wrote("column", action.fromColumnId))
        links.add("column", action.fromColumnId, "source", boardId);
      if (wrote("column", action.toColumnId))
        links.add("column", action.toColumnId, "destination", boardId);
      break;
  }
}

const typedParams: Partial<Record<string, Kind>> = {
  cardId: "card",
  epicId: "epic",
  userId: "user",
  approvalId: "approval",
  runId: "run",
  memberId: "member",
  attachmentId: "attachment",
  sessionId: "session",
  labelId: "label",
  commentId: "comment",
  shareId: "share",
};
const rootTypes: ReadonlyMap<string, Kind> = new Map([
  ["boards", "board"],
  ["boards/deleted", "board"],
  ["cards", "card"],
  ["attachments", "attachment"],
  ["comments", "comment"],
  ["admins", "admin"],
  ["masters", "admin"],
  ["users", "user"],
  ["exports", "export"],
  ["sessions", "session"],
  ["tokens", "token"],
  ["shares", "share"],
  ["announcements", "announcement"],
  ["invitations", "invitation"],
  ["users/me/export", "export"],
  ["users/me/notifications", "notification"],
  ["users/me/tokens", "token"],
]);

/** Use the authenticated principal, even if a command executes as a board owner. */
export function actorLinks(
  links: JournalLinks,
  req: LoggedRequest,
  actor: Pick<RequestLogEntry, "actorType" | "actorId">,
  board?: string,
) {
  links.add(
    actor.actorType === "admin" ? "admin" : "user",
    actor.actorId,
    "actor",
    board,
  );
  links.add("token", req.auth?.apiTokenId, "actor", board);
  links.add(
    "session",
    req.agentSession?.id ?? req.auth?.agentSessionId,
    "actor",
    board,
  );
  if (req.auth?.impersonatedBy) links.add("user", req.user?.id, "scope", board);
  links.add(
    "session",
    req.adminSession?.familyId ?? req.auth?.sessionFamilyId,
    "actor",
    board,
  );
  return actor.actorType;
}

export function requestLinks(
  req: LoggedRequest,
  entry: RequestLogEntry,
  returned: JournalLinks,
  captured?: Map<string, JournalEntityRef>,
) {
  const links = new JournalLinks(new Map(captured));
  domainTargets(links, req, entry);
  const board = req.boardMembership?.boardId ?? req.share?.boardId;
  if (req.share) links.add("share", req.share.id, "scope", board);
  const route = entry.context?.route?.replace(/^admin\//, "");
  const confirmed =
    entry.status >= 200 &&
    entry.status < 400 &&
    entry.code !== "client_disconnected" &&
    entry.code !== "transfer_failed";
  actorLinks(links, req, entry, board);
  links.add("board", board, "scope", board);
  if (!confirmed) {
    // A matched version comes from the authenticated server-side entity map.
    if (board && entry.context?.currentVersion !== undefined)
      links.add("card", entry.context.cardId, "target", board);
    return links;
  }
  if (route) {
    for (const segment of route.split("/")) {
      if (!segment.startsWith(":")) continue;
      const name = segment.slice(1);
      const kind =
        name === "id"
          ? rootTypes.get(route.split("/:id")[0])
          : typedParams[name];
      // Master card mutations use commandLinks under the owner's lock.
      // Detail reads carry their verified board in the returned DTO.
      if (
        kind === "card" &&
        !board &&
        /^admin\/cards\/:id(\/(detail|archive|unarchive))?$/.test(
          entry.context?.route ?? "",
        )
      )
        continue;
      if (kind && entry.method !== "DELETE" && entry.status !== 204)
        links.add(
          kind,
          req.params?.[name],
          kind === "board" ? "scope" : "target",
          board,
        );
    }
    if (
      entry.context?.route?.startsWith("admin/") &&
      /^(settings|flags|ops|email-settings|oauth-providers|throttle-settings)(\/|$)/.test(
        route,
      )
    ) {
      links.add("settings", route.split("/")[0], "target");
    }
  }
  if (
    entry.method !== "HEAD" &&
    entry.status < 300 &&
    entry.status !== 204 &&
    entry.status !== 205
  )
    for (const [k, v] of returned.refs) links.refs.set(k, v);
  return links;
}

const responseKinds: [RegExp, Kind][] = [
  [/^boards(?:\/import)?$/, "board"],
  [/^users\/me\/tokens$/, "token"],
  [
    /^users\/me\/export(?:\/latest|\/:id)?$|^admin\/users\/:id\/export$|^admin\/exports$/,
    "export",
  ],
  [/^boards\/:id\/agent-sessions(?:\/:sessionId)?$/, "session"],
  [/^boards\/:id\/approvals(?:\/:approvalId)?$/, "approval"],
  [/^boards\/:id\/runs$/, "run"],
  [/^boards\/:id\/shares$/, "share"],
  [/^boards\/:id\/members$/, "member"],
  [/^boards\/:id\/invitations$/, "invitation"],
  [/^cards\/:cardId\/comments$/, "comment"],
  [/^cards\/:cardId\/attachments$/, "attachment"],
  [/^users\/me$|^admin\/users$/, "user"],
  [/^admin\/boards$/, "board"],
  [/^admin\/demo(?:\/start|\/stop)?$/, "demo"],
  [/^announcements$/, "announcement"],
];

export function responseLinks(request: LoggedRequest, value: unknown) {
  const result = new JournalLinks();
  const template = request.route?.path;
  if (typeof template !== "string" || !template.startsWith("/api/v1/"))
    return result;
  const route = template.slice(8);
  if (
    route.startsWith("admin/observability/") ||
    route.startsWith("agent-diagnostics/")
  )
    return result;
  const board = request.boardMembership?.boardId ?? request.share?.boardId;
  domainLinks(result, request, route, value);
  const kind = responseKinds.find(([pattern]) => pattern.test(route))?.[1];
  if (kind)
    for (const item of Array.isArray(value) ? value : [value])
      addReturned(result, kind, item, board);
  if (
    route === "boards/:id/commands" &&
    request.method === "GET" &&
    Array.isArray(value)
  ) {
    for (const event of value) {
      const command = object(event);
      result.add("command", command?.commandId, "returned", board);
      result.add("run", command?.runId, "parent", board);
      if (!Array.isArray(command?.touches)) continue;
      for (const token of command.touches) {
        if (typeof token !== "string") continue;
        const pos = token.indexOf(":");
        const kind = touched.get(token.slice(0, pos));
        if (pos > 0 && kind)
          result.add(kind, token.slice(pos + 1), "returned", board);
      }
    }
  }
  if (
    route === "boards/:id/labels/:labelId/assignments" ||
    route === "boards/:id/deleted"
  ) {
    if (
      request.method !== "GET" ||
      !board ||
      (request.params?.id !== undefined && request.params.id !== board)
    )
      return result;
    if (
      route === "boards/:id/labels/:labelId/assignments" &&
      Array.isArray(value)
    ) {
      for (const assignment of value) {
        const row = object(assignment);
        if (row && (row.boardId === undefined || row.boardId === board))
          result.add("card", row.cardId, "returned", board);
      }
    }
    if (route === "boards/:id/deleted") {
      const items = object(value)?.items;
      if (Array.isArray(items)) {
        for (const item of items) {
          const row = object(item);
          if (!row || (row.boardId !== undefined && row.boardId !== board))
            continue;
          const type = row.type;
          if (
            type === "cards" ||
            type === "columns" ||
            type === "comments" ||
            type === "attachments"
          ) {
            result.add(collections[type]!, row.id, "returned", board);
            if (type === "comments" || type === "attachments")
              result.add("card", row.cardId, "parent", board);
          }
        }
      }
    }
    return result;
  }
  if (route === "boards/:id/search/cards") {
    const results = Array.isArray(value) ? value : object(value)?.results;
    if (Array.isArray(results))
      for (const item of results) addReturned(result, "card", item, board);
  }
  if (route === "boards/ready") {
    const boards = object(value)?.boards;
    if (Array.isArray(boards))
      for (const item of boards) addReturned(result, "board", item);
  }
  const row = object(value);
  if (!row) return result;
  if (route === "cards/:cardId/attachments" && request.method === "POST") {
    const category =
      typeof row.mimeType === "string" ? row.mimeType.split("/")[0] : "other";
    noteFacts({
      fileClass:
        category === "audio" || category === "video" || category === "image"
          ? category
          : "other",
      byteCount: typeof row.sizeBytes === "number" ? row.sizeBytes : undefined,
    });
  }
  if (route === "comments/:commentId" && request.method === "PATCH")
    addReturned(result, "comment", row, board);
  if (route.endsWith("/revisions") && Array.isArray(row.items)) {
    for (const item of row.items) addReturned(result, "revision", item, board);
  }
  if (route === "boards/:id/commands" && Array.isArray(row.commands)) {
    for (const command of row.commands) {
      const event = object(command);
      result.add("command", event?.id ?? event?.commandId, "returned", board);
      result.add("run", event?.runId, "parent", board);
    }
  }
  if (route.endsWith("/search") || route.endsWith("/references")) {
    if (board && Array.isArray(row.cardIds))
      for (const id of row.cardIds) result.add("card", id, "returned", board);
    if (Array.isArray(row.epicKeyMatches))
      for (const item of row.epicKeyMatches)
        addReturned(result, "epic", item, board);
    if (Array.isArray(row.referenceMatches))
      for (const item of row.referenceMatches) {
        const kind = object(item)?.kind;
        if (kind === "card" || kind === "epic")
          addReturned(result, kind, item, board);
      }
    for (const name of ["results", "cards", "items", "matches"]) {
      const rows = row[name];
      if (Array.isArray(rows))
        for (const item of rows) {
          const found = object(item);
          const scope =
            board ??
            (typeof found?.boardId === "string" ? found.boardId : undefined);
          if (!scope) continue;
          result.add("board", scope, "scope", scope);
          result.add(
            "card",
            found?.cardId ?? object(found?.card)?.id,
            "returned",
            scope,
          );
          result.add("attachment", found?.attachmentId, "returned", scope);
          result.add("comment", found?.commentId, "returned", scope);
        }
    }
  }
  if (route === "admin/cards/:id/detail") {
    const detail = object(row.card);
    if (
      detail?.id === request.params?.id &&
      typeof detail?.boardId === "string"
    ) {
      addReturned(result, "card", detail, detail.boardId);
      boardContents(result, row, detail.boardId);
    }
    return result;
  }
  if (route.startsWith("auth/") || route.startsWith("admin/auth/")) {
    addReturned(result, "user", row.user);
    addReturned(result, "admin", row.admin);
    return result;
  }
  if (route === "users/me/tokens") addReturned(result, "token", row.apiToken);
  if (route === "boards/:id/cards/by-key/:issueKey" && board) {
    result.add(
      "card",
      row.cardId,
      "target",
      board,
      String(request.params?.issueKey ?? "").toUpperCase(),
    );
  }
  if (board) {
    addReturned(result, "run", row.run, board);
    result.add("run", row.runId, "returned", board);
    result.add("approval", row.approvalId, "returned", board);
    result.add("plan", row.planId, "returned", board);
  }
  if (/^(boards\/|cards\/|comments\/|users\/me\/notifications)/.test(route))
    boardContents(result, row, board);
  if (Array.isArray(row.items)) {
    const itemKind =
      route === "users/me/notifications"
        ? "notification"
        : route.endsWith("/comments")
          ? "comment"
          : route.endsWith("/activity")
            ? "activity"
            : route.endsWith("/revisions")
              ? "revision"
              : undefined;
    if (itemKind)
      for (const item of row.items) addReturned(result, itemKind, item, board);
  }
  return result;
}

const responseRefs = new WeakMap<object, JournalLinks>();
export function setReturnedLinks(response: object, links?: JournalLinks) {
  if (links) responseRefs.set(response, links);
}
export function readReturnedLinks(response: object) {
  return responseRefs.get(response) ?? new JournalLinks();
}

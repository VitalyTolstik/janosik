import type {
  AdminEntityRowMap,
  JournalContext,
  JournalEntityKind,
} from "@janosik/shared";
import {
  addReturned,
  noteEntity,
  noteFacts,
  type JournalLinks,
} from "./journal-entities";
import type { LoggedRequest, RequestLogEntry } from "./request-log";

type Row = Record<string, unknown>;
function object(value: unknown): Row | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}
function text(value: unknown) {
  return typeof value === "string" ? value : undefined;
}
function rows(value: unknown): Row[] {
  return (Array.isArray(value) ? value : [value]).filter(
    (item): item is Row => !!object(item),
  );
}

const entities = {
  users: "user",
  boards: "board",
  boardMembers: "member",
  columns: "column",
  cards: "card",
  cardLinks: "link",
  labels: "label",
  cardLabels: "label",
  checklists: "checklist",
  checklistItems: "item",
  comments: "comment",
  attachments: "attachment",
  activity: "activity",
  commands: "command",
  sessions: "session",
  tokens: "token",
  admins: "admin",
  audit: "audit",
  announcements: "announcement",
} as const satisfies Record<keyof AdminEntityRowMap, JournalEntityKind>;

export function adminEntityKind(
  entity: unknown,
): JournalEntityKind | undefined {
  if (typeof entity === "string" && Object.hasOwn(entities, entity))
    return entities[entity as keyof AdminEntityRowMap];
}

const settings = [
  "flags",
  "ops",
  "email-settings",
  "oauth-providers",
  "throttle-settings",
  "maintenance",
  "security",
  "retention",
  "observability/logs/retention",
  "masters/:id/allowlist",
] as const;

/** Only templates and identities resolved by guards. In particular, a submitted
 * credentials pair or a public token never establishes an account or share. */
export function domainTargets(
  links: JournalLinks,
  request: LoggedRequest,
  entry: RequestLogEntry,
) {
  const route = entry.context?.route;
  const auth = request.auth;
  const context = entry.context;
  if (context) {
    if (auth?.via === "pat") {
      context.authMethod = "token";
      if (auth.tokenIdentity) {
        context.permission = auth.tokenIdentity.effectiveTokenScope;
        context.readOnly = auth.tokenIdentity.readOnly;
        context.journalRead = auth.tokenIdentity.journalRead === true;
        context.paused = auth.tokenIdentity.paused;
      }
    } else if (!context.authMethod && auth?.authMethod)
      context.authMethod = auth.authMethod;
    if (
      route === "auth/login" ||
      route === "auth/register" ||
      route === "admin/auth/login"
    )
      context.authMethod = "password";
    if (route?.startsWith("auth/oauth/")) context.authMethod = "oauth";
    if (route === "admin/auth/refresh" || route === "auth/refresh")
      context.authMethod = "refresh";
    if (route?.startsWith("users/me/export")) context.exportType = "personal";
    if (route === "boards/:id/export") context.exportType = "board";
    if (
      route?.startsWith("admin/exports") ||
      route === "admin/users/:id/export"
    )
      context.exportType = "admin";
    if (route?.startsWith("users/me/tokens/")) context.scope = "personal";
  }
  links.add("admin", auth?.impersonatedBy, "actor");
  links.add("session", auth?.sessionFamilyId, "actor");
  if (!route) return;
  if (route.startsWith("admin/") && entry.actorType === "admin") {
    const name = route.slice(6);
    // A settings route proves scope only. Probes, staged enrollments,
    // validation failures and purges do not imply a configuration write.
    for (const key of settings)
      if (name === key || name.startsWith(key + "/")) {
        links.add("settings", key, "target");
        break;
      }
  }
  if (route === "users/me/notification-settings" && entry.actorId)
    links.add("settings", "notifications/" + entry.actorId, "target");
  if (route === "boards/:id/agent-policy" && request.boardMembership?.boardId)
    links.add(
      "settings",
      "agent-policy",
      "target",
      request.boardMembership.boardId,
    );
  if (route === "auth/oauth/providers" || route.startsWith("auth/oauth/"))
    links.add("settings", "oauth-providers", "scope");
}

/** The membership row is also the invitation identity until accepted. */
export function noteMembership(
  member: {
    id: string;
    userId: string;
    boardId: string;
    role: string;
    expiresAt: Date | null;
    acceptedAt?: Date | null;
  },
  pending = member.acceptedAt === null,
) {
  noteEntity("board", member.boardId, "scope", member.boardId);
  noteEntity("member", member.id, "target", member.boardId);
  noteEntity("user", member.userId, "target", member.boardId);
  if (pending) noteEntity("invitation", member.id, "target", member.boardId);
  noteFacts({
    role: member.role?.toLowerCase() as JournalContext["role"],
    expires: member.expiresAt !== null,
  });
}

function related(
  links: JournalLinks,
  kind: JournalEntityKind,
  row: Row,
  scope?: string,
) {
  const board = text(row.boardId) ?? scope;
  addReturned(links, kind, row, board);
  for (const id of [
    row.userId,
    row.ownerId,
    row.actorId,
    row.authorId,
    row.uploadedById,
    row.assigneeId,
    row.invitedById,
  ])
    links.add("user", id, "returned", board);
  links.add("admin", row.adminId, "returned", board);
  links.add("audit", row.auditId, "returned", board);
  links.add("label", row.labelId, "returned", board);
  links.add("checklist", row.checklistId, "parent", board);
  if (kind === "member" && row.acceptedAt === null)
    links.add("invitation", row.id, "returned", board);
  if (kind === "link") {
    links.add("card", row.fromCardId, "source", board);
    links.add("card", row.toCardId, "destination", board);
  }
  if (kind === "approval" || kind === "run" || kind === "session") {
    links.add(
      "token",
      row.requestedByTokenId ?? row.apiTokenId,
      "returned",
      board,
    );
    links.add("user", row.requestedBy, "returned", board);
    links.add("user", row.decidedBy, "returned", board);
    links.add("session", row.agentSessionId, "returned", board);
    links.add("approval", row.approvalId, "returned", board);
    links.add("run", row.runId ?? row.currentRunId, "returned", board);
    links.add("run", row.revertsRunId, "source", board);
    links.add("plan", row.planHash, "parent", board);
    links.add(
      "card",
      row.currentCardId,
      "returned",
      board,
      text(row.cardIssueKey),
    );
  }
  if (kind === "notification" || kind === "approval")
    links.add("card", row.cardId, "parent", board, text(row.cardIssueKey));
}

function adminLinks(
  links: JournalLinks,
  request: LoggedRequest,
  route: string,
  value: unknown,
) {
  const row = object(value);
  const scope =
    text(object(row?.board)?.id) ?? text(object(row?.card)?.boardId);
  function collect(kind: JournalEntityKind, items: unknown) {
    for (const item of rows(items)) related(links, kind, item, scope);
  }
  const key = route.slice(6);
  const kind = adminEntityKind(
    key === "entities/:entity" ? request.params?.entity : key,
  );
  if (kind || key === "exports" || key === "shares") {
    collect(
      kind ?? (key === "shares" ? "share" : "export"),
      row?.items ?? value,
    );
    if (typeof row?.total === "number") noteFacts({ total: row.total });
  }
  if (key === "auth/me") collect("admin", value);
  if (key === "email-templates" || key === "email-templates/:key") {
    for (const template of rows(value))
      links.add("template", template.key, "returned");
  }
  if (!row) return;
  if (key === "boards/:id/content") collect("board", row);
  if (key === "users/:id/export" || key === "exports") detailFacts(row);
  if (key === "entities/:entity" || key === "audit") {
    for (const item of rows(row.items)) {
      if (
        item.targetExists === true &&
        (item.targetType === "user" ||
          item.targetType === "board" ||
          item.targetType === "card")
      ) {
        links.add(
          item.targetType,
          item.targetId,
          "returned",
          item.targetType === "board" ? text(item.targetId) : undefined,
        );
      }
    }
  }
  if (key === "search") {
    for (const field of [
      "users",
      "boards",
      "cards",
      "comments",
      "attachments",
      "labels",
    ] as const)
      collect(entities[field], row[field]);
  }
  if (key === "users/:id/detail") {
    for (const [field, type] of Object.entries({
      memberships: "member",
      createdCards: "card",
      assignedCards: "card",
      comments: "comment",
      attachments: "attachment",
      sessions: "session",
      tokens: "token",
      recentCommands: "command",
      recentActivity: "activity",
    } as const))
      collect(type, row[field]);
  }
  if (key === "boards/:id/meta") {
    collect("board", row.board);
    for (const [field, type] of Object.entries({
      members: "member",
      columns: "column",
      labels: "label",
      epics: "epic",
    } as const))
      collect(type, row[field]);
  }
  if (key === "cards/:id/detail") {
    for (const item of rows(row.timeline)) {
      if (item.kind === "command" || item.kind === "activity")
        collect(item.kind, item);
    }
    for (const field of ["linksOut", "linksIn"])
      for (const item of rows(row[field])) {
        collect("link", item);
        links.add(
          "card",
          item.otherCardId,
          field === "linksOut" ? "destination" : "source",
          scope,
        );
      }
  }
  if (key.startsWith("users") || key.startsWith("admins")) {
    collect("admin", row.admin);
    collect("user", row.user);
  }
  if (key.startsWith("demo")) {
    const board = text(row.boardId);
    links.add("board", board, "scope", board);
    if (typeof row.cards === "number" && typeof row.cardsDone === "number")
      noteFacts({ total: row.cards, completed: row.cardsDone });
  }
  if (key.startsWith("boards/:id/members")) collect("member", row);
}

function detailFacts(row: Row) {
  const facts: JournalContext = {};
  if (typeof row.status === "string")
    facts.phase = row.status as JournalContext["phase"];
  if (typeof row.stale === "boolean") facts.stale = row.stale;
  if (typeof row.paused === "boolean") facts.paused = row.paused;
  if (typeof row.expiresAt === "number" || row.expiresAt === null)
    facts.expires = row.expiresAt !== null;
  if (typeof row.commandCount === "number") facts.batchSize = row.commandCount;
  if (typeof row.canApply === "boolean") facts.canApply = row.canApply;
  if (typeof row.canRevert === "boolean") facts.canRevert = row.canRevert;
  if (typeof row.sizeBytes === "number") facts.byteCount = row.sizeBytes;
  if (typeof row.role === "string")
    facts.role = row.role.toLowerCase() as JournalContext["role"];
  if (row.mode === "snapshot" || row.mode === "live") facts.variant = row.mode;
  const comments = row.effectiveIncludeComments ?? row.includeComments;
  const attachments = row.effectiveIncludeAttachments ?? row.includeAttachments;
  if (typeof comments === "boolean") facts.comments = comments;
  if (typeof attachments === "boolean") facts.attachments = attachments;
  if (typeof row.effectiveTokenScope === "string")
    facts.permission = row.effectiveTokenScope as JournalContext["permission"];
  if (typeof row.readOnly === "boolean") facts.readOnly = row.readOnly;
  if (typeof row.journalRead === "boolean") facts.journalRead = row.journalRead;
  noteFacts(facts);
}

/** Inspect only the typed projection belonging to a registered route. Never
 * descend into a plan, command payload, pre-image, audit details or archive. */
export function domainLinks(
  links: JournalLinks,
  request: LoggedRequest,
  route: string,
  value: unknown,
) {
  if (route.startsWith("admin/"))
    return adminLinks(links, request, route, value);
  const row = object(value);
  const board = request.boardMembership?.boardId ?? request.share?.boardId;
  const collect = (kind: JournalEntityKind, items: unknown) => {
    for (const item of rows(items)) related(links, kind, item, board);
  };
  if (route === "auth/me") collect("user", value);
  if (route === "announcements/active") collect("announcement", value);
  if (route === "agents/overview" && row) {
    const facets = object(row.facets);
    collect("session", facets?.sessions);
    collect("token", facets?.tokens);
    if (row.section === "approvals") collect("approval", row.items);
    if (row.section === "sessions") collect("session", row.items);
    if (row.section === "runs") collect("run", row.items);
  }
  if (route === "users/me/notifications") collect("notification", row?.items);
  if (route === "invitations" || route === "boards/:id/invitations")
    collect("invitation", value);
  if (route === "share/:token" && request.share) {
    collect("board", row?.board);
    if (row) detailFacts(row);
  }
  if (route === "share/:token/cards/:cardId/comments")
    collect("comment", row?.items);
  if (route === "share/:token/cards/:cardId/attachments")
    collect("attachment", value);
  const kind = route.match(
    /^boards\/:id\/(members|approvals|agent-sessions|runs|plans|shares)(?:\/|$)/,
  )?.[1];
  if (kind === "members") collect("member", value);
  if (kind === "agent-sessions") collect("session", value);
  if (kind === "approvals") collect("approval", value);
  if (kind === "shares") collect("share", value);
  if (kind === "runs") {
    collect("run", row?.run ?? value);
    for (const command of rows(row?.commands))
      links.add("command", command.commandId, "returned", board);
  }
  if (kind === "plans") links.add("plan", row?.planHash, "returned", board);
  if (route.startsWith("users/me/tokens"))
    collect("token", row?.apiToken ?? value);
  if (
    row &&
    (kind ||
      route.startsWith("users/me/export") ||
      route.startsWith("users/me/tokens"))
  ) {
    detailFacts(row);
    const nested = object(row.apiToken) ?? object(row.run);
    if (nested) detailFacts(nested);
  }
}

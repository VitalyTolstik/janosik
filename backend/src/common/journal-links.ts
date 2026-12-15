import { createHash, createHmac } from "node:crypto";
import type { JournalEntityKind, JournalEntityRef } from "@janosik/shared";
import { journalObjectId } from "./card-lookup-miss";
import { env } from "@/config/env";
import { currentJournalCapture } from "./request-context";
import { supportRequestId, type JournalContext } from "@janosik/shared";

export function noteEntity(
  kind: Kind,
  id: unknown,
  role: Role,
  boardId?: string,
  key?: string,
) {
  const capture = currentJournalCapture();
  if (capture)
    new JournalLinks(capture.entities).add(kind, id, role, boardId, key);
}
export function noteFacts(facts: JournalContext) {
  const capture = currentJournalCapture();
  if (capture) Object.assign(capture.facts, facts);
}

type Role = JournalEntityRef["role"];
type Kind = JournalEntityKind;

/** Store the same opaque command reference in both journal stores.
 * Raw IDs that look like references must not impersonate an existing one. */
export function commandRef(id: string) {
  if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return id;
  return "cmd:" + createHash("sha256").update(id).digest("hex").slice(0, 40);
}

// Scoped to the database, independent from access-token secret rotation.
let namespace: string = env.JWT_SECRET;
export function useJournalNamespace(value: string) {
  namespace = value;
}
/** Arbitrary client identifiers are never stored as text. Use a typed, keyed reference. */
export function entityRef(kind: Kind, id: string): string {
  if (kind === "request" && id.length <= 64 && supportRequestId(id)) return id;
  if (kind === "command") return commandRef(id);
  return (
    ([
      "user",
      "avatar",
      "admin",
      "member",
      "token",
      "session",
      "invitation",
      "authCode",
      "email",
    ].includes(kind)
      ? undefined
      : journalObjectId(id)) ??
    "ref_" +
      createHmac("sha256", namespace)
        .update("journal/v1/" + kind + "/" + id)
        .digest("hex")
        .slice(0, 40)
  );
}

export function searchRef(kind: Kind, value: string): string {
  if (kind === "command")
    return /^cmd:[a-f0-9]{40}$/.test(value) ? value : commandRef(value);
  return /^ref_[a-f0-9]{40}$/.test(value) ? value : entityRef(kind, value);
}

function safeKey(kind: Kind, key: unknown) {
  if (typeof key !== "string") return;
  if (kind === "card" && /^[A-Z0-9]{1,12}-[0-9]{1,16}$/.test(key)) return key;
  if (kind === "epic" && /^EP-[1-9][0-9]{0,17}$/.test(key)) return key;
  return;
}

export class JournalLinks {
  constructor(readonly refs = new Map<string, JournalEntityRef>()) {}

  add(kind: Kind, id: unknown, role: Role, board?: string, key?: string) {
    if (typeof id !== "string" || !id || id.length > 256) return;
    this.addReference(kind, entityRef(kind, id), role, board, key);
  }

  /** Only the verified private collector projection supplies a pre-hashed ID.
   * Raw caller IDs, including lookalikes, must go through add(). */
  addCollectedCommand(id: unknown, board?: string) {
    if (
      typeof id !== "string" ||
      !/^(?:cmd:[a-f0-9]{40}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/.test(
        id,
      )
    )
      return;
    this.addReference("command", id, "target", board);
  }

  /** A closed history step already contains a typed, protected card ID. */
  addRecordedDestination(ref: string, board: string, key?: string) {
    if (journalObjectId(ref) || /^ref_[a-f0-9]{40}$/.test(ref))
      this.addReference("card", ref, "destination", board, key);
  }

  private addReference(
    kind: Kind,
    ref: string,
    role: Role,
    board?: string,
    key?: string,
  ) {
    const boardId = board ? entityRef("board", board) : undefined;
    const k = [kind, ref, role, boardId].join(":");
    this.refs.set(k, {
      kind,
      ref,
      role,
      boardId,
      key: safeKey(kind, key) ?? this.refs.get(k)?.key,
    });
  }
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export const collections: Partial<Record<string, Kind>> = {
  cards: "card",
  archivedCards: "card",
  epics: "epic",
  columns: "column",
  labels: "label",
  comments: "comment",
  attachments: "attachment",
  checklists: "checklist",
  sessions: "session",
  members: "member",
  approvals: "approval",
  runs: "run",
  notifications: "notification",
  boards: "board",
  announcements: "announcement",
  revisions: "revision",
  invitations: "invitation",
};
export function addReturned(
  links: JournalLinks,
  kind: Kind,
  item: unknown,
  scope?: string,
) {
  const row = object(item);
  if (!row) return;
  const boardId =
    kind === "board" && typeof row.id === "string"
      ? row.id
      : (scope ?? (typeof row.boardId === "string" ? row.boardId : undefined));
  const key =
    kind === "card" && typeof row.issueKey === "string"
      ? row.issueKey
      : kind === "epic" && typeof row.issueNumber === "number"
        ? "EP-" + row.issueNumber
        : undefined;
  links.add(kind, row.id, "returned", boardId, key);
  if (boardId) links.add("board", boardId, "scope", boardId);
  links.add("card", row.cardId, "parent", boardId);
  links.add("column", row.columnId, "parent", boardId);
  links.add("epic", row.epicId, "parent", boardId);
  if (kind === "column" && Array.isArray(row.cards))
    for (const card of row.cards) addReturned(links, "card", card, boardId);
  if (kind === "card") {
    // A detail batch wraps the actual card along with its column and version.
    if (!row.id && object(row.card))
      addReturned(links, "card", row.card, boardId);
    if (Array.isArray(row.labelIds))
      for (const id of row.labelIds)
        links.add("label", id, "returned", boardId);
    if (Array.isArray(row.links))
      for (const link of row.links)
        links.add("link", object(link)?.id, "returned", boardId);
  }
  if (kind === "card" && Array.isArray(row.checklists))
    for (const checklist of row.checklists)
      addReturned(links, "checklist", checklist, boardId);
  if (kind === "checklist" && Array.isArray(row.items))
    for (const part of row.items) addReturned(links, "item", part, boardId);
  if (kind === "board") boardContents(links, row, boardId);
}

export function boardContents(
  links: JournalLinks,
  row: Record<string, unknown>,
  scope?: string,
) {
  for (const [field, kind] of Object.entries(collections)) {
    const value = row[field];
    if (!kind || kind === "board") continue;
    if (Array.isArray(value))
      for (const part of value) addReturned(links, kind, part, scope);
    else if (field === "cards" && object(value))
      for (const part of Object.values(object(value)!))
        addReturned(links, kind, part, scope);
  }
  if (row.card) addReturned(links, "card", row.card, scope);
  if (row.epic) addReturned(links, "epic", row.epic, scope);
}

/** Extract identifiers from known server DTOs before compression, never from JSON strings. */
export function boardResponseLinks(value: unknown, boardId: string) {
  const result = new JournalLinks();
  const row = object(value);
  if (row) boardContents(result, row, boardId);
  return result;
}

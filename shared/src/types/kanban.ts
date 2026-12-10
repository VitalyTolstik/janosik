/**
 * Core domain model for the kanban board.
 *
 * Data is normalized: cards live in a record keyed by id (on the board),
 * columns keep an ordered `cardIds` array, and a board keeps an ordered
 * `columns` array. This makes reordering and cross-column moves trivial
 * (just reorder id arrays) and keeps the structure ready for multiple
 * boards stored as `Board[]`.
 */

/**
 * Label palette — ordered as a rainbow gradient (red → … → violet → pink)
 * so the picker reads like a spectrum, then a neutral slate, then a
 * colorless "plain" swatch (rendered as an empty outline, no fill) and a
 * distinct brown. Contains the classic hues: red, orange, yellow, green,
 * teal, cyan, blue, indigo, violet (brand), fuchsia, pink. `amber` was
 * retired (it collided with orange) but keeps an alias below so labels
 * persisted with the old color still render.
 */
export const LABEL_COLORS = [
  "red",
  "orange",
  "yellow",
  "brown",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "brand",
  "fuchsia",
  "pink",
  "slate",
  "plain",
] as const;

/** Legacy colors accepted from persisted data but not offered in the picker. */
export type LabelColor = (typeof LABEL_COLORS)[number] | "amber";

/** Tailwind classes used to render a label chip in both themes.
 *
 * The text colors are the `--chip-*` tokens from `ui/src/index.css`,
 * not the raw palette hues: at 10–11px the raw hues fail WCAG AA on the 15%
 * chip fill (yellow measured 1.61:1 in light). The tokens keep the hue while
 * switching to a deep shade in light and a pastel in dark.
 */
export const LABEL_COLOR_CHIP = {
  red: "bg-danger/15 text-(--chip-red)",
  orange: "bg-orange/15 text-(--chip-orange)",
  yellow: "bg-yellow/15 text-(--chip-yellow)",
  brown: "bg-brown/15 text-(--chip-brown)",
  green: "bg-success/15 text-(--chip-green)",
  teal: "bg-teal/15 text-(--chip-teal)",
  cyan: "bg-secondary/15 text-(--chip-cyan)",
  blue: "bg-blue/15 text-(--chip-blue)",
  indigo: "bg-indigo/15 text-(--chip-indigo)",
  brand: "bg-primary/15 text-(--tab-text)",
  fuchsia: "bg-fuchsia/15 text-(--chip-fuchsia)",
  pink: "bg-pink/15 text-(--chip-pink)",
  slate: "bg-slate/15 text-(--chip-slate)",
  // Colorless: an outlined empty pill instead of a tinted one.
  plain: "border border-border bg-background/40 text-muted-foreground",
  // Retired color kept so persisted labels still render.
  amber: "bg-warning/15 text-(--chip-warning)",
} satisfies Record<LabelColor, string>;

/** Solid color used for dot indicators (e.g. drag previews, swatches). */
export const LABEL_COLOR_DOT = {
  red: "bg-danger",
  orange: "bg-orange",
  yellow: "bg-yellow",
  brown: "bg-brown",
  green: "bg-success",
  teal: "bg-teal",
  cyan: "bg-secondary",
  blue: "bg-blue",
  indigo: "bg-indigo",
  brand: "bg-primary",
  fuchsia: "bg-fuchsia",
  pink: "bg-pink",
  slate: "bg-slate",
  // Colorless: an empty ring instead of a filled dot.
  plain: "bg-transparent ring-1 ring-inset ring-border",
  // Retired color kept so persisted labels still render.
  amber: "bg-warning",
} satisfies Record<LabelColor, string>;

export interface Label {
  id: string;
  /** Human-friendly name shown in the label picker, e.g. "Design". */
  name: string;
  color: LabelColor;
}

/** A single todo line inside a checklist. */
export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

/** A named group of todo items ("subtasks") on a card. */
export interface Checklist {
  id: string;
  title: string;
  items: ChecklistItem[];
}

/** Jira-style priority ladder, from most to least urgent (TASK-45). */
export const CARD_PRIORITIES = [
  "blocker",
  "highest",
  "high",
  "medium",
  "low",
  "lowest",
] as const;

export type CardPriority = (typeof CARD_PRIORITIES)[number];

/** The default priority every card has when the field is not set. */
export const DEFAULT_CARD_PRIORITY: CardPriority = "medium";

/**
 * Jira-style link types (TASK-46). A `CardLink` is directional and stored
 * on the *source* card — "blocks" reads "this card blocks `targetCardId`".
 * The reverse phrasing ("is blocked by", "is duplicated by") is how the
 * other side renders the same row; `relates_to` is symmetric and reads the
 * same from both ends.
 */
export const CARD_LINK_TYPES = ["blocks", "relates_to", "duplicates"] as const;

export type CardLinkType = (typeof CARD_LINK_TYPES)[number];

/** One link row on a card — the card links *out* to `targetCardId`. */
export interface CardLink {
  /** Id of the link row (needed to remove it and as a React key). */
  id: string;
  type: CardLinkType;
  targetCardId: string;
}

/**
 * TASK-200.9 read-model detail: one incoming relation, loaded with the card
 * so a summary-only board can render the "is blocked by" side without every
 * source card's rows. It is UI metadata, never stored in `Card.links` (which
 * stays the card's own outgoing rows).
 */
export interface IncomingCardLink {
  id: string;
  type: CardLinkType;
  fromCardId: string;
  /** The source is archived, so its `blocks` no longer blocks. */
  fromArchived: boolean;
  /**
   * The source sat in a done column when this row was read, so its `blocks`
   * does not block either. Optional for rows from an older server; the
   * client then falls back to the source card's column when it has loaded it.
   */
  fromDone?: boolean;
}

/**
 * Read-model metadata for a card that was loaded as a summary (TASK-200.9).
 *
 * The board summary and its per-column pages deliberately omit description
 * bodies, checklists and link rows. This small object carries the
 * list-facing facts those fields would otherwise provide — counts, not
 * content — so a card face can keep its badges and the local filter can keep
 * its link facets without downloading the detail. `detailLoaded` flips when
 * `GET /boards/:id/cards/:cardId` filled the full card into the store; the
 * card dialog loads that on open and destructive commands ensure it before
 * recording an inverse.
 */
export interface CardReadModelMeta {
  /** Stored description length (`Card.descriptionLength`), no text. */
  descriptionChars: number;
  /** Live checklist items across the card's checklists. */
  checklistItemCount: number;
  /** How many of those items are done. */
  checklistDoneCount: number;
  /** Live relations in both directions (the card-front link badge). */
  linkCount: number;
  /** A live, non-archived incoming `blocks` relation. */
  blocked: boolean;
  /** True once the full card (description/checklists/links) is loaded. */
  detailLoaded: boolean;
  /**
   * Client-only TASK-200.9: the cached detail body is still valid, but its
   * reverse link rows may not be. A summary with the same `updatedAt` can
   * carry newer link facts (links do not stamp the target card); the next
   * detail read refetches the rows and clears this flag.
   */
  reverseLinksStale?: boolean;
  /**
   * Board `atSeq` of the read that produced this detail card. A page or
   * summary from an older (or equal) revision must not overwrite its link
   * facts; pages do not carry a per-card revision, so this is the guard.
   */
  factsAtSeq?: number;
}

export interface Card {
  /** Board-scoped membership. A soft-deleted epic can still be referenced. */
  epicId?: string;
  id: string;
  /**
   * Short, stable human key (`JC-001`). Server-assigned and immutable; never
   * part of a command payload. Omitted for a card whose backfill has not run
   * yet — the UI simply shows no key until the server returns one.
   */
  issueKey?: string;
  title: string;
  /** Optional multi-line notes. Omitted (not empty) when unset. */
  description?: string;
  /**
   * TASK-200.9 summary metadata: present on cards hydrated from the read
   * model, absent on full aggregates (local mode, old server fallback,
   * create/import responses) where every field is already loaded.
   */
  readModel?: CardReadModelMeta;
  /** Optional subtask checklists. Omitted (not empty) when unset. */
  checklists?: Checklist[];
  /** Optional deadline as a Unix timestamp (ms). Omitted when unset. */
  dueDate?: number;
  /**
   * Jira-style priority (TASK-45). Omitted = the default "medium" — the
   * field is stored only when it differs, like every other optional.
   */
  priority?: CardPriority;
  /**
   * Jira-style assignee (TASK-49): the board member's user id. Omitted =
   * unassigned — the field is dropped entirely when cleared, like every
   * other optional. Display data (name, avatar) is not denormalized into
   * the board JSON: the UI resolves it from the board's member directory.
   */
  assigneeId?: string;
  /**
   * Agent work claim (TASK-157): the user id that currently holds the card's
   * lease, and the lease's expiry (ms). Unlike `assigneeId` (a durable owner),
   * a claim is a *temporary* coordination lock for a swarm — it expires on its
   * own, so a dead agent never leaves a card stuck. Both fields are dropped
   * when the claim is released.
   */
  claimedBy?: string;
  /**
   * TASK-166 claim attribution: the PAT and agent session actually holding
   * the lease. Filled by the server from the principal, never by the client.
   * Omitted for browser claims and legacy rows.
   */
  claimedByTokenId?: string;
  claimedBySessionId?: string;
  /** Unix timestamp (ms) at which the claim above expires. Omitted when unclaimed. */
  leaseUntil?: number;
  /**
   * Machine-readable task contract (TASK-157): the acceptance criteria and the
   * definition of done, as lists of short strings an agent reads directly
   * instead of parsing prose. Omitted when empty (optional-field rule).
   */
  acceptanceCriteria?: string[];
  definitionOfDone?: string[];
  /**
   * Links this card holds towards other cards (TASK-46). Omitted when the
   * card has none. A link whose target no longer exists (the target was
   * deleted) is kept — undoing the deletion revives the link, and every
   * consumer skips dangling rows instead.
   */
  links?: CardLink[];
  /**
   * TASK-200.9 read-model detail metadata: incoming link rows loaded with
   * this card. Never written back as outgoing rows; the client link index
   * merges them for the "blocked by"/linked-cards UI.
   */
  incomingLinks?: IncomingCardLink[];
  /** Optional decorative cover. Omitted when unset. */
  cover?: CardCover;
  /** References to labels defined on the board; empty when unlabeled. */
  labelIds: string[];
  /**
   * Activity feed (TASK-12), oldest → newest, capped at
   * `MAX_CARD_ACTIVITY`. Omitted for cards created before the feature —
   * the UI falls back to a single "created" row from `createdAt`.
   */
  activity?: CardActivityEvent[];
  createdAt: number;
  updatedAt: number;
  /**
   * The user who last changed the card (TASK-36) — a denormalized
   * attribution column written by the server's per-action writers (§7.4.1)
   * next to every `updatedAt` stamp. Omitted for cards that predate the
   * field or were only ever touched by reorders (positions are bookkeeping,
   * they do not stamp the card). The UI renders the author's avatar from
   * this id — unless it is the current user.
   */
  lastActorId?: string;
  /**
   * How many live file attachments the card holds (TASK-47) — a
   * denormalized server-side counter, like `lastActorId`. The blobs
   * themselves live outside the board JSON (comments-style REST + SSE);
   * this count only feeds the card-face badge. Omitted when zero.
   */
  attachmentCount?: number;
  /**
   * Set when the card is archived (TASK-18.1) — timestamp in ms. Archived
   * cards stay in `board.cards` (history and search keep working) but are
   * removed from every `column.cardIds`, so no view on the board shows
   * them; restore (and delete-forever) live in the DataMenu archive.
   */
  archivedAt?: number;
  /**
   * The column the card was archived from (TASK-165 review). The reducer
   * records it on archive, the server derives it from `Card.columnId`, and
   * unarchive clears it. It is what lets the UI pre-check a restore target
   * against the workflow: an archived card may only come back to its old
   * column unless the workflow allows the transition.
   */
  archivedFromColumnId?: string;
}

/** Every kind of card change the activity feed records. */
export const CARD_ACTIVITY_TYPES = [
  "created",
  "renamed",
  "description-changed",
  "moved",
  "label-added",
  "label-removed",
  "due-date-set",
  "due-date-removed",
  "priority-set",
  "assignee-set",
  "epic-set",
  "epic-removed",
  "claimed",
  "claim-released",
  "task-spec-changed",
  "link-added",
  "link-removed",
  "cover-set",
  "cover-removed",
  "checklist-added",
  "checklist-removed",
  "checklist-renamed",
  "checklist-item-added",
  "checklist-item-checked",
  "checklist-item-unchecked",
  "checklist-item-removed",
  "checklist-item-renamed",
  "archived",
  "unarchived",
] as const;

export type CardActivityType = (typeof CARD_ACTIVITY_TYPES)[number];

/** Upper bound of stored events per card (localStorage size guard). */
export const MAX_CARD_ACTIVITY = 50;

/**
 * Comment kinds (TASK-157, D10). Layer 0 taught agents to type comments with
 * a `[status]`-style prefix so a swarm could tell a blocker from a note; this
 * is the same vocabulary as structured data, so a filter ("only blockers or
 * questions") is a query, not a text scan. `note` is the default, so an
 * ordinary comment is unchanged.
 */
export const COMMENT_KINDS = [
  "note",
  "status",
  "question",
  "blocker",
  "evidence",
  "handoff",
] as const;

export type CommentKind = (typeof COMMENT_KINDS)[number];

/** The kind every comment has when none is given. */
export const DEFAULT_COMMENT_KIND: CommentKind = "note";

/**
 * Claim lease bounds (TASK-157). A `CLAIM_CARD` lease is clamped to
 * [1 min, 24 h]; the MCP tool defaults to 15 min. The lease is what makes a
 * claim self-healing: once `leaseUntil` passes, the card is free again.
 */
export const CLAIM_LEASE_DEFAULT_MS = 15 * 60 * 1000;
export const CLAIM_LEASE_MIN_MS = 60 * 1000;
export const CLAIM_LEASE_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Neutral placeholder for legacy snapshots, imports or copies whose stored
 * title is blank. The command surface refuses blank titles; recovery must
 * still leave a usable card rather than an unlabeled row. Deliberately not an
 * English sentence: the same sentinel is displayed in every locale.
 */
export const UNTITLED_CARD_TITLE = "—";

/**
 * Max lengths for every free-text field, in characters. One source of
 * truth: UI inputs get `maxLength={LIMITS.x}`, the reducer clamps as a
 * second line of defense (imports / console), and the future backend
 * validates against the same constants.
 */
export const LIMITS = {
  epicsPerBoard: 200,
  epicTitle: 200,
  epicDescription: 10_000,
  /** Board title (inline header + switcher create form). */
  boardTitle: 100,
  /** Column title (create + rename). */
  columnTitle: 100,
  /** Card title (composer + dialog). */
  cardTitle: 300,
  /**
   * Card description markdown (MDXEditor). Raised from 10k (TASK-157): 10k was
   * a leftover of the 5 MB localStorage budget of local/offline mode, which
   * server mode does not use — `BoardContext` skips local persistence when a
   * backend is configured, so the cap no longer protects anything there. 64k is
   * ~128 KB of Cyrillic UTF-8, well under the 2 MB `MAX_COMMAND_BYTES` a single
   * `UPDATE_CARD` may carry; the description is the card's document.
   */
  description: 64000,
  /** Label name (create + rename). */
  labelName: 50,
  /** Checklist title. */
  checklistTitle: 100,
  /**
   * Checklist item text (add + rename). Raised from 200 (TASK-157): agents
   * park sub-prompts and exact commands in an item, which does not fit 200
   * characters; 500 keeps the checklist scannable while leaving room for a
   * short instruction.
   */
  checklistItem: 500,
  /** Acceptance-criteria / definition-of-done items per card (TASK-157). */
  taskSpecItems: 50,
  /** Characters per acceptance-criteria / definition-of-done item. */
  taskSpecItem: 500,
  /**
   * Card comment (plain text, TASK-28 REST / TASK-37 UI). Owner call: Jira
   * keeps far more, but 10k keeps payloads and comment feeds sane — the card's
   * document is the description (64k), the thread stays a conversation.
   */
  comment: 10000,
  /** Ephemeral search/filter queries (board filter, ⌘K, switcher). */
  query: 200,

  /** Checklists per card. */
  checklistsPerCard: 20,
  /** Items per checklist. */
  itemsPerChecklist: 100,
  /** Labels attached to one card. */
  labelsPerCard: 20,
  /** Outgoing card links held by one card (TASK-46). */
  linksPerCard: 50,
  /** Uploaded file attachments per card (TASK-47). */
  attachmentsPerCard: 20,
  /** Max size of one card attachment, bytes (TASK-47) — 25 MB. */
  attachmentSize: 26_214_400,
  /** Max size of one profile avatar image, bytes (TASK-47) — 2 MB. */
  avatarSize: 2_097_152,
  /** Labels defined on one board. */
  labelsPerBoard: 50,
  /** Columns on one board. */
  columnsPerBoard: 12,
  /**
   * Active cards in one column. Raised from 200 on 2026-11-10 after the
   * TASK-139 virtualization and a load test: a 5×1000 board rendered in
   * ~0.63 s with 50 cards in the DOM and a 76 MB heap, and the API read its
   * 3.37 MB payload in ~128 ms. A 10k-card board needs 2000/column and still
   * renders, but writes and memory degrade, so 1000 is the cap. Archived
   * cards do not count. See `docs/PERF-CAPACITY.md`.
   */
  cardsPerColumn: 1000,
  /** WIP limit per column (1…max). */
  wipLimitMax: 99,
  /**
   * Boards in the local/offline workspace — a localStorage quota guard, not
   * a product tier. Server mode uses `MAX_BOARDS_PER_USER` (0 = unlimited).
   */
  boardsCount: 10,
} as const;

/**
 * A board import larger than this (bytes) is rejected outright. TASK-166:
 * 25 MB, matched by `MAX_BOARD_EXPORT_BYTES`, so a board that can be exported
 * can always be imported back.
 */
export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

/** A single board export larger than this (bytes) is an explicit 413. */
export const MAX_BOARD_EXPORT_BYTES = MAX_IMPORT_BYTES;

/**
 * TASK-166.6: a personal/account data bundle is bounded too. The bundle is
 * built sequentially and checked as it grows; the same ceiling applies to the
 * inline and queued export paths.
 */
export const MAX_EXPORT_BUNDLE_BYTES = 50 * 1024 * 1024;

/**
 * The body of one `/commands`, `/commands/batch`, `/plans` or `/plans/apply`
 * request (TASK-166). Deliberately separate from the import envelope: a
 * command must not inherit the 25 MB import cap.
 */
export const MAX_COMMAND_BODY_BYTES = 10 * 1024 * 1024;

/**
 * One command payload larger than this (bytes) is rejected (TASK-30.2).
 * This is a size guard, not a promise that a full column always fits: at the
 * current 1000-card cap the budget is only ~2 KB per card. A 1000-card
 * `RESTORE_COLUMN` at the measured ~500-character description is ~0.67 MB,
 * but long descriptions or heavy activity can still 413 the undo; chunking
 * such restores is a follow-up.
 */
export const MAX_COMMAND_BYTES = 2 * 1024 * 1024;

/**
 * One entry of a card's history. `actorId` is filled by the transport since
 * TASK-36: the UI stamps its own id on local dispatches and the realtime
 * bridge stamps the server's `actorId` on foreign commands, so the feed can
 * show *who* — without an actor the event still renders with its icon alone.
 * `detail` is a display snapshot captured at mutation time (label name,
 * target column title) so the feed survives the referenced entity being
 * renamed or deleted afterwards.
 */
export interface CardActivityEvent {
  id: string;
  type: CardActivityType;
  /** Unix timestamp (ms) of the change. */
  at: number;
  actorId: string | null;
  detail?: string;
}

/**
 * Card cover palette — solid colors reuse the label token hues (subset,
 * minus `plain`/retired `amber` which are reserved for labels).
 */
export const COVER_COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "brand",
  "fuchsia",
  "pink",
  "slate",
] as const;

export type CoverColor = (typeof COVER_COLORS)[number];

/**
 * Named gradient presets (Trello-style "cover art") — CSS values are
 * composed from theme tokens, so every gradient adapts to both themes.
 */
export const COVER_GRADIENTS = [
  "sunset",
  "ocean",
  "forest",
  "candy",
  "grape",
  "steel",
] as const;

export type CoverGradient = (typeof COVER_GRADIENTS)[number];

export type CardCover =
  | { type: "color"; value: CoverColor }
  | { type: "gradient"; value: CoverGradient };

/**
 * How a column's accent is painted on the board. The shape is a board-wide
 * display choice (one per board, like density/glass), while the accent
 * itself is per-column content. `signature` is the default.
 */
export const COLUMN_ACCENT_STYLES = [
  "rail",
  "left",
  "wash",
  "title",
  "glow",
  "glass",
  "band",
  "dot",
  "signature",
] as const;

export type ColumnAccentStyle = (typeof COLUMN_ACCENT_STYLES)[number];

/** The style a board uses when `Board.columnStyle` is unset. */
export const DEFAULT_COLUMN_ACCENT_STYLE: ColumnAccentStyle = "signature";

/** Narrow an untrusted value (import/localStorage) to a known style. */
export function isColumnAccentStyle(
  value: unknown,
): value is ColumnAccentStyle {
  return (
    typeof value === "string" &&
    (COLUMN_ACCENT_STYLES as readonly string[]).includes(value)
  );
}

/** Solid token color behind a cover (the strip / gradient endpoint). */
export const COVER_COLOR_CSS: Record<CoverColor, string> = {
  red: "var(--danger)",
  orange: "var(--orange)",
  yellow: "var(--yellow)",
  green: "var(--success)",
  teal: "var(--teal)",
  cyan: "var(--secondary)",
  blue: "var(--blue)",
  indigo: "var(--indigo)",
  brand: "var(--primary)",
  fuchsia: "var(--fuchsia)",
  pink: "var(--pink)",
  slate: "var(--slate)",
};

/** Gradient presets as CSS backgrounds (135° diagonal, token endpoints).
 *  Three stops with a clear hue shift so the gradient reads even at the
 *  strip's 6px height. */
export const COVER_GRADIENT_CSS: Record<CoverGradient, string> = {
  sunset:
    "linear-gradient(135deg, var(--yellow), var(--orange) 50%, var(--danger))",
  ocean:
    "linear-gradient(135deg, var(--secondary), var(--blue) 50%, var(--indigo))",
  forest:
    "linear-gradient(135deg, var(--success), var(--teal) 50%, var(--secondary))",
  candy:
    "linear-gradient(135deg, var(--pink), var(--fuchsia) 50%, var(--primary))",
  grape:
    "linear-gradient(135deg, var(--indigo), var(--primary) 50%, var(--fuchsia))",
  steel:
    "linear-gradient(135deg, var(--slate), var(--muted-foreground) 50%, var(--secondary))",
};

/** CSS background for any cover shape (solid color or gradient). */
export function coverBackground(cover: CardCover): string {
  return cover.type === "color"
    ? COVER_COLOR_CSS[cover.value]
    : COVER_GRADIENT_CSS[cover.value];
}

/**
 * A single token behind a gradient cover — used where a gradient cannot be
 * mixed (`color-mix(in oklab, …)` with a gradient) and as the column accent's
 * tint/dot/text color. Follows the gradient's dominant/leading hue.
 */
export const COVER_GRADIENT_SOLID_CSS: Record<CoverGradient, string> = {
  sunset: "var(--orange)",
  ocean: "var(--blue)",
  forest: "var(--teal)",
  candy: "var(--pink)",
  grape: "var(--indigo)",
  steel: "var(--slate)",
};

/** A solid token for any cover shape (the color itself or a gradient's lead). */
export function coverSolid(cover: CardCover): string {
  return cover.type === "color"
    ? COVER_COLOR_CSS[cover.value]
    : COVER_GRADIENT_SOLID_CSS[cover.value];
}

export interface Column {
  id: string;
  title: string;
  /** Ordered card ids — this array defines the vertical order. */
  cardIds: string[];
  /**
   * WIP limit (TASK-13) — the max number of cards the column accepts.
   * Omitted when unset. A column can hold more (limit set below the
   * current count, undo, imports) — the counter turns red and further
   * adds/moves in are blocked until the column is below the limit again.
   */
  wipLimit?: number;
  /**
   * Column accent (TASK-164) — a card-cover color/gradient painted on the
   * column edge/header according to the board's `columnStyle`. Omitted when
   * the column has no accent; the shape is not stored per column.
   */
  accent?: CardCover;
  createdAt: number;
}

/**
 * TASK-166 board policy keys (ADR §6.3). The list is fixed: unknown keys make
 * a policy invalid instead of silently granting/removing an approval gate.
 */
export const BOARD_AGENT_POLICY_ACTIONS = [
  "move_to_done",
  "delete_card",
  "delete_column",
  "delete_label",
  "delete_checklist",
  "delete_checklist_item",
  "archive_column_cards",
  "delete_board",
  "member.invite",
  "member.update",
  "member.remove",
  "share.create",
  "share.update",
  "share.revoke",
  "share.delete",
  "attachment.delete",
  "workflow.update",
] as const;

export type BoardAgentPolicyAction =
  (typeof BOARD_AGENT_POLICY_ACTIONS)[number];

/** `Board.agentPolicy` (TASK-166): the board's destructive/done policy. */
export interface BoardAgentPolicy {
  schemaVersion: 1;
  destructive: "approval" | "deny";
  requireApprovalFor: BoardAgentPolicyAction[];
  /** The MVP supports board ADMINs only (ADR D14). */
  approverRoles: ["ADMIN"];
  maxCommandsPerRun: number;
  maxCardsPerRun: number;
  approvalTtlMinutes: number;
}

/** `NULL`/absent policy means exactly these safe defaults. */
export const DEFAULT_BOARD_AGENT_POLICY: BoardAgentPolicy = {
  schemaVersion: 1,
  destructive: "approval",
  requireApprovalFor: [
    "member.invite",
    "member.update",
    "member.remove",
    "share.create",
    "share.update",
    "share.revoke",
    "share.delete",
    "attachment.delete",
    "delete_board",
    "workflow.update",
  ],
  approverRoles: ["ADMIN"],
  maxCommandsPerRun: 100,
  maxCardsPerRun: 50,
  approvalTtlMinutes: 60,
};

/** Result of checking one untrusted board policy. */
export type BoardAgentPolicyValidation =
  { ok: true; policy: BoardAgentPolicy } | { ok: false; message: string };

/**
 * Validate and canonicalize a stored/imported board policy. Validation is
 * strict on purpose: a policy may only lower the global run limits, and an
 * unknown key must not be ignored.
 */
export function validateBoardAgentPolicy(
  value: unknown,
): BoardAgentPolicyValidation {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, message: "must be an object" };
  }
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== 1) {
    return { ok: false, message: "schemaVersion must be 1" };
  }
  if (raw.destructive !== "approval" && raw.destructive !== "deny") {
    return {
      ok: false,
      message: 'destructive must be "approval" or "deny"',
    };
  }
  if (!Array.isArray(raw.requireApprovalFor)) {
    return { ok: false, message: "requireApprovalFor must be an array" };
  }
  const seen = new Set<string>();
  const requireApprovalFor: BoardAgentPolicyAction[] = [];
  for (const entry of raw.requireApprovalFor) {
    if (
      typeof entry !== "string" ||
      !(BOARD_AGENT_POLICY_ACTIONS as readonly string[]).includes(entry)
    ) {
      return {
        ok: false,
        message: `requireApprovalFor contains an unknown action: ${String(entry)}`,
      };
    }
    if (seen.has(entry)) {
      return {
        ok: false,
        message: `requireApprovalFor repeats ${entry}`,
      };
    }
    seen.add(entry);
    requireApprovalFor.push(entry as BoardAgentPolicyAction);
  }
  if (
    !Array.isArray(raw.approverRoles) ||
    raw.approverRoles.length !== 1 ||
    raw.approverRoles[0] !== "ADMIN"
  ) {
    return { ok: false, message: 'approverRoles must be ["ADMIN"]' };
  }
  const maxCommandsPerRun = readPolicyInt(raw.maxCommandsPerRun, 1, 100);
  if (maxCommandsPerRun === null) {
    return { ok: false, message: "maxCommandsPerRun must be 1…100" };
  }
  const maxCardsPerRun = readPolicyInt(raw.maxCardsPerRun, 1, 50);
  if (maxCardsPerRun === null) {
    return { ok: false, message: "maxCardsPerRun must be 1…50" };
  }
  const approvalTtlMinutes = readPolicyInt(raw.approvalTtlMinutes, 5, 1_440);
  if (approvalTtlMinutes === null) {
    return { ok: false, message: "approvalTtlMinutes must be 5…1440" };
  }
  return {
    ok: true,
    policy: {
      schemaVersion: 1,
      destructive: raw.destructive,
      requireApprovalFor,
      approverRoles: ["ADMIN"],
      maxCommandsPerRun,
      maxCardsPerRun,
      approvalTtlMinutes,
    },
  };
}

/** Lenient read for a DB JSONB value: invalid data means "no policy". */
export function readBoardAgentPolicy(
  value: unknown,
): BoardAgentPolicy | undefined {
  if (value === null || value === undefined) return undefined;
  const checked = validateBoardAgentPolicy(value);
  return checked.ok ? checked.policy : undefined;
}

function readPolicyInt(
  value: unknown,
  min: number,
  max: number,
): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
    ? value
    : null;
}

export const EPIC_STATUSES = ["active", "completed"] as const;
export type EpicStatus = (typeof EPIC_STATUSES)[number];

export interface Epic {
  id: string;
  /** Stable board-local number as issued by the server. */
  issueNumber?: number;
  title: string;
  description?: string;
  color: "rose";
  status: EpicStatus;
  ownerId?: string;
  startDate?: number;
  dueDate?: number;
  position: number;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface EpicProgress {
  total: number;
  done: number;
  open: number;
}

export interface EpicSummary extends Omit<Epic, "description"> {
  progress: EpicProgress;
}

export interface Board {
  epics?: Epic[];
  id: string;
  title: string;
  /**
   * Reserved card-key prefix of this board (`JC` for «Janosik core»). A
   * server projection of `BoardCardKeyNamespace`; read-only in the UI.
   */
  cardKeyPrefix?: string;
  /** Ordered columns — this array defines the horizontal order. */
  columns: Column[];
  /** Cards normalized by id. */
  cards: Record<string, Card>;
  labels: Label[];
  createdAt: number;
  updatedAt: number;
  /**
   * Board-wide column accent shape (TASK-164) — rail / left / wash / title /
   * glow / glass / band / dot / signature. Omitted = `signature`, so old
   * boards and old exports keep working unchanged.
   */
  columnStyle?: ColumnAccentStyle;
  /**
   * Optional admin-configured card workflow. Absent (or `enabled: false`)
   * keeps the legacy behaviour: every cross-column move is allowed. The
   * shape is `BoardWorkflow` from `shared/src/workflow.ts`.
   */
  workflow?: import("../workflow").BoardWorkflow;
  /**
   * The stored workflow exists but failed validation (corrupt JSONB, a
   * future `schemaVersion`, …). The server then exposes an enabled workflow
   * with no transitions — every cross-column move is refused until an ADMIN
   * repairs the config — instead of silently falling back to the legacy
   * unrestricted mode. Absent on healthy boards.
   */
  workflowInvalid?: true;
  /**
   * TASK-166 board agent policy. Absent means `DEFAULT_BOARD_AGENT_POLICY`
   * (safe defaults); exported from schema version 3 onwards. Pause state is
   * operational and never travels in an export.
   */
  agentPolicy?: BoardAgentPolicy;
  /**
   * TASK-166 board-level agent pause (Unix ms). Operational state only: it is
   * never part of an export/import and does not survive a board transfer.
   */
  agentsPausedAt?: number;
  agentsPausedBy?: string;
  agentsPauseReason?: string;
  /** Set when the board is archived (not deleted) — timestamp in ms. */
  archivedAt?: number;
  /**
   * TASK-200.9 read-model marker: the complete archived card id list from the
   * summary. Archived cards may not all be in `cards` yet (pages stream in),
   * so deep links use this list to prove a card belongs to the board before
   * its detail read. Absent on full aggregates and local boards.
   */
  archivedCardIds?: string[];
}

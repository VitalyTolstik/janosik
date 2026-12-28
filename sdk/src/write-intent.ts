import type { capabilities } from "./capabilities";
import type { DirectIntent } from "./direct-operations";

/** The command transport checks this union against its complete registry. */
export type BoardCommand =
  | "RENAME_BOARD"
  | "SET_BOARD_COLUMN_STYLE"
  | "SET_BOARD_WORKFLOW"
  | "ARCHIVE_BOARD"
  | "UNARCHIVE_BOARD"
  | "ADD_COLUMN"
  | "RENAME_COLUMN"
  | "DELETE_COLUMN"
  | "DUPLICATE_COLUMN"
  | "MOVE_COLUMN"
  | "SORT_COLUMN"
  | "SET_COLUMN_WIP_LIMIT"
  | "SET_COLUMN_ACCENT"
  | "SET_COLUMN_CARD_ORDER"
  | "ADD_EPIC"
  | "UPDATE_EPIC"
  | "SET_EPIC_STATUS"
  | "SET_CARD_EPIC"
  | "DELETE_EPIC"
  | "RESTORE_EPIC"
  | "ADD_CARD"
  | "UPDATE_CARD"
  | "TOUCH_CARD"
  | "DELETE_CARD"
  | "ARCHIVE_CARD"
  | "UNARCHIVE_CARD"
  | "ARCHIVE_COLUMN_CARDS"
  | "SET_CARD_DUE_DATE"
  | "SET_CARD_PRIORITY"
  | "SET_CARD_ASSIGN"
  | "CLAIM_CARD"
  | "SET_CARD_TASK_SPEC"
  | "ADD_CARD_LINK"
  | "REMOVE_CARD_LINK"
  | "SET_CARD_COVER"
  | "MOVE_CARD"
  | "DUPLICATE_CARD"
  | "SET_CARD_LABEL"
  | "ADD_LABEL"
  | "RENAME_LABEL"
  | "SET_LABEL_COLOR"
  | "DELETE_LABEL"
  | "ADD_CHECKLIST"
  | "RENAME_CHECKLIST"
  | "DELETE_CHECKLIST"
  | "ADD_CHECKLIST_ITEM"
  | "SET_CHECKLIST_ITEM_DONE"
  | "RENAME_CHECKLIST_ITEM"
  | "DELETE_CHECKLIST_ITEM"
  | "RESTORE_CARD"
  | "RESTORE_COLUMN"
  | "RESTORE_COLUMN_CARDS"
  | "RESTORE_LABEL"
  | "RESTORE_CHECKLIST"
  | "RESTORE_CHECKLIST_ITEM";

export interface BoardUsage {
  /** Includes archived cards even if their source column was deleted. */
  readonly cards: number;
  readonly archivedCards: number;
  readonly columns: number;
  readonly epics: number;
  readonly checklists: number;
  readonly checklistItems: number;
  /** Includes inline files and attachments on archived cards. */
  readonly attachments: number;
}

/** A fresh command in execution order. */
export interface ValidatedCommand {
  readonly operation: BoardCommand;
  readonly commandId: string;
  readonly requestHash: string;
  readonly changed: boolean;
  /** The validated claim operation explicitly releases a card. */
  readonly releasesClaim: boolean;
  readonly before: BoardUsage;
  readonly after: BoardUsage;
}

/** Live lists per card, or live items per checklist, across an entire batch. */
export interface ChecklistChange {
  readonly scope: "card" | "checklist";
  readonly id: string;
  readonly before: number;
  readonly after: number;
}

/** A server-classified attempt to apply a plan or compensate a run. */
export interface ExecutionIntent {
  readonly actorId: string;
  readonly boardId: string;
  readonly kind: "plan" | "revert";
}

/** The original width of a fresh or mixed batch before applying its first command. */
export interface BatchAdmission {
  readonly actorId: string;
  readonly actorType: "human" | "agent" | "admin";
  readonly boardId: string;
  readonly submittedCommands: number;
}

/** A stored lease. Interpret expiry against the database clock at decision time. */
export interface CardClaim {
  readonly holderId: string;
  /** Unix milliseconds. */
  readonly leaseUntil: number;
}

/** Net change for a card over the entire transaction, including deletion and restoration. */
export interface ClaimChange {
  readonly cardId: string;
  readonly before: CardClaim | null;
  readonly after: CardClaim | null;
}

/** One complete batch with at least one fresh command. */
export interface ValidatedIntent extends BatchAdmission {
  /** The real administrator behind a delegated board write, when present. */
  readonly adminId: string | null;
  /** True only for the built-in seed inside the board creation transaction. */
  readonly initialBatch: boolean;
  readonly actorRole: "ADMIN" | "MEMBER" | "VIEWER";
  readonly agentSessionId: string | null;
  readonly apiTokenId: string | null;
  /** Null for ordinary writes, including batches and board seeds. */
  readonly executionKind: ExecutionIntent["kind"] | null;
  readonly freshCommands: number;
  readonly commands: readonly ValidatedCommand[];
  readonly checklistChanges: readonly ChecklistChange[];
  readonly claimChanges: readonly ClaimChange[];
  readonly before: BoardUsage;
  readonly after: BoardUsage;
}

/** Conflicts are the default. Only redacted account refusals can omit a temporary delay. */
type Refusal =
  | { readonly status?: undefined; readonly retryAfter?: number }
  | { readonly status: 403; readonly retryAfter?: never }
  | { readonly status: 413; readonly retryAfter?: never }
  | { readonly status: 429; readonly retryAfter: number }
  | {
      readonly status: 429;
      readonly retryAfter?: never;
      readonly quota: RedactedAccountQuota;
    };

type RedactedAccountQuota = QuotaDetailsV1 & {
  readonly scope: "account";
  readonly used?: never;
  readonly reserved?: never;
  readonly limit?: never;
  readonly remaining?: never;
  readonly resetAt?: never;
};

/** Public values only. Omit counters unless this caller may see them. */
export interface QuotaDetailsV1 {
  readonly version: 1;
  readonly metric: string;
  readonly scope: "account" | "board" | "card" | "checklist" | "comment";
  readonly unit: string;
  readonly dimension?: string;
  readonly used?: number;
  readonly reserved?: number;
  readonly limit?: number;
  readonly remaining?: number;
  readonly requested?: number;
  /** Unix milliseconds for a window with a known reset. */
  readonly resetAt?: number;
}

/** Bounded diagnostics for the authenticated master journal. */
export interface QuotaAuditFact {
  readonly version: 1;
  readonly revision: number;
  readonly metric: string;
  readonly scope: QuotaDetailsV1["scope"];
  readonly decision: "observed" | "blocked" | "near" | "exhausted";
  readonly before?: number;
  readonly after?: number;
  readonly limit?: number;
}

interface RefusalDetails {
  readonly code: string;
  readonly quota?: QuotaDetailsV1;
}

/** Limits enforced during file intake after a successful reservation. */
export interface UploadLimits {
  readonly fileSize?: RefusalDetails & {
    readonly bytes: number;
    readonly audit?: QuotaAuditFact;
  };
  readonly videoDisabled?: RefusalDetails & { readonly audit?: QuotaAuditFact };
}

export type Decision =
  | {
      readonly kind: "allow";
      /** Only on attachment.reserve, further bounded by the runtime. */
      readonly uploadLimits?: UploadLimits;
    }
  | ({ readonly kind: "deny" } & RefusalDetails & Refusal);

export type DbValue = string | number | boolean | bigint | Date | null;

/** A tagged query on the caller's transaction, valid only during the check. */
export interface SqlPort {
  query<Row>(parts: TemplateStringsArray, ...values: DbValue[]): Promise<Row[]>;
  /** Active only during the check. Diagnostics are settled by the runtime. */
  recordQuotaAudit?(fact: QuotaAuditFact): void;
}

/** Only facts about a newly inserted user. Credentials never cross this port. */
export interface NewAccount {
  readonly userId: string;
  readonly source: "password" | "bootstrap" | "oauth" | "admin";
}

/**
 * Actual rows at creation, before optional starter commands. An import has
 * all its contents already and uses one decision for the entire envelope.
 */
export interface BoardCreation {
  readonly ownerId: string;
  readonly adminId: string | null;
  readonly apiTokenId: string | null;
  readonly source: "blank" | "template" | "import" | "admin";
  readonly boards: readonly {
    readonly boardId: string;
    /** Includes the board itself. Omits internal placeholders and join rows. */
    readonly createdObjects: number;
    readonly usage: BoardUsage;
  }[];
}

/** A public readiness check or a pending account verified under the caller’s lock. */
export interface RegistrationAdmission {
  readonly userId: string | null;
}

export interface WritePolicy {
  readonly requires: typeof capabilities;
  /** Before membership and board locks. Use only nonblocking, transaction-scoped admission. */
  admitExecution(tx: SqlPort, intent: ExecutionIntent): Promise<Decision>;
  admitBatch(tx: SqlPort, intent: BatchAdmission): Promise<Decision>;
  direct(tx: SqlPort, intent: DirectIntent): Promise<Decision>;
  /** Filter a bounded set of deleted boards to the host's actual owner. */
  ownedDeletedBoards?(
    tx: SqlPort,
    intent: { readonly actorId: string; readonly boardIds: readonly string[] },
  ): Promise<readonly string[]>;
  /** Optional hosted admission. No email, password or code crosses the port. */
  admitRegistration?(
    tx: SqlPort,
    intent: RegistrationAdmission,
  ): Promise<Decision>;
  provision(tx: SqlPort, account: NewAccount): Promise<Decision>;
  createBoards(tx: SqlPort, intent: BoardCreation): Promise<Decision>;
  check(tx: SqlPort, intent: ValidatedIntent): Promise<Decision>;
}

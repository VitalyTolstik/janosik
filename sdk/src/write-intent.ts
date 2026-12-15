import type { capabilities } from "./capabilities";

/** Only validated, fresh card additions reach this version of the policy. */
export interface ValidatedIntent {
  readonly operation: "ADD_CARD";
  readonly boardId: string;
  readonly actorId: string;
  readonly apiTokenId: string | null;
  readonly commandId: string;
  readonly requestHash: string;
  readonly freshCommands: number;
  readonly cardsBefore: number;
  readonly cardsAfter: number;
}

export type Decision =
  | { readonly kind: "allow" }
  | {
      readonly kind: "deny";
      readonly code: string;
      readonly retryAfter?: number;
    };

export type DbValue = string | number | boolean | bigint | Date | null;

/** A tagged query on the caller's transaction, valid only during the check. */
export interface SqlPort {
  query<Row>(parts: TemplateStringsArray, ...values: DbValue[]): Promise<Row[]>;
}

export interface WritePolicy {
  readonly requires: typeof capabilities;
  check(tx: SqlPort, intent: ValidatedIntent): Promise<Decision>;
}

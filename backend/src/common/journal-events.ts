import { Logger } from "@nestjs/common";
import type {
  JournalEntityRef,
  JournalEntry,
  QuotaAuditFact,
} from "@janosik/shared";

export type Reference = Omit<JournalEntityRef, "ref"> & { id: string };

export interface QuotaAuditAttempt {
  requestId: string;
  attempt: string;
  startedAt: Date;
  event: "demo.command" | "commands.create" | "http.pending";
  facts: readonly QuotaAuditFact[];
  refusal?: { status: 403 | 409 | 413 | 429 | 503; code: string };
}

interface HistorySink {
  external(event: JournalEntry, refs: Reference[]): void;
  quotaAudit(record: QuotaAuditAttempt): void;
}

let active: HistorySink | undefined;
const early: Array<[JournalEntry, Reference[]]> = [];
let earlyLost = false;

export function bindHistory(sink: HistorySink) {
  active = sink;
  for (const [event, refs] of early.splice(0)) sink.external(event, refs);
  return { lost: earlyLost };
}

export function unbindHistory(sink: HistorySink) {
  if (active === sink) active = undefined;
}

/** Buffer background events until the application initializes its history sink. */
export function recordHistoryEvent(
  event: JournalEntry,
  refs: Reference[] = [],
) {
  if (active) active.external(event, refs);
  else if (early.length < 128) early.push([event, refs]);
  else if (!earlyLost) {
    earlyLost = true;
    Logger.error({ event: "history_buffer_full" }, "JournalHistory");
  }
}

/** Finish diagnostics for an existing worker attempt or a late HTTP commit. */
export function recordQuotaAuditAttempt(record: QuotaAuditAttempt): void {
  active?.quotaAudit(record);
}

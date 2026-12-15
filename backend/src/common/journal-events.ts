import { Logger } from "@nestjs/common";
import type { JournalEntityRef, JournalEntry } from "@janosik/shared";

export type Reference = Omit<JournalEntityRef, "ref"> & { id: string };

interface HistorySink {
  external(event: JournalEntry, refs: Reference[]): void;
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

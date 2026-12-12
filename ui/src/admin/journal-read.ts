import type {
  JournalPage,
  JournalRecord,
  JournalHistoryQuery,
  JournalHistoryPage,
  JournalQuery,
} from "@janosik/shared";
import { failureRequestId } from "@/utils/failure-diagnostics";

export const controlClass =
  "mt-1 h-10 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-ui-body text-foreground focus-visible:outline-2 focus-visible:outline-ring";

export function validJournalIdentifier(value: string) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) && !/jnk_/i.test(value);
}

export type JournalRows = Omit<JournalPage, keyof JournalHealth> &
  Partial<
    Pick<
      JournalHistoryPage,
      | "boards"
      | "incomplete"
      | "observedSince"
      | "pendingDeliveries"
      | "rejectedDeliveries"
    >
  >;
export type JournalFilters = {
  period: string;
  level: JournalQuery["level"] | "";
  source: JournalQuery["source"] | "";
  range?: { since: string; until: string };
  mode?: JournalHistoryQuery["mode"];
};
export type JournalCriteria = {
  code: string;
  filters: JournalFilters;
  match?: JournalQuery["match"];
  object?: Pick<JournalHistoryQuery, "kind" | "value" | "boardId">;
  historyTime?: number;
  returnTo?: "history" | "matches" | "events";
};

export const DEFAULT_CRITERIA: JournalCriteria = {
  code: "",
  filters: { period: "60", level: "", source: "" },
};

export function journalQuery({
  code,
  filters,
  match,
  object,
}: JournalCriteria): JournalQuery | JournalHistoryQuery {
  if (code) return { requestId: code, ...(match ? { match } : {}) };
  const filter = {
    since:
      filters.range?.since ??
      (filters.period
        ? String(Date.now() - Number(filters.period) * 60_000)
        : undefined),
    until: filters.range?.until,
    level: filters.level || undefined,
    source: filters.source || undefined,
  };
  return object ? { ...object, ...filter, mode: filters.mode } : filter;
}

export type JournalHealth = Pick<
  JournalPage,
  | "storage"
  | "historyCapacity"
  | "faults"
  | "transportDropped"
  | "rejected"
  | "proxyDuplicates"
>;

export function readJournalPage(page: JournalPage) {
  const {
    storage,
    historyCapacity,
    faults,
    transportDropped,
    rejected,
    proxyDuplicates,
    ...rows
  } = page;
  return {
    rows,
    health: {
      storage,
      historyCapacity,
      faults,
      transportDropped,
      rejected,
      proxyDuplicates,
    },
  };
}

function unique(records: JournalRecord[]) {
  return [...new Map(records.map((row) => [row.id, row])).values()];
}

export function appendJournalRows(
  previous: JournalRows,
  rows: JournalRows,
): JournalRows {
  const records = unique([...previous.records, ...rows.records]);
  const ids = new Set(records.map((record) => record.id));
  const linked = unique([
    ...(previous.linked ?? []),
    ...(rows.linked ?? []),
  ]).filter((record) => !ids.has(record.id));
  return {
    ...rows,
    records,
    linked,
    incomplete: previous.incomplete || rows.incomplete,
    observedSince: rows.observedSince ?? previous.observedSince,
    rejectedDeliveries: rows.rejectedDeliveries ?? previous.rejectedDeliveries,
    pendingDeliveries: rows.pendingDeliveries ?? previous.pendingDeliveries,
    incompleteLinks: previous.incompleteLinks || rows.incompleteLinks,
    cursorExpired: previous.cursorExpired || rows.cursorExpired,
    unindexed: previous.unindexed || rows.unindexed,
  };
}

// A retained list is a reading position, never a snapshot of storage health.
export function retainedJournalRows(
  rows: JournalRows,
  storage: JournalPage["storage"],
) {
  const segments = new Set(
    storage.files.flatMap((file) => {
      const segment = /^journal-(\d+)\.sqlite$/.exec(file.name);
      return segment ? [Number(segment[1])] : [];
    }),
  );
  const removed = (id: string) => {
    const segment = /^(\d+):/.exec(id);
    return segments.size > 0 && !!segment && !segments.has(Number(segment[1]));
  };
  const retained = (r: JournalRecord) =>
    !removed(r.id) &&
    (storage.oldestAt === null || (r.occurredAt ?? r.time) >= storage.oldestAt);
  const records = rows.records.filter(retained);
  const linked = rows.linked?.filter(retained);
  const expired =
    records.length !== rows.records.length ||
    linked?.length !== rows.linked?.length ||
    (!!rows.nextCursor && removed(rows.nextCursor));
  if (!expired) return rows;
  return { ...rows, records, linked, cursorExpired: true, nextCursor: null };
}

export function journalReadFailure(error: unknown, cursor?: string) {
  const err = error instanceof Error ? error : undefined;
  const status = err && "status" in err ? err.status : undefined;
  const body = err && "body" in err ? err.body : undefined;
  const retryAfter =
    body && typeof body === "object" && "retryAfter" in body
      ? body.retryAfter
      : undefined;
  const retryAt =
    err && "retryAt" in err && typeof err.retryAt === "number"
      ? err.retryAt
      : typeof retryAfter === "number" &&
          Number.isSafeInteger(retryAfter) &&
          retryAfter >= 0
        ? Date.now() + retryAfter * 1000
        : undefined;
  const kind =
    status === 429
      ? "limited"
      : status === 401 || status === 403
        ? "denied"
        : cursor && (status === 400 || status === 410)
          ? "expired"
          : status === 400
            ? "invalid"
            : "unavailable";
  return {
    kind,
    cursor: kind === "expired" ? undefined : cursor,
    retryAt:
      (status === 429 || status === 503) && Number.isSafeInteger(retryAt)
        ? retryAt
        : undefined,
    requestId: failureRequestId(error),
  } as const;
}

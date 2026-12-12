import { useCallback, useEffect, useRef, useState } from "react";
import type { JournalHistoryQuery, JournalQuery } from "@janosik/shared";
import { adminApi } from "./admin-client";
import {
  appendJournalRows,
  DEFAULT_CRITERIA,
  journalQuery,
  journalReadFailure,
  readJournalPage,
  retainedJournalRows,
  type JournalCriteria,
  type JournalHealth,
  type JournalRows,
} from "./journal-read";

interface Position {
  rows: JournalRows;
  query: JournalQuery | JournalHistoryQuery;
  criteria: JournalCriteria;
  rowId: string;
  offset?: number;
}

type Request = {
  criteria: JournalCriteria;
  cursor?: string;
  origin?: Position;
  healthOnly?: boolean;
  newSearch?: boolean;
  onSuccess?: () => void;
};

function restoreFocus({ rowId, offset }: Position) {
  const scroller = document.getElementById("admin-main");
  const entry = document.getElementById("journal-entry-" + rowId);
  if (entry && scroller && offset !== undefined) {
    scroller.scrollTop += entry.getBoundingClientRect().top - offset;
    entry.focus({ preventScroll: true });
  } else {
    (entry ?? document.getElementById("journal-records-title"))?.focus();
  }
}

export function useJournal() {
  const [criteria, setCriteria] = useState(DEFAULT_CRITERIA);
  const [page, setPage] = useState<JournalRows>();
  const [health, setHealth] = useState<JournalHealth>();
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<
    ReturnType<typeof journalReadFailure> & { request: Request }
  >();
  const [remaining, setRemaining] = useState(0);
  const generation = useRef(0);
  const activeQuery = useRef<JournalQuery | JournalHistoryQuery>({});
  const trail = useRef<Position[]>([]);
  const retryAt = unavailable?.retryAt;

  useEffect(() => {
    if (!retryAt) return;
    const timer = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
      setRemaining(seconds);
      if (!seconds) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);

  const load = useCallback(async (request: Request) => {
    const { criteria, cursor, origin, healthOnly } = request;
    const current = ++generation.current;
    setLoading(true);
    setUnavailable(undefined);
    const query = healthOnly
      ? {}
      : cursor
        ? { ...activeQuery.current, cursor }
        : journalQuery(criteria);
    try {
      let rows: JournalRows;
      if ("kind" in query) {
        rows = await adminApi.getJournalHistory(query);
      } else {
        const result = readJournalPage(await adminApi.getJournal(query));
        if (current !== generation.current) return;
        setHealth(result.health);
        for (const position of trail.current) {
          if (!position.criteria.object)
            position.rows = retainedJournalRows(
              position.rows,
              result.health.storage,
            );
        }
        if (origin && !origin.criteria.object)
          origin.rows = retainedJournalRows(origin.rows, result.health.storage);
        if (healthOnly) {
          setPage((previous) =>
            previous && !previous.boards
              ? retainedJournalRows(previous, result.health.storage)
              : previous,
          );
          return;
        }
        rows = result.rows;
      }
      if (current !== generation.current) return;
      if (origin) {
        trail.current = [...trail.current.slice(-7), origin];
        document.getElementById("journal-records-title")?.focus();
      } else if (
        request.newSearch ||
        (!cursor && !criteria.code && !criteria.object)
      ) {
        trail.current = [];
      }
      if (!cursor) activeQuery.current = query;
      setCriteria(criteria);
      request.onSuccess?.();
      setPage((previous) =>
        cursor && previous ? appendJournalRows(previous, rows) : rows,
      );
    } catch (error) {
      if (current !== generation.current) return;
      const failure = journalReadFailure(error, cursor);
      const { retryAt } = failure;
      setRemaining(
        retryAt ? Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) : 0,
      );
      setUnavailable({
        ...failure,
        request: { ...request, cursor: failure.cursor },
      });
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const mount = generation.current;
    queueMicrotask(() => {
      if (mount === generation.current)
        void load({ criteria: DEFAULT_CRITERIA });
    });
    return () => {
      generation.current += 1;
    };
  }, [load]);

  function position(rowId: string): Position | undefined {
    if (!page) return;
    return {
      criteria,
      rows: page,
      query: activeQuery.current,
      rowId,
      offset: document
        .getElementById("journal-entry-" + rowId)
        ?.getBoundingClientRect().top,
    };
  }

  function back() {
    const saved = trail.current.pop();
    if (saved) {
      generation.current += 1;
      activeQuery.current = saved.query;
      setCriteria(saved.criteria);
      setPage(saved.rows);
      setUnavailable(undefined);
      requestAnimationFrame(() => restoreFocus(saved));
      return saved.criteria;
    }
    const next = {
      code: "",
      filters: criteria.object ? DEFAULT_CRITERIA.filters : criteria.filters,
    };
    void load({ criteria: next });
    return next;
  }

  function retentionChanged(segmentMiB?: number) {
    if (segmentMiB) {
      setHealth(
        (previous) =>
          previous && {
            ...previous,
            storage: {
              ...previous.storage,
              maxBytes: previous.storage.maxFiles * segmentMiB * 1_048_576,
            },
          },
      );
    }
    void load({ criteria, healthOnly: true });
  }

  return {
    busy: loading || remaining > 0,
    loading,
    criteria,
    page,
    health,
    unavailable,
    remaining,
    back,
    load,
    position,
    retentionChanged,
  };
}

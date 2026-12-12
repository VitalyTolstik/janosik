import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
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

function focusResult(element: HTMLElement | null, offset?: number) {
  if (!element) return;
  element.focus({ preventScroll: true });
  if (offset !== undefined) {
    // Restore the visible position in the settings pane, also after a resize.
    for (
      let parent = element.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (!/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) continue;
      const rect = element.getBoundingClientRect();
      const bounds = parent.getBoundingClientRect();
      const target = Math.max(
        bounds.top,
        Math.min(offset, bounds.bottom - rect.height),
      );
      parent.scrollTop += rect.top - target;
      break;
    }
  }
  element.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

export function useJournal() {
  const [criteria, setCriteria] = useState(DEFAULT_CRITERIA);
  const [page, setPage] = useState<JournalRows>();
  const [health, setHealth] = useState<JournalHealth>();
  const [historyCapacity, setHistoryCapacity] =
    useState<JournalHealth["historyCapacity"]>();
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<
    ReturnType<typeof journalReadFailure> & { request: Request }
  >();
  const [remaining, setRemaining] = useState(0);
  const generation = useRef(0);
  const activeQuery = useRef<JournalQuery | JournalHistoryQuery>({});
  const trail = useRef<Position[]>([]);
  const retryAt = unavailable?.retryAt;
  const focus = useRef<Position | "result" | "failure">();

  useLayoutEffect(() => {
    const target = focus.current;
    if (!target || loading) return;
    focus.current = undefined;
    const heading = document.getElementById("journal-records-title");
    if (typeof target === "object") {
      const row = document.getElementById("journal-entry-" + target.rowId);
      focusResult(row ?? heading, row ? target.offset : undefined);
      return;
    }
    const message =
      target === "failure" ? "journal-read-error" : "journal-empty";
    focusResult(document.getElementById(message) ?? heading);
  }, [loading, page, unavailable]);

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
    focus.current = undefined;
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
        const result = await adminApi.getJournalHistory(query);
        if (current !== generation.current) return;
        if (result.historyCapacity !== undefined)
          setHistoryCapacity(result.historyCapacity);
        rows = result;
      } else {
        const result = readJournalPage(await adminApi.getJournal(query));
        if (current !== generation.current) return;
        setHealth(result.health);
        if (result.health.historyCapacity !== undefined)
          setHistoryCapacity(result.health.historyCapacity);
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
      } else if (
        request.newSearch ||
        (!cursor && !criteria.code && !criteria.object)
      ) {
        trail.current = [];
      }
      if (request.newSearch) focus.current = "result";
      if (!cursor) activeQuery.current = query;
      setCriteria(criteria);
      request.onSuccess?.();
      setPage((previous) =>
        cursor && previous ? appendJournalRows(previous, rows) : rows,
      );
    } catch (error) {
      if (current !== generation.current) return;
      if (request.newSearch) focus.current = "failure";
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
      focus.current = saved;
      setLoading(false);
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
    historyCapacity,
    unavailable,
    remaining,
    back,
    load,
    position,
    retentionChanged,
  };
}

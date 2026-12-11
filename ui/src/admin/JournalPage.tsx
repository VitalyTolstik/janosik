import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowDown,
  Loader2,
  RefreshCw,
  Search,
  TriangleAlert,
} from "lucide-react";
import { Link } from "react-router-dom";
import {
  supportRequestId,
  type JournalLevel,
  type JournalPage as Page,
  type JournalQuery,
  type JournalSource,
} from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { useHour12, useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { adminApi } from "./admin-client";
import { useAdminT } from "./admin-i18n";
import { JournalRecordRow } from "./JournalRecordRow";
import { JournalStorage } from "./JournalStorage";
import { PageHeader, Panel } from "./ui";

const LEVELS = ["debug", "info", "warn", "error"] as const;
const SOURCES = ["api", "mcp"] as const;
const controlClass =
  "mt-1 h-10 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-ui-body text-foreground focus-visible:outline-2 focus-visible:outline-ring";

type Filters = {
  period: string;
  level: JournalLevel | "";
  source: JournalSource | "";
};
type Criteria = { code: string; filters: Filters };

const DEFAULT_CRITERIA: Criteria = {
  code: "",
  filters: { period: "60", level: "", source: "" },
};

export function JournalPage() {
  const t = useAdminT();
  const { lang } = useI18n();
  const hour12 = useHour12();
  const [draftCode, setDraftCode] = useState("");
  const [criteria, setCriteria] = useState(DEFAULT_CRITERIA);
  const [page, setPage] = useState<Page>();
  const [busy, setBusy] = useState(true);
  const [unavailable, setUnavailable] = useState<{ cursor?: string }>();
  const [invalidCode, setInvalidCode] = useState(false);
  const recordsHeading = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);
  const activeQuery = useRef<JournalQuery>({});

  const load = useCallback(
    async ({ code, filters }: Criteria, cursor?: string) => {
      const current = ++generation.current;
      setBusy(true);
      setUnavailable(undefined);
      const query: JournalQuery = cursor
        ? { ...activeQuery.current, cursor }
        : code
          ? { requestId: code }
          : {
              since: filters.period
                ? String(Date.now() - Number(filters.period) * 60_000)
                : undefined,
              level: filters.level || undefined,
              source: filters.source || undefined,
            };
      try {
        const result = await adminApi.getJournal(query);
        if (current !== generation.current) return;
        if (!cursor) activeQuery.current = query;
        setPage((previous) =>
          cursor && previous
            ? { ...result, records: [...previous.records, ...result.records] }
            : result,
        );
      } catch (error) {
        if (current !== generation.current) return;
        if (
          code &&
          error instanceof Error &&
          "status" in error &&
          error.status === 400
        ) {
          setInvalidCode(true);
        } else {
          setUnavailable({ cursor });
        }
      } finally {
        if (current === generation.current) setBusy(false);
      }
    },
    [],
  );

  useEffect(() => {
    const mount = generation.current;
    queueMicrotask(() => {
      if (mount === generation.current) void load(DEFAULT_CRITERIA);
    });
    return () => {
      generation.current += 1;
    };
  }, [load]);

  function apply(next: Criteria) {
    setCriteria(next);
    setPage(undefined);
    void load(next);
  }

  function findCode(code: string) {
    setDraftCode(code);
    const invalid = Boolean(code && !supportRequestId(code));
    setInvalidCode(invalid);
    if (!invalid) apply({ ...criteria, code });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    findCode(draftCode.trim());
  }

  function updateFilters(filters: Filters) {
    apply({ code: "", filters });
  }

  const formatter = new Intl.DateTimeFormat(lang, {
    dateStyle: "short",
    timeStyle: "medium",
    hour12,
  });
  const date = (timestamp: number | null) =>
    timestamp === null ? "—" : formatter.format(timestamp);
  const number = new Intl.NumberFormat(lang);
  const apiLost = page?.transportDropped?.api ?? 0;
  const mcpLost = page?.transportDropped?.mcp ?? 0;
  const rejected = page?.rejected ?? 0;
  const hasLoss = apiLost > 0 || mcpLost > 0 || rejected > 0;

  return (
    <div
      className="w-full max-w-6xl min-w-0 space-y-3 p-3 sm:p-4"
      data-testid="admin-journal"
    >
      <PageHeader
        title={t("admin.journal.title")}
        subtitle={t("admin.journal.subtitle")}
        actions={
          <Button asChild size="sm" variant="outline">
            <Link to="?tab=observability">
              <ArrowLeft aria-hidden />
              {t("admin.observability.title")}
            </Link>
          </Button>
        }
      />
      <Panel className="p-3 sm:p-4">
        <form
          className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end"
          onSubmit={submit}
        >
          <div className="min-w-0">
            <label
              htmlFor="journal-support-code"
              className="text-ui-label font-medium"
            >
              {t("admin.journal.supportCode")}
            </label>
            <input
              id="journal-support-code"
              className={cn(controlClass, "font-mono placeholder:font-sans")}
              value={draftCode}
              maxLength={256}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={t("admin.journal.pasteCode")}
              aria-describedby={
                invalidCode ? "journal-invalid-code" : "journal-search-hint"
              }
              aria-invalid={invalidCode || undefined}
              onChange={(event) => {
                setDraftCode(event.target.value);
                setInvalidCode(false);
              }}
            />
          </div>
          <Button
            className="h-10"
            type="submit"
            disabled={busy || !draftCode.trim()}
          >
            <Search aria-hidden />
            {t("admin.journal.search")}
          </Button>
          {invalidCode ? (
            <p
              id="journal-invalid-code"
              role="alert"
              className="text-ui-meta text-(--agent-tone-danger) sm:col-span-2"
            >
              {t("admin.journal.invalid")}
            </p>
          ) : (
            <p
              id="journal-search-hint"
              className="text-ui-meta text-muted-foreground sm:col-span-2"
            >
              {t("admin.journal.exactHint")}
            </p>
          )}
        </form>
      </Panel>
      {page?.storage ? (
        <JournalStorage storage={page.storage} date={date} />
      ) : null}
      <Panel className="min-w-0" aria-labelledby="journal-records-title">
        <div className="space-y-3 border-b border-border p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h2
                id="journal-records-title"
                ref={recordsHeading}
                tabIndex={-1}
                className="text-ui-body font-semibold"
              >
                {t(
                  criteria.code
                    ? "admin.journal.matches"
                    : "admin.journal.events",
                )}
              </h2>
              {page && page.records.length > 0 ? (
                <span
                  className="text-ui-meta text-muted-foreground"
                  aria-live="polite"
                >
                  {t("admin.journal.loaded", {
                    count: number.format(page.records.length),
                  })}
                </span>
              ) : null}
            </div>
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => void load(criteria)}
            >
              <RefreshCw aria-hidden />
              {t("admin.journal.refresh")}
            </Button>
          </div>
          {criteria.code ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/20 bg-primary/5 p-2.5 text-ui-meta">
              <div className="min-w-0">
                <code className="block [overflow-wrap:anywhere]">
                  {criteria.code}
                </code>
                <span className="text-muted-foreground">
                  {t("admin.journal.allRetainedScope")}
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                type="button"
                disabled={busy}
                onClick={() => findCode("")}
              >
                <ArrowLeft aria-hidden />
                {t("admin.journal.backToEvents")}
              </Button>
            </div>
          ) : (
            <fieldset
              disabled={busy}
              className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3"
            >
              <label className="col-span-2 min-w-0 text-ui-meta font-medium sm:col-span-1">
                {t("admin.journal.period")}
                <select
                  className={controlClass}
                  value={criteria.filters.period}
                  onChange={(event) =>
                    updateFilters({
                      ...criteria.filters,
                      period: event.target.value,
                    })
                  }
                >
                  <option value="15">{t("admin.journal.last15")}</option>
                  <option value="60">{t("admin.journal.lastHour")}</option>
                  <option value="1440">{t("admin.journal.lastDay")}</option>
                  <option value="">{t("admin.journal.retained")}</option>
                </select>
              </label>
              <label className="min-w-0 text-ui-meta font-medium">
                {t("admin.journal.level")}
                <select
                  className={controlClass}
                  value={criteria.filters.level}
                  onChange={(event) =>
                    updateFilters({
                      ...criteria.filters,
                      level: event.target.value as Filters["level"],
                    })
                  }
                >
                  <option value="">{t("admin.journal.allLevels")}</option>
                  {LEVELS.map((level) => (
                    <option key={level} value={level}>
                      {t(`admin.journal.level.${level}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="min-w-0 text-ui-meta font-medium">
                {t("admin.journal.source")}
                <select
                  className={controlClass}
                  value={criteria.filters.source}
                  onChange={(event) =>
                    updateFilters({
                      ...criteria.filters,
                      source: event.target.value as Filters["source"],
                    })
                  }
                >
                  <option value="">{t("admin.journal.allSources")}</option>
                  {SOURCES.map((source) => (
                    <option key={source} value={source}>
                      {source.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
          )}
        </div>
        {hasLoss ? (
          <div
            role="status"
            className="flex items-start gap-2 border-b border-warning/20 bg-warning/5 p-3 text-ui-meta sm:px-4"
          >
            <TriangleAlert
              className="mt-0.5 size-4 shrink-0 text-(--chip-warning)"
              aria-hidden
            />
            <div className="space-y-1">
              <p className="font-medium text-(--chip-warning)">
                {t("admin.journal.partial")}
              </p>
              {apiLost > 0 ? (
                <p>
                  {t("admin.journal.apiRecordsMissing", {
                    count: number.format(apiLost),
                  })}
                </p>
              ) : null}
              {mcpLost > 0 ? (
                <p>
                  {t("admin.journal.mcpRecordsMissing", {
                    count: number.format(mcpLost),
                  })}
                </p>
              ) : null}
              {rejected > 0 ? (
                <p>
                  {t("admin.journal.recordsRejected", {
                    count: number.format(rejected),
                  })}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
        {busy && !page ? (
          <p
            role="status"
            className="flex items-center gap-2 p-4 text-ui-body text-muted-foreground"
          >
            <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />
            {t("admin.journal.loading")}
          </p>
        ) : null}
        {unavailable ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-3 text-ui-body sm:px-4"
          >
            <div className="flex items-start gap-2">
              <AlertCircle
                className="mt-0.5 size-4 shrink-0 text-(--agent-tone-danger)"
                aria-hidden
              />
              <div>
                <p>{t("admin.journal.unavailable")}</p>
                {page ? (
                  <p className="text-ui-meta text-muted-foreground">
                    {t("admin.journal.previousResults")}
                  </p>
                ) : null}
              </div>
            </div>
            <Button
              size="sm"
              variant="outline"
              type="button"
              onClick={() => void load(criteria, unavailable.cursor)}
            >
              {t("admin.common.retry")}
            </Button>
          </div>
        ) : null}
        {page?.records.length === 0 && !unavailable && !busy ? (
          <div className="flex items-start gap-2 p-4 text-ui-body">
            <Search
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              aria-hidden
            />
            <div>
              <p>
                {t(
                  criteria.code
                    ? "admin.journal.notFound"
                    : "admin.journal.empty",
                )}
              </p>
              <p className="mt-1 text-ui-meta text-muted-foreground">
                {t(
                  criteria.code
                    ? "admin.journal.checkCode"
                    : "admin.journal.tryFilters",
                )}
              </p>
              {criteria.code && page.storage.oldestAt !== null ? (
                <p className="mt-1 text-ui-meta text-muted-foreground">
                  {t("admin.journal.availableRange")}{" "}
                  <span className="tabular-nums">
                    {date(page.storage.oldestAt)} –{" "}
                    {date(page.storage.latestAt)}
                  </span>
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
        {page?.records.length ? (
          <ul className="divide-y divide-border" aria-busy={busy}>
            {page.records.map((record) => (
              <JournalRecordRow
                key={record.id}
                record={record}
                date={date(record.time)}
                activeCode={criteria.code}
                onFind={(code) => {
                  findCode(code);
                  recordsHeading.current?.focus();
                }}
                busy={busy}
              />
            ))}
          </ul>
        ) : null}
        {page?.nextCursor ? (
          <div className="border-t border-border p-3">
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => void load(criteria, page.nextCursor ?? undefined)}
            >
              <ArrowDown aria-hidden />
              {t("admin.journal.more")}
            </Button>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { failureRequestId } from "@/utils/failure-diagnostics";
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
  JOURNAL_SOURCES,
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
import { labels } from "./journal-catalog";
import { JournalSummary } from "./JournalSummary";
import { JournalRecordRow } from "./JournalRecordRow";
import { JournalStorage } from "./JournalStorage";
import { PageHeader, Panel } from "./ui";

const LEVELS = ["debug", "info", "warn", "error"] as const;
const controlClass =
  "mt-1 h-10 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-ui-body text-foreground focus-visible:outline-2 focus-visible:outline-ring";

type TimeRange = { since: string; until: string };

function localDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 23)
    .replace(/\.000$/, "")
    .replace(/(\.\d*?[1-9])0+$/, "$1")
    .replace(/:00$/, "");
}

function readLocalTime(value: string, previous: string | undefined): number {
  // A repeated local time during a clock change may describe two instants.
  // Keep the originally selected instant when applying an unchanged field.
  if (previous !== undefined && localDateTime(Number(previous)) === value) {
    return Number(previous);
  }
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) && localDateTime(timestamp) === value
    ? timestamp
    : NaN;
}

type Filters = {
  period: string;
  level: JournalLevel | "";
  source: JournalSource | "";
  range?: TimeRange;
};
type Criteria = {
  code: string;
  filters: Filters;
  match?: JournalQuery["match"];
};

const DEFAULT_CRITERIA: Criteria = {
  code: "",
  filters: { period: "60", level: "", source: "" },
};

export function JournalPage({
  canChangeRetention,
}: {
  canChangeRetention: boolean;
}) {
  const t = useAdminT();
  const { lang } = useI18n();
  const hour12 = useHour12();
  const [draftCode, setDraftCode] = useState("");
  const [customPeriod, setCustomPeriod] = useState(false);
  const [rangeDraft, setRangeDraft] = useState({ since: "", until: "" });
  const [invalidRange, setInvalidRange] = useState(false);
  const [nearby, setNearby] = useState(false);
  const [criteria, setCriteria] = useState(DEFAULT_CRITERIA);
  const [page, setPage] = useState<Page>();
  const [busy, setBusy] = useState(true);
  const [unavailable, setUnavailable] = useState<{
    invalidCursor?: boolean;
    cursor?: string;
    requestId?: string;
  }>();
  const [invalidCode, setInvalidCode] = useState(false);
  const savedList = useRef<{
    page: Page;
    query: JournalQuery;
    rowId: string;
  }>();
  const recordsHeading = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);
  const activeQuery = useRef<JournalQuery>({});
  const activeCriteria = useRef(DEFAULT_CRITERIA);

  const load = useCallback(
    async ({ code, filters, match }: Criteria, cursor?: string) => {
      const current = ++generation.current;
      setBusy(true);
      setUnavailable(undefined);
      const query: JournalQuery = cursor
        ? { ...activeQuery.current, cursor }
        : code
          ? { requestId: code, ...(match ? { match } : {}) }
          : {
              since:
                filters.range?.since ??
                (filters.period
                  ? String(Date.now() - Number(filters.period) * 60_000)
                  : undefined),
              until: filters.range?.until,
              level: filters.level || undefined,
              source: filters.source || undefined,
            };
      try {
        const result = await adminApi.getJournal(query);
        if (current !== generation.current) return;
        if (!cursor) activeQuery.current = query;
        setPage((previous) =>
          cursor && previous
            ? {
                ...result,
                records: [...previous.records, ...result.records],
                linked: [
                  ...new Map(
                    [...(previous.linked ?? []), ...(result.linked ?? [])].map(
                      (r) => [r.id, r],
                    ),
                  ).values(),
                ],
                incompleteLinks:
                  previous.incompleteLinks || result.incompleteLinks,
                cursorExpired: previous.cursorExpired || result.cursorExpired,
                unindexed: previous.unindexed || result.unindexed,
              }
            : result,
        );
      } catch (error) {
        if (current !== generation.current) return;
        if (
          code &&
          !cursor &&
          error instanceof Error &&
          "status" in error &&
          error.status === 400
        ) {
          setInvalidCode(true);
        } else {
          setUnavailable({
            ...(cursor &&
            error instanceof Error &&
            "status" in error &&
            error.status === 400
              ? { invalidCursor: true }
              : { cursor }),
            requestId: failureRequestId(error),
          });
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
    activeCriteria.current = next;
    setCriteria(next);
    setPage(undefined);
    void load(next);
  }

  function findCode(code: string, match?: JournalQuery["match"]) {
    setDraftCode(code);
    const invalid = Boolean(code && !supportRequestId(code));
    setInvalidCode(invalid);
    if (invalid) return;
    if (!code && savedList.current) {
      const saved = savedList.current;
      savedList.current = undefined;
      const browse = { code: "", filters: criteria.filters };
      generation.current++;
      activeCriteria.current = browse;
      activeQuery.current = saved.query;
      setCriteria(browse);
      setPage(saved.page);
      setBusy(false);
      setUnavailable(undefined);
      requestAnimationFrame(() =>
        document.getElementById("journal-entry-" + saved.rowId)?.focus(),
      );
      return;
    }
    apply({ ...criteria, code, match });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const code = draftCode.trim();
    findCode(code, code === criteria.code ? criteria.match : undefined);
  }

  function submitRange(event: FormEvent) {
    event.preventDefault();
    const since = readLocalTime(
      rangeDraft.since,
      criteria.filters.range?.since,
    );
    const until = readLocalTime(
      rangeDraft.until,
      criteria.filters.range?.until,
    );
    if (
      !Number.isSafeInteger(since) ||
      since < 0 ||
      !Number.isSafeInteger(until) ||
      since >= until
    ) {
      setInvalidRange(true);
      return;
    }
    setInvalidRange(false);
    setNearby(false);
    updateFilters({
      ...criteria.filters,
      period: "custom",
      range: { since: String(since), until: String(until) },
    });
  }

  function showNearby(time: number) {
    const since = Math.max(0, time - 300_000);
    const until = time + 300_000;
    setRangeDraft({ since: localDateTime(since), until: localDateTime(until) });
    setCustomPeriod(true);
    setInvalidRange(false);
    setNearby(true);
    setDraftCode("");
    setInvalidCode(false);
    updateFilters({
      period: "custom",
      level: "",
      source: "",
      range: { since: String(since), until: String(until) },
    });
    recordsHeading.current?.focus();
  }

  function updateFilters(filters: Filters) {
    savedList.current = undefined;
    apply({ code: "", filters });
  }

  const visibleRecords = page?.linked?.length
    ? [...page.records, ...page.linked].sort((a, b) => b.time - a.time)
    : (page?.records ?? []);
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
  const browserLost = page?.transportDropped?.browser ?? 0;
  const hasLoss = apiLost > 0 || mcpLost > 0 || browserLost > 0 || rejected > 0;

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
          noValidate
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
        <JournalStorage
          storage={page.storage}
          canChangeRetention={canChangeRetention}
          date={date}
          onSaved={() => void load(activeCriteria.current)}
        />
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
                    count: number.format(visibleRecords.length),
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
                  {criteria.match
                    ? t(
                        criteria.match === "runId"
                          ? "admin.journal.id.run"
                          : "admin.journal.id.command",
                      ) +
                      " · " +
                      labels("byScope", lang)
                    : t("admin.journal.allRetainedScope")}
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
                  value={customPeriod ? "custom" : criteria.filters.period}
                  onChange={(event) => {
                    const period = event.target.value;
                    setCustomPeriod(period === "custom");
                    setInvalidRange(false);
                    if (period !== "custom") {
                      setNearby(false);
                      updateFilters({
                        ...criteria.filters,
                        period,
                        range: undefined,
                      });
                    }
                  }}
                >
                  <option value="15">{t("admin.journal.last15")}</option>
                  <option value="60">{t("admin.journal.lastHour")}</option>
                  <option value="1440">{t("admin.journal.lastDay")}</option>
                  <option value="">{t("admin.journal.retained")}</option>
                  <option value="custom">
                    {t("admin.journal.customPeriod")}
                  </option>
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
                  {JOURNAL_SOURCES.map((source) => (
                    <option key={source} value={source}>
                      {source === "browser" || source === "proxy"
                        ? t(`admin.journal.source.${source}`)
                        : source.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
          )}
          {!criteria.code && customPeriod ? (
            <form noValidate onSubmit={submitRange} className="space-y-2">
              <fieldset
                disabled={busy}
                className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
              >
                {(["since", "until"] as const).map((field) => (
                  <label
                    key={field}
                    className="min-w-0 text-ui-meta font-medium"
                  >
                    {t(`admin.journal.range.${field}`)}
                    <input
                      type="datetime-local"
                      step={0.001}
                      required
                      aria-invalid={invalidRange || undefined}
                      aria-describedby="journal-range-zone"
                      className={controlClass}
                      value={rangeDraft[field]}
                      onChange={(event) => {
                        setRangeDraft({
                          ...rangeDraft,
                          [field]: event.target.value,
                        });
                        setInvalidRange(false);
                      }}
                    />
                  </label>
                ))}
                <Button type="submit" className="h-10">
                  {t("admin.journal.range.apply")}
                </Button>
              </fieldset>
              <p
                id="journal-range-zone"
                className="text-ui-meta text-muted-foreground"
              >
                {t("admin.journal.range.zone", {
                  zone: formatter.resolvedOptions().timeZone,
                })}
                {nearby ? ` · ${t("admin.journal.range.nearbyHint")}` : ""}
              </p>
              {invalidRange ? (
                <p
                  role="alert"
                  className="text-ui-meta text-(--agent-tone-danger)"
                >
                  {t("admin.journal.range.invalid")}
                </p>
              ) : null}
            </form>
          ) : null}
        </div>
        {criteria.code && page && visibleRecords.length > 1 ? (
          <JournalSummary records={visibleRecords} />
        ) : null}
        {page?.faults?.length ? (
          <div
            role="alert"
            className="space-y-1 border-b border-border p-3 text-ui-body"
          >
            {page.faults.map((fault) => (
              <p key={fault}>
                {labels("fault." + fault, lang) ??
                  labels("unavailableHelp", lang)}
              </p>
            ))}
          </div>
        ) : null}
        {page?.incompleteLinks && (
          <p role="status" className="p-3 text-ui-body">
            {labels("incompleteLinks", lang)}
          </p>
        )}
        {page?.unindexed && (
          <p role="status" className="p-3 text-ui-body">
            {labels("incomplete", lang)}
          </p>
        )}
        {page?.cursorExpired && (
          <p role="status" className="p-3 text-ui-body">
            {labels("cursorHelp", lang)}
          </p>
        )}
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
              <p>{labels("gap", lang)}</p>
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
              {browserLost > 0 ? (
                <p>
                  {t("admin.journal.browserRecordsMissing", {
                    count: number.format(browserLost),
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
              <div className="min-w-0 space-y-2">
                <p>
                  {unavailable.invalidCursor
                    ? labels("cursorHelp", lang)
                    : t("admin.journal.unavailable")}
                </p>
                {!unavailable.invalidCursor && (
                  <p className="text-ui-meta text-muted-foreground">
                    {labels("unavailableHelp", lang)}
                  </p>
                )}
                {page ? (
                  <p className="text-ui-meta text-muted-foreground">
                    {t("admin.journal.previousResults")}
                  </p>
                ) : null}
                <SupportCode requestId={unavailable.requestId} />
                {unavailable.requestId &&
                !unavailable.requestId.startsWith("web_") ? (
                  <p className="text-ui-meta text-muted-foreground">
                    {t("admin.journal.errorCodeSource")}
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
              {criteria.code && (
                <p className="mt-1 text-ui-meta text-muted-foreground">
                  {labels("missingHelp", lang)}
                </p>
              )}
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
            {visibleRecords.map((record) => (
              <JournalRecordRow
                key={record.id}
                record={record}
                date={date(record.occurredAt ?? record.time)}
                receivedDate={
                  record.occurredAt !== undefined &&
                  record.occurredAt !== record.time
                    ? date(record.time)
                    : undefined
                }
                activeCode={criteria.code}
                onNearby={showNearby}
                onFind={(code, match) => {
                  if (!criteria.code)
                    savedList.current = {
                      page,
                      query: activeQuery.current,
                      rowId: record.id,
                    };
                  findCode(code, match);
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

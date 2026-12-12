import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { useRef, useState, type FormEvent } from "react";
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
import { JOURNAL_SOURCES } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { useHour12, useI18n } from "@/i18n";
import { JournalSearch } from "./JournalSearch";
import { useJournal } from "./use-journal";
import {
  controlClass,
  DEFAULT_CRITERIA,
  type JournalCriteria,
  type JournalFilters as Filters,
} from "./journal-read";
import { useAdminT } from "./admin-i18n";
import { entityName, labels } from "./journal-catalog";
import { JournalSummary } from "./JournalSummary";
import { JournalRecordRow } from "./JournalRecordRow";
import { JournalHistoryCapacity } from "./JournalHistoryCapacity";
import { JournalStorage } from "./JournalStorage";
import { PageHeader, Panel } from "./ui";

const LEVELS = ["debug", "info", "warn", "error"] as const;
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

export function JournalPage({
  canChangeRetention,
}: {
  canChangeRetention: boolean;
}) {
  const t = useAdminT();
  const { lang } = useI18n();
  const hour12 = useHour12();
  const {
    criteria,
    page,
    health,
    historyCapacity,
    busy,
    loading,
    remaining,
    unavailable,
    load,
    position,
    back,
    retentionChanged,
  } = useJournal();
  const [customPeriod, setCustomPeriod] = useState(false);
  const [rangeDraft, setRangeDraft] = useState({ since: "", until: "" });
  const [invalidRange, setInvalidRange] = useState(false);
  const [nearby, setNearby] = useState(false);
  const recordsHeading = useRef<HTMLHeadingElement>(null);
  const ambiguous =
    !!criteria.object &&
    !criteria.object.boardId &&
    (page?.boards?.length ?? 0) > 1;

  function syncRange(next: JournalCriteria) {
    const range = next.filters.range;
    setCustomPeriod(!!range);
    setRangeDraft(
      range
        ? {
            since: localDateTime(Number(range.since)),
            until: localDateTime(Number(range.until)),
          }
        : { since: "", until: "" },
    );
    setInvalidRange(false);
    setNearby(false);
  }
  function search(next: JournalCriteria, rowId?: string) {
    const origin = rowId ? position(rowId) : undefined;
    const returnTo = criteria.object
      ? "history"
      : criteria.code
        ? "matches"
        : "events";
    void load({
      criteria: origin ? { ...next, returnTo } : next,
      origin,
      newSearch: true,
      onSuccess: () => syncRange(next),
    });
  }

  function submitRange(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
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
    void load({
      criteria: {
        code: "",
        filters: {
          period: "custom",
          level: "",
          source: "",
          range: { since: String(since), until: String(until) },
        },
      },
    });
    recordsHeading.current?.focus();
  }

  function updateFilters(filters: Filters) {
    void load({ criteria: { ...criteria, filters } });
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
  const apiLost = health?.transportDropped?.api ?? 0;
  const mcpLost = health?.transportDropped?.mcp ?? 0;
  const rejected = health?.rejected ?? 0;
  const browserLost = health?.transportDropped?.browser ?? 0;
  const proxyLost = health?.transportDropped?.proxy ?? 0;
  const hasLoss =
    proxyLost > 0 ||
    apiLost > 0 ||
    mcpLost > 0 ||
    browserLost > 0 ||
    rejected > 0;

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
      <JournalSearch
        key={JSON.stringify([criteria.match, criteria.code, criteria.object])}
        criteria={criteria}
        busy={busy}
        onSearch={(next) => search(next)}
      />
      {health ? (
        <JournalStorage
          storage={health.storage}
          canChangeRetention={canChangeRetention}
          date={date}
          disabled={busy}
          onSaved={retentionChanged}
        />
      ) : null}
      {historyCapacity !== undefined && (
        <JournalHistoryCapacity sample={historyCapacity} date={date} />
      )}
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
                {criteria.object
                  ? labels("history", lang)
                  : t(
                      criteria.code
                        ? "admin.journal.matches"
                        : "admin.journal.events",
                    )}
              </h2>
              {!ambiguous && page && page.records.length > 0 ? (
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
              onClick={() => void load({ criteria })}
            >
              <RefreshCw aria-hidden />
              {t("admin.journal.refresh")}
            </Button>
          </div>
          {criteria.code || criteria.object ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/20 bg-primary/5 p-2.5 text-ui-meta">
              <div className="min-w-0">
                <code className="block [overflow-wrap:anywhere]">
                  {criteria.object
                    ? [
                        entityName(criteria.object.kind, lang),
                        criteria.object.value,
                        criteria.object.boardId,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : criteria.code}
                </code>
                <span className="text-muted-foreground">
                  {criteria.object
                    ? null
                    : criteria.match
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
                onClick={() => syncRange(back())}
              >
                <ArrowLeft aria-hidden />
                {criteria.returnTo === "history"
                  ? labels("backHistory", lang)
                  : criteria.returnTo === "matches"
                    ? labels("backMatches", lang)
                    : t("admin.journal.backToEvents")}
              </Button>
            </div>
          ) : null}
          {ambiguous && (
            <fieldset disabled={busy} className="grid min-w-0 gap-2">
              <legend className="mb-2 text-ui-body">
                {labels("chooseBoard", lang)}
              </legend>
              {page?.boards?.map((boardId) => (
                <Button
                  key={boardId}
                  variant="outline"
                  type="button"
                  className="h-auto min-h-10 min-w-0 whitespace-normal [overflow-wrap:anywhere]"
                  onClick={() =>
                    criteria.object &&
                    search({
                      ...criteria,
                      object: { ...criteria.object, boardId },
                    })
                  }
                >
                  <code className="min-w-0">{boardId}</code>
                </Button>
              ))}
            </fieldset>
          )}
          {!criteria.code && !ambiguous && (
            <fieldset
              disabled={busy}
              className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-2"
            >
              <label className="min-w-0 text-ui-meta font-medium">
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
              {criteria.object && (
                <label className="min-w-0 text-ui-meta font-medium">
                  {labels("mode", lang)}
                  <select
                    className={controlClass}
                    value={criteria.filters.mode ?? ""}
                    onChange={(event) =>
                      updateFilters({
                        ...criteria.filters,
                        mode: (event.target.value ||
                          undefined) as Filters["mode"],
                      })
                    }
                  >
                    <option value="">{labels("allModes", lang)}</option>
                    {(["changes", "reads", "failures"] as const).map((mode) => (
                      <option key={mode} value={mode}>
                        {labels(mode, lang)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </fieldset>
          )}
          {!criteria.code && !ambiguous && customPeriod ? (
            <form noValidate onSubmit={submitRange} className="space-y-2">
              <fieldset
                disabled={busy}
                className="flex min-w-0 flex-wrap items-end gap-2"
              >
                {(["since", "until"] as const).map((field) => (
                  <label
                    key={field}
                    className="min-w-0 flex-[1_1_18rem] text-ui-meta font-medium"
                  >
                    {t(`admin.journal.range.${field}`)}
                    <input
                      type="datetime-local"
                      step={0.001}
                      required
                      aria-invalid={invalidRange || undefined}
                      aria-describedby="journal-range-zone"
                      className={
                        controlClass +
                        " px-1 text-[13px] scheme-light dark:scheme-dark"
                      }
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
        {health?.faults?.length ? (
          <div
            role="alert"
            className="space-y-1 border-b border-border p-3 text-ui-body"
          >
            {health.faults.map((fault) => (
              <p key={fault}>
                {labels("fault." + fault, lang) ??
                  labels("unavailableHelp", lang)}
              </p>
            ))}
          </div>
        ) : null}
        {criteria.object &&
          page?.observedSince !== undefined &&
          Number.isSafeInteger(page.observedSince) &&
          page.observedSince > 0 &&
          page.observedSince <= 8640000000000000 && (
            <p className="p-3 text-ui-body text-muted-foreground">
              {labels("historySince", lang)} {date(page.observedSince)}
            </p>
          )}
        {criteria.object &&
          page?.pendingDeliveries !== undefined &&
          page.pendingDeliveries > 0 && (
            <p role="status" className="p-3 text-ui-body">
              {labels("historyDelivery", lang)}{" "}
              {number.format(page.pendingDeliveries)}
            </p>
          )}
        {criteria.object &&
          page?.pendingDeliveries !== undefined &&
          page.pendingDeliveries >= 52429 && (
            <p role="alert" className="p-3 text-ui-body">
              {labels("historyBacklog", lang)}
            </p>
          )}
        {criteria.object &&
          page?.rejectedDeliveries !== undefined &&
          page.rejectedDeliveries > 0 && (
            <p role="alert" className="p-3 text-ui-body">
              {labels("historyRejected", lang)}{" "}
              {number.format(page.rejectedDeliveries)}
            </p>
          )}
        {page?.incomplete && (
          <p role="status" className="p-3 text-ui-body">
            {labels("historyIncomplete", lang)}
          </p>
        )}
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
            {labels("rotated", lang)}
          </p>
        )}
        {!!health?.proxyDuplicates && (
          <p role="status" className="p-3 text-ui-meta">
            {labels("duplicates", lang)} ·{" "}
            {number.format(health.proxyDuplicates)}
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
              {proxyLost > 0 && (
                <p>
                  {labels("proxyLost", lang)} · {number.format(proxyLost)}
                </p>
              )}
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
        {loading && !page ? (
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
            id="journal-read-error"
            tabIndex={-1}
            role="alert"
            className="scroll-my-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring flex flex-wrap items-center justify-between gap-2 border-b border-border p-3 text-ui-body sm:px-4"
          >
            <div className="flex items-start gap-2">
              <AlertCircle
                className="mt-0.5 size-4 shrink-0 text-(--agent-tone-danger)"
                aria-hidden
              />
              <div className="min-w-0 space-y-2">
                <p>
                  {unavailable.kind === "limited"
                    ? t("admin.journal.code.rateLimited")
                    : unavailable.kind === "denied"
                      ? labels("denied", lang)
                      : unavailable.kind === "expired"
                        ? labels("cursorHelp", lang)
                        : unavailable.kind === "invalid"
                          ? labels("invalid", lang)
                          : t("admin.journal.unavailable")}
                </p>
                {remaining > 0 ? (
                  <p className="text-ui-meta text-muted-foreground tabular-nums">
                    {labels("wait", lang)} {number.format(remaining)}{" "}
                    {labels("seconds", lang)}
                  </p>
                ) : unavailable.kind === "unavailable" ? (
                  <p className="text-ui-meta text-muted-foreground">
                    {labels("unavailableHelp", lang)}
                  </p>
                ) : null}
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
              disabled={busy}
              onClick={() => void load(unavailable.request)}
            >
              {t("admin.common.retry")}
            </Button>
          </div>
        ) : null}
        {!ambiguous && page?.records.length === 0 && !unavailable && !busy ? (
          <div
            id="journal-empty"
            tabIndex={-1}
            role="status"
            className="scroll-my-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring flex items-start gap-2 p-4 text-ui-body"
          >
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
              {criteria.historyTime !== undefined &&
                health?.storage.oldestAt != null &&
                criteria.historyTime < health.storage.oldestAt && (
                  <p className="mt-1 text-ui-meta">
                    {labels("expiredDetails", lang)}
                  </p>
                )}
              {criteria.code && health && health.storage.oldestAt !== null ? (
                <p className="mt-1 text-ui-meta text-muted-foreground">
                  {t("admin.journal.availableRange")}{" "}
                  <span className="tabular-nums">
                    {date(health.storage.oldestAt)} –{" "}
                    {date(health.storage.latestAt)}
                  </span>
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
        {!ambiguous && page?.records.length ? (
          <ul className="divide-y divide-border" aria-busy={busy}>
            {visibleRecords.map((record) => (
              <JournalRecordRow
                key={record.id}
                record={record}
                object={criteria.object}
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
                  search(
                    {
                      code,
                      match,
                      filters: criteria.filters,
                      historyTime: criteria.object ? record.time : undefined,
                    },
                    record.id,
                  );
                }}
                onHistory={(object) =>
                  search(
                    {
                      object,
                      code: "",
                      filters: { ...DEFAULT_CRITERIA.filters, period: "" },
                    },
                    record.id,
                  )
                }
                detailsExpired={
                  !!criteria.object &&
                  health?.storage.oldestAt != null &&
                  record.time < health.storage.oldestAt
                }
                busy={busy}
              />
            ))}
          </ul>
        ) : null}
        {!ambiguous && page?.nextCursor ? (
          <div className="border-t border-border p-3">
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() =>
                void load({ criteria, cursor: page.nextCursor ?? undefined })
              }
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

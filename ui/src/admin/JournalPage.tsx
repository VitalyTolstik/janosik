import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  ArrowLeft,
  ChevronDown,
  Copy,
  Database,
  RefreshCw,
  Search,
} from "lucide-react";
import { Link } from "react-router-dom";
import type {
  JournalLevel,
  JournalPage as Page,
  JournalQuery,
  JournalRecord,
  JournalSource,
} from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { useHour12, useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { copyText } from "@/utils/clipboard";
import { adminApi } from "./admin-client";
import { useAdminT } from "./admin-i18n";
import { Badge, PageHeader, Panel } from "./ui";

const LEVELS = ["debug", "info", "warn", "error"] as const;
const SOURCES = ["api", "mcp"] as const;
const inputClass =
  "h-10 min-w-0 w-full rounded-md border border-input bg-background px-3 text-ui-body focus-visible:outline-2 focus-visible:outline-ring";

function bytes(value: number): string {
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

export function JournalPage() {
  const t = useAdminT();
  const { lang } = useI18n();
  const hour12 = useHour12();
  const [form, setForm] = useState({
    code: "",
    period: "60",
    level: "",
    source: "",
  });
  const [criteria, setCriteria] = useState(form);
  const [page, setPage] = useState<Page>();
  const [busy, setBusy] = useState(true);
  const [problem, setProblem] = useState<"unavailable" | "invalid" | null>(
    null,
  );
  const generation = useRef(0);
  const activeQuery = useRef<JournalQuery>({});

  const load = useCallback(async (filter: typeof form, cursor?: string) => {
    const current = ++generation.current;
    setBusy(true);
    setProblem(null);
    const query: JournalQuery = cursor
      ? { ...activeQuery.current, cursor }
      : filter.code
        ? { requestId: filter.code }
        : {
            since: filter.period
              ? String(Date.now() - Number(filter.period) * 60_000)
              : undefined,
            level: (filter.level || undefined) as JournalLevel | undefined,
            source: (filter.source || undefined) as JournalSource | undefined,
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
      setProblem(
        error instanceof Error && "status" in error && error.status === 400
          ? "invalid"
          : "unavailable",
      );
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    const mount = generation.current;
    queueMicrotask(() => {
      if (mount === generation.current)
        void load({ code: "", period: "60", level: "", source: "" });
    });
    return () => {
      generation.current += 1;
    };
  }, [load]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const next = { ...form, code: form.code.trim() };
    setCriteria(next);
    setPage(undefined);
    void load(next);
  }

  const formatter = new Intl.DateTimeFormat(lang, {
    dateStyle: "short",
    timeStyle: "medium",
    hour12,
  });
  const date = (timestamp: number | null) =>
    timestamp === null ? "—" : formatter.format(timestamp);
  const retained = page?.storage;
  const missingApiRecords = page?.transportDropped?.api ?? 0;
  const missingMcpRecords = page?.transportDropped?.mcp ?? 0;
  const rejectedRecords = page?.rejected ?? 0;
  const emptyLabel = criteria.code
    ? t("admin.journal.notFound")
    : t("admin.journal.empty");

  return (
    <div
      className="w-full max-w-6xl min-w-0 space-y-4 p-4"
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
      <Panel className="space-y-3 p-4">
        <form noValidate className="space-y-3" onSubmit={submit}>
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-[12rem] flex-1 text-ui-meta font-medium">
              {t("admin.journal.supportCode")}
              <input
                className={cn(inputClass, "mt-1")}
                value={form.code}
                maxLength={128}
                placeholder={t("admin.journal.pasteCode")}
                onChange={(event) =>
                  setForm({ ...form, code: event.target.value })
                }
              />
            </label>
            <Button className="h-10" type="submit" disabled={busy}>
              <Search aria-hidden />
              {t("admin.journal.search")}
            </Button>
            <Button
              className="h-10"
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => void load(criteria)}
            >
              <RefreshCw aria-hidden />
              {t("admin.journal.refresh")}
            </Button>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            <label className="text-ui-meta font-medium">
              {t("admin.journal.period")}
              <select
                className={cn(inputClass, "mt-1")}
                value={form.period}
                onChange={(event) =>
                  setForm({ ...form, period: event.target.value })
                }
              >
                <option value="15">{t("admin.journal.last15")}</option>
                <option value="60">{t("admin.journal.lastHour")}</option>
                <option value="1440">{t("admin.journal.lastDay")}</option>
                <option value="">{t("admin.journal.retained")}</option>
              </select>
            </label>
            <label className="text-ui-meta font-medium">
              {t("admin.journal.level")}
              <select
                className={cn(inputClass, "mt-1")}
                value={form.level}
                onChange={(event) =>
                  setForm({ ...form, level: event.target.value })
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
            <label className="text-ui-meta font-medium">
              {t("admin.journal.source")}
              <select
                className={cn(inputClass, "mt-1")}
                value={form.source}
                onChange={(event) =>
                  setForm({ ...form, source: event.target.value })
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
          </div>
        </form>
        {criteria.code ? (
          <p className="text-ui-meta text-muted-foreground">
            {t("admin.journal.exactHint")}
          </p>
        ) : null}
      </Panel>
      {retained ? (
        <Panel className="p-4">
          <details className="group">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-ui-body font-medium [&::-webkit-details-marker]:hidden">
              <Database className="size-4 text-primary" aria-hidden />
              {t("admin.journal.storage")}
              <span className="text-ui-meta text-muted-foreground">
                {t("admin.journal.fileCount", {
                  count: retained.files.length,
                  total: retained.maxFiles,
                })}{" "}
                · {bytes(retained.usedBytes)} / {bytes(retained.maxBytes)}
              </span>
              <ChevronDown
                className="ms-auto size-4 group-open:rotate-180"
                aria-hidden
              />
            </summary>
            <div className="mt-3 space-y-2 border-t border-border pt-3 text-ui-meta">
              <p>
                {t("admin.journal.availableRange")}{" "}
                <span className="text-muted-foreground">
                  {date(retained.oldestAt)} – {date(retained.latestAt)}
                </span>
              </p>
              <p>
                {t("admin.journal.lastRotation")}{" "}
                <span className="text-muted-foreground">
                  {date(retained.rotatedAt)}
                </span>
              </p>
              <ul className="divide-y divide-border">
                {retained.files.map((file) => (
                  <li
                    key={file.name}
                    className="grid gap-1 py-2 sm:grid-cols-[minmax(0,1.3fr)_auto_minmax(0,1.5fr)_auto] sm:items-center sm:gap-3"
                  >
                    <code className="break-all">{file.name}</code>
                    <span>{bytes(file.bytes)}</span>
                    <div className="text-muted-foreground">
                      <div>
                        {t("admin.journal.created")} {date(file.createdAt)}
                      </div>
                      <div>
                        {t("admin.journal.lastEntry")} {date(file.lastAt)}
                      </div>
                    </div>
                    <span>
                      {t(
                        file.active
                          ? "admin.journal.active"
                          : "admin.journal.closed",
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </details>
        </Panel>
      ) : null}
      <Panel>
        {busy && !page ? (
          <p role="status" className="p-4 text-ui-body text-muted-foreground">
            {t("admin.journal.loading")}
          </p>
        ) : null}
        {problem ? (
          <p role="alert" className="p-4 text-ui-body text-muted-foreground">
            {t(
              problem === "invalid"
                ? "admin.journal.invalid"
                : "admin.journal.unavailable",
            )}
          </p>
        ) : null}
        {missingApiRecords > 0 ||
        missingMcpRecords > 0 ||
        rejectedRecords > 0 ? (
          <div
            role="status"
            className="space-y-1 border-b border-border p-3 text-ui-meta text-(--chip-warning)"
          >
            {missingApiRecords > 0 ? (
              <p>
                {t("admin.journal.apiRecordsMissing", {
                  count: missingApiRecords,
                })}
              </p>
            ) : null}
            {missingMcpRecords > 0 ? (
              <p>
                {t("admin.journal.mcpRecordsMissing", {
                  count: missingMcpRecords,
                })}
              </p>
            ) : null}
            {rejectedRecords > 0 ? (
              <p>
                {t("admin.journal.recordsRejected", { count: rejectedRecords })}
              </p>
            ) : null}
          </div>
        ) : null}
        {page?.records.length === 0 ? (
          <p className="p-4 text-ui-body text-muted-foreground">
            {emptyLabel}
            {criteria.code && retained ? (
              <span className="mt-1 block text-ui-meta">
                {date(retained.oldestAt)} – {date(retained.latestAt)}
              </span>
            ) : null}
          </p>
        ) : null}
        <ul className="divide-y divide-border">
          {page?.records.map((record) => (
            <JournalRow
              key={record.id}
              record={record}
              date={date(record.time)}
            />
          ))}
        </ul>
        {page?.nextCursor ? (
          <div className="border-t border-border p-3">
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => void load(criteria, page.nextCursor ?? undefined)}
            >
              {t("admin.journal.more")}
            </Button>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

function JournalRow({ record, date }: { record: JournalRecord; date: string }) {
  const t = useAdminT();
  const [copyResult, setCopyResult] = useState<{
    field: string;
    success: boolean;
  }>();
  const move =
    record.event === "move_card" ||
    record.event === "card.move" ||
    record.event === "janosik_move_card";
  const event = move ? t("admin.journal.move") : record.event;
  const versionConflict = record.code === "version_conflict";
  const result = versionConflict
    ? t("admin.journal.versionConflict")
    : (record.code ?? record.status ?? "—");
  return (
    <li>
      <details className="group">
        <summary className="grid cursor-pointer list-none grid-cols-[auto_1fr_auto] items-center gap-2 px-4 py-3 text-ui-body hover:bg-hover/50 sm:grid-cols-[minmax(8rem,1fr)_auto_auto_minmax(0,1.6fr)_minmax(0,1.3fr)_auto] [&::-webkit-details-marker]:hidden">
          <time
            className="col-span-2 text-ui-meta text-muted-foreground sm:col-span-1"
            dateTime={new Date(record.time).toISOString()}
          >
            {date}
          </time>
          <span className="justify-self-end text-ui-meta text-muted-foreground sm:justify-self-start">
            {record.source.toUpperCase()}
          </span>
          <Badge
            variant={
              record.level === "error"
                ? "danger"
                : record.level === "warn"
                  ? "warning"
                  : "neutral"
            }
          >
            {t(`admin.journal.level.${record.level}`)}
          </Badge>
          <span className="min-w-0 break-words">{event}</span>
          <span
            className={cn(
              "col-span-2 row-start-3 min-w-0 break-words text-ui-meta text-muted-foreground sm:col-span-1 sm:row-auto",
              !versionConflict && "font-mono",
            )}
          >
            {result}
          </span>
          <ChevronDown
            aria-hidden
            className="col-start-3 row-start-2 size-4 justify-self-end text-muted-foreground group-open:rotate-180 sm:col-auto sm:row-auto"
          />
        </summary>
        <div className="space-y-2 bg-background/60 px-4 pb-4 pt-2 text-ui-meta">
          {versionConflict ? (
            <p className="max-w-prose text-ui-body">
              {t(
                move
                  ? "admin.journal.moveConflictExplanation"
                  : "admin.journal.conflictExplanation",
              )}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-3 text-muted-foreground">
            {record.code ? (
              <span>
                {t("admin.journal.result")} <code>{record.code}</code>
              </span>
            ) : null}
            {record.status !== undefined ? (
              <span>HTTP {record.status}</span>
            ) : null}
            {record.durationMs !== undefined ? (
              <span>
                {t("admin.journal.duration")} {record.durationMs} ms
              </span>
            ) : null}
            {record.dropped !== undefined ? (
              <span>
                {t("admin.journal.dropped")} {record.dropped}
              </span>
            ) : null}
          </div>
          {(
            ["requestId", "upstreamRequestId", "commandId", "runId"] as const
          ).map((key) => {
            const value = record[key];
            return value ? (
              <div
                key={key}
                className="flex min-w-0 flex-wrap items-center gap-2"
              >
                <span className="text-muted-foreground">{key}</span>
                <code className="break-all">{value}</code>
                <Button
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={async () => {
                    const success = await copyText(value);
                    setCopyResult({ field: key, success });
                  }}
                >
                  <Copy aria-hidden />
                  {t(
                    copyResult?.field === key && copyResult.success
                      ? "admin.journal.copied"
                      : "admin.journal.copy",
                  )}
                </Button>
                {copyResult?.field === key && !copyResult.success ? (
                  <p role="status">{t("admin.journal.copyFailed")}</p>
                ) : null}
              </div>
            ) : null;
          })}
        </div>
      </details>
    </li>
  );
}

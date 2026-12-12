import { Link } from "react-router-dom";
import { useState } from "react";
import { ChevronDown, Clock, Copy, Search } from "lucide-react";
import { supportRequestId, type JournalRecord } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { copyText } from "@/utils/clipboard";
import { labels } from "./journal-catalog";
import { useI18n } from "@/i18n";
import { journalDiagnosis } from "./journal-diagnosis";
import { useAdminT } from "./admin-i18n";
import { Badge } from "./ui";

const IDENTIFIERS = [
  ["requestId", "admin.journal.id.request"],
  ["upstreamRequestId", "admin.journal.id.upstream"],
  ["commandId", "admin.journal.id.command"],
  ["runId", "admin.journal.id.run"],
] as const;

export function JournalRecordRow({
  record,
  date,
  receivedDate,
  activeCode,
  onFind,
  onNearby,
  busy,
}: {
  record: JournalRecord;
  date: string;
  receivedDate?: string;
  activeCode: string;
  onFind: (code: string, match?: "commandId" | "runId") => void;
  onNearby: (time: number) => void;
  busy: boolean;
}) {
  const t = useAdminT();
  const [copyResult, setCopyResult] = useState<{
    field: string;
    success: boolean;
  }>();
  const { lang } = useI18n();
  const { event, result, why, hint, facts, next } = journalDiagnosis(
    record,
    t,
    lang,
  );
  const fallbackEvent = event === labels("service", lang);
  const status = record.status;
  const occurredAt = record.occurredAt ?? record.time;
  const source =
    record.source === "browser" || record.source === "proxy"
      ? t(`admin.journal.source.${record.source}`)
      : record.source.toUpperCase();
  const relativeCode = supportRequestId(
    record.upstreamRequestId && record.upstreamRequestId !== activeCode
      ? record.upstreamRequestId
      : record.requestId,
  );
  const canFind = relativeCode && relativeCode !== activeCode;
  async function copyDiagnostics() {
    const values = [
      new Date(occurredAt).toISOString(),
      receivedDate
        ? `${t("admin.journal.receivedAt")}: ${new Date(record.time).toISOString()}`
        : null,
      source,
      t(`admin.journal.level.${record.level}`),
      event === record.event ? record.event : `${event} (${record.event})`,
      status === undefined ? null : `HTTP ${status}`,
      result,
      record.code,
      why,
      hint,
      ...facts.map(([key, value]) => key + " " + value),
      record.release
        ? `${t("admin.journal.release")}: ${record.release}`
        : null,
      record.dropped === undefined
        ? null
        : `${t("admin.journal.dropped")}: ${record.dropped}`,
      record.durationMs === undefined ? null : `${record.durationMs} ms`,
      ...IDENTIFIERS.map(([key]) =>
        record[key] ? `${key}: ${record[key]}` : null,
      ),
    ];
    const success = await copyText(values.filter(Boolean).join(" · "));
    setCopyResult({ field: "diagnostics", success });
  }

  return (
    <li className="min-w-0">
      <details
        className="group"
        open={
          !!activeCode &&
          (!!record.context?.cardLookup ||
            (record.requestId === activeCode &&
              (record.level === "warn" || record.level === "error")))
        }
      >
        <summary
          id={"journal-entry-" + record.id}
          className="grid min-w-0 cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-3 py-3 hover:bg-hover/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-4 lg:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)_minmax(10rem,1.5fr)_auto] [&::-webkit-details-marker]:hidden"
        >
          <div className="col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:col-auto lg:row-auto">
            <time
              className="text-ui-meta text-muted-foreground tabular-nums"
              dateTime={new Date(occurredAt).toISOString()}
            >
              {date}
            </time>
            <span className="rounded border border-border px-1.5 py-0.5 font-mono text-ui-micro font-medium leading-none text-muted-foreground">
              {source}
            </span>
          </div>
          <div className="col-start-1 row-start-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:col-auto lg:row-auto">
            <span className="min-w-0 text-ui-body font-medium [overflow-wrap:anywhere]">
              {event}
            </span>
            {fallbackEvent && (
              <code className="min-w-0 text-ui-meta text-muted-foreground [overflow-wrap:anywhere]">
                {record.event}
              </code>
            )}
            {record.level !== "info" ? (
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
            ) : null}
          </div>
          <div className="col-start-1 row-start-3 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:col-auto lg:row-auto">
            {status !== undefined ? (
              <Badge
                variant={
                  status >= 500 || record.level === "error"
                    ? "danger"
                    : status >= 400 || record.level === "warn"
                      ? "warning"
                      : "neutral"
                }
              >
                <span className="font-mono tabular-nums">HTTP {status}</span>
              </Badge>
            ) : null}
            {result ? (
              <span className="min-w-0 text-ui-meta text-muted-foreground [overflow-wrap:anywhere]">
                {result}
              </span>
            ) : null}
          </div>
          <ChevronDown
            aria-hidden
            className="col-start-2 row-start-1 size-4 justify-self-end text-muted-foreground group-open:rotate-180 lg:col-auto lg:row-auto"
          />
        </summary>
        <div className="space-y-3 border-t border-border/70 bg-background/60 p-3 sm:px-4">
          {why || hint ? (
            <div className="space-y-1.5 border-l-2 border-primary/60 pl-3 text-ui-body [overflow-wrap:anywhere]">
              {why && <p>{why}</p>}
              {hint && (
                <div className="space-y-0.5">
                  <p className="text-ui-meta font-semibold text-muted-foreground">
                    {next}
                  </p>
                  <p>{hint}</p>
                </div>
              )}
            </div>
          ) : null}
          <dl className="flex flex-wrap gap-x-5 gap-y-2 text-ui-meta">
            {facts.map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="[overflow-wrap:anywhere]">
                  {value === record.context?.boardId ||
                  value === record.context?.cardId ? (
                    <Link
                      className="text-primary underline underline-offset-2"
                      to={`/admin/${value === record.context?.boardId ? "boards" : "cards"}/${encodeURIComponent(value)}`}
                    >
                      {value}
                    </Link>
                  ) : (
                    value
                  )}
                </dd>
              </div>
            ))}
            {!fallbackEvent && event !== record.event ? (
              <div className="min-w-0">
                <dt className="text-muted-foreground">
                  {t("admin.journal.eventType")}
                </dt>
                <dd>
                  <code className="[overflow-wrap:anywhere]">
                    {record.event}
                  </code>
                </dd>
              </div>
            ) : null}
            <div>
              <dt className="text-muted-foreground">
                {t("admin.journal.level")}
              </dt>
              <dd>{t(`admin.journal.level.${record.level}`)}</dd>
            </div>
            {record.code ? (
              <div className="min-w-0">
                <dt className="text-muted-foreground">
                  {t("admin.journal.result")}
                </dt>
                <dd>
                  <code className="[overflow-wrap:anywhere]">
                    {record.code}
                  </code>
                </dd>
              </div>
            ) : null}
            {record.durationMs !== undefined ? (
              <div>
                <dt className="text-muted-foreground">
                  {t("admin.journal.duration")}
                </dt>
                <dd>
                  {t("admin.journal.milliseconds", {
                    value: record.durationMs,
                  })}
                </dd>
              </div>
            ) : null}
            {receivedDate ? (
              <div>
                <dt className="text-muted-foreground">
                  {t("admin.journal.receivedAt")}
                </dt>
                <dd>
                  <time dateTime={new Date(record.time).toISOString()}>
                    {receivedDate}
                  </time>
                </dd>
              </div>
            ) : null}
            {record.release ? (
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <dt className="text-muted-foreground">
                  {t("admin.journal.release")}
                </dt>
                <dd>
                  <code>{record.release}</code>
                </dd>
              </div>
            ) : null}
            {record.dropped !== undefined ? (
              <div>
                <dt className="text-muted-foreground">
                  {t("admin.journal.dropped")}
                </dt>
                <dd>{record.dropped}</dd>
              </div>
            ) : null}
          </dl>
          {IDENTIFIERS.some(([key]) => record[key]) ? (
            <dl className="divide-y divide-border/60 rounded-md border border-border/70">
              {IDENTIFIERS.map(([key, labelKey]) => {
                const value = record[key];
                if (!value) return null;
                const label = t(labelKey);
                const copied = copyResult?.field === key && copyResult.success;
                return (
                  <div
                    key={key}
                    className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1 px-2.5 py-1.5 text-ui-meta sm:grid-cols-[9rem_minmax(0,1fr)_auto] sm:gap-2"
                  >
                    <dt className="col-start-1 row-start-1 text-muted-foreground sm:col-auto sm:row-auto">
                      {label}
                    </dt>
                    <dd className="col-start-1 row-start-2 min-w-0 sm:col-auto sm:row-auto">
                      <code className="select-all [overflow-wrap:anywhere]">
                        {value}
                      </code>
                    </dd>
                    <dd className="col-start-2 row-span-2 row-start-1 sm:col-auto sm:row-auto sm:row-span-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        type="button"
                        aria-label={t(
                          copied
                            ? "admin.journal.copiedId"
                            : "admin.journal.copyId",
                          { label },
                        )}
                        onClick={async () => {
                          const success = await copyText(value);
                          setCopyResult({ field: key, success });
                        }}
                      >
                        <Copy aria-hidden />
                        {t(
                          copied
                            ? "admin.journal.copied"
                            : "admin.journal.copy",
                        )}
                      </Button>
                    </dd>
                    {copyResult?.field === key ? (
                      <dd
                        role="status"
                        className={
                          copied
                            ? "sr-only"
                            : "col-span-full text-muted-foreground"
                        }
                      >
                        {t(
                          copied
                            ? "admin.journal.copiedId"
                            : "admin.journal.copyFailed",
                          { label },
                        )}
                      </dd>
                    ) : null}
                  </div>
                );
              })}
            </dl>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              type="button"
              onClick={() => void copyDiagnostics()}
            >
              <Copy aria-hidden />
              {t("admin.journal.copyDiagnostics")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => onNearby(occurredAt)}
            >
              <Clock aria-hidden />
              {t("admin.journal.nearby")}
            </Button>
            {(["commandId", "runId"] as const).map((field) => {
              const value = supportRequestId(record[field]);
              return value && value !== activeCode ? (
                <Button
                  key={field}
                  size="sm"
                  variant="outline"
                  type="button"
                  disabled={busy}
                  onClick={() => onFind(value, field)}
                >
                  <Search aria-hidden />
                  {labels(field === "commandId" ? "byCommand" : "byRun", lang)}
                </Button>
              ) : null;
            })}
            {canFind ? (
              <Button
                size="sm"
                variant="outline"
                type="button"
                disabled={busy}
                onClick={() => onFind(relativeCode)}
              >
                <Search aria-hidden />
                {t("admin.journal.findRelated")}
              </Button>
            ) : null}
          </div>
          <div
            role="status"
            className={
              copyResult?.field === "diagnostics"
                ? "text-ui-meta text-muted-foreground"
                : "sr-only"
            }
          >
            {copyResult?.field === "diagnostics"
              ? t(
                  copyResult.success
                    ? "admin.journal.diagnosticsCopied"
                    : "admin.journal.diagnosticsCopyFailed",
                )
              : ""}
          </div>
        </div>
      </details>
    </li>
  );
}

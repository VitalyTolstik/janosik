import { useState } from "react";
import { ChevronDown, Copy, Search } from "lucide-react";
import { supportRequestId, type JournalRecord } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { copyText } from "@/utils/clipboard";
import { useAdminT, type AdminMessageKey } from "./admin-i18n";
import { Badge } from "./ui";

const move = "admin.journal.move";
const EVENT_LABELS = new Map<string, AdminMessageKey>([
  ["move_card", move],
  ["card.move", move],
  ["janosik_move_card", move],
  ["add_card", "admin.journal.event.addCard"],
  ["janosik_create_card", "admin.journal.event.addCard"],
  ["card.patch", "admin.journal.event.patchCard"],
  ["janosik_update_card", "admin.journal.event.patchCard"],
  ["card.claim", "admin.journal.event.claimCard"],
  ["janosik_claim_card", "admin.journal.event.claimCard"],
  ["commands.create", "admin.journal.event.command"],
  ["commands.batch", "admin.journal.event.batch"],
  ["run_applied", "admin.journal.event.runApplied"],
  ["run_reverted", "admin.journal.event.runReverted"],
  ["approval_created", "admin.journal.event.approvalCreated"],
  ["approval_decided", "admin.journal.event.approvalDecided"],
  ["agent_paused", "admin.journal.event.agentPaused"],
  ["agent_resumed", "admin.journal.event.agentResumed"],
  ["journal.dropped", "admin.journal.event.dropped"],
  ["http_request", "admin.journal.event.gatewayRequest"],
  ["upstream_response", "admin.journal.event.upstream"],
  ["auth_failed", "admin.journal.event.authFailed"],
]);

const RESULT_LABELS = new Map<string, AdminMessageKey>([
  ["version_conflict", "admin.journal.versionConflict"],
  ["workflow_conflict", "admin.journal.code.workflowConflict"],
  ["limit_exceeded", "admin.journal.code.limitExceeded"],
  ["validation_failed", "admin.journal.code.validationFailed"],
  ["bad_request", "admin.journal.code.validationFailed"],
  ["payload_too_large", "admin.journal.code.payloadTooLarge"],
  ["unauthorized", "admin.journal.code.unauthorized"],
  ["forbidden", "admin.journal.code.forbidden"],
  ["not_found", "admin.journal.code.notFound"],
  ["approval_required", "admin.journal.code.approvalRequired"],
  ["rate_limited", "admin.journal.code.rateLimited"],
  ["board_read_busy", "admin.journal.code.boardBusy"],
  ["board_read_timeout", "admin.journal.code.boardTimeout"],
  ["service_unavailable", "admin.journal.code.unavailable"],
  ["internal_error", "admin.journal.code.internalError"],
]);

const IDENTIFIERS = [
  ["requestId", "admin.journal.id.request"],
  ["upstreamRequestId", "admin.journal.id.upstream"],
  ["commandId", "admin.journal.id.command"],
  ["runId", "admin.journal.id.run"],
] as const;

export function JournalRecordRow({
  record,
  date,
  activeCode,
  onFind,
  busy,
}: {
  record: JournalRecord;
  date: string;
  activeCode: string;
  onFind: (code: string) => void;
  busy: boolean;
}) {
  const t = useAdminT();
  const [copyResult, setCopyResult] = useState<{
    field: string;
    success: boolean;
  }>();
  const eventKey = EVENT_LABELS.get(record.event);
  const apiMethod = /^http\.(get|post|put|patch|delete|head|options)$/.exec(
    record.event,
  )?.[1];
  const event = eventKey
    ? t(eventKey)
    : apiMethod
      ? t("admin.journal.event.apiRequest", { method: apiMethod.toUpperCase() })
      : record.event;
  const codeKey = record.code && RESULT_LABELS.get(record.code);
  const result = codeKey ? t(codeKey) : record.code;
  const status = record.status;
  const relativeCode = supportRequestId(
    record.upstreamRequestId ?? record.requestId,
  );
  const canFind = relativeCode && relativeCode !== activeCode;
  const explanation =
    record.code === "version_conflict"
      ? t(
          eventKey === move
            ? "admin.journal.moveConflictExplanation"
            : "admin.journal.conflictExplanation",
        )
      : undefined;

  return (
    <li className="min-w-0">
      <details className="group">
        <summary className="grid min-w-0 cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-3 py-3 hover:bg-hover/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-4 lg:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)_minmax(10rem,1.5fr)_auto] [&::-webkit-details-marker]:hidden">
          <div className="col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:col-auto lg:row-auto">
            <time
              className="text-ui-meta text-muted-foreground tabular-nums"
              dateTime={new Date(record.time).toISOString()}
            >
              {date}
            </time>
            <span className="rounded border border-border px-1.5 py-0.5 font-mono text-ui-micro font-medium leading-none text-muted-foreground">
              {record.source.toUpperCase()}
            </span>
          </div>
          <div className="col-start-1 row-start-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:col-auto lg:row-auto">
            <span className="min-w-0 text-ui-body font-medium [overflow-wrap:anywhere]">
              {event}
            </span>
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
                  status >= 500
                    ? "danger"
                    : status >= 400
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
          {explanation ? (
            <p className="max-w-prose text-ui-body">{explanation}</p>
          ) : null}
          <dl className="flex flex-wrap gap-x-5 gap-y-2 text-ui-meta">
            {event !== record.event ? (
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
      </details>
    </li>
  );
}

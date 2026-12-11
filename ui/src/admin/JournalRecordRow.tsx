import { useState } from "react";
import { ChevronDown, Clock, Copy, Search } from "lucide-react";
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
  ["auth.login", "admin.journal.event.auth.login"],
  ["auth.register", "admin.journal.event.auth.register"],
  ["auth.refresh", "admin.journal.event.auth.refresh"],
  ["auth.logout", "admin.journal.event.auth.logout"],
  ["oauth.start", "admin.journal.event.oauth.start"],
  ["oauth.callback", "admin.journal.event.oauth.callback"],
  ["oauth.link", "admin.journal.event.oauth.link"],
  ["attachments.download", "admin.journal.event.attachments.download"],
  ["admin.download", "admin.journal.event.admin.download"],
  ["share.download", "admin.journal.event.share.download"],
  ["boards.events", "admin.journal.event.boards.events"],
  ["share.events", "admin.journal.event.share.events"],
  ["inbox.events", "admin.journal.event.inbox.events"],
  ["browser.react", "admin.journal.event.browser.react"],
  ["browser.route", "admin.journal.event.browser.route"],
  ["browser.chunk", "admin.journal.event.browser.chunk"],
  ["browser.network", "admin.journal.event.browser.network"],
  ["browser.timeout", "admin.journal.event.browser.timeout"],
  ["browser.unavailable", "admin.journal.event.browser.unavailable"],
  ["browser.local_storage", "admin.journal.event.browser.localStorage"],
  ["browser.startup", "admin.journal.event.browser.startup"],
  ["browser.pwa_registration", "admin.journal.event.browser.pwa_registration"],
  ["browser.pwa_update", "admin.journal.event.browser.pwa_update"],
  ["browser.pwa_precache", "admin.journal.event.browser.pwa_precache"],
  ["runtime.api", "admin.journal.event.runtime.api"],
  ["runtime.deploy", "admin.journal.event.runtime.deploy"],
  ["runtime.db", "admin.journal.event.runtime.db"],
  ["runtime.redis", "admin.journal.event.runtime.redis"],
  ["runtime.redis_throttle", "admin.journal.event.runtime.redis_throttle"],
  ["runtime.redis_realtime", "admin.journal.event.runtime.redis_realtime"],
  ["runtime.redis_subscribe", "admin.journal.event.runtime.redis_subscribe"],
  ["runtime.redis_connection", "admin.journal.event.runtime.redis_connection"],
  ["proxy.gateway", "admin.journal.event.proxy.gateway"],
  ["frontend.gateway", "admin.journal.event.proxy.gateway"],
  ["proxy.asset", "admin.journal.event.proxy.asset"],
  ["queue.exports", "admin.journal.event.queue.exports"],
  ["queue.transcode", "admin.journal.event.queue.transcode"],
  ["queue.media", "admin.journal.event.queue.media"],
  ["queue.mail", "admin.journal.event.queue.mail"],
  ["queue.broadcast", "admin.journal.event.queue.broadcast"],
  ["queue.maintenance", "admin.journal.event.queue.maintenance"],
  ["queue.demo", "admin.journal.event.queue.demo"],
  ["queue.comms", "admin.journal.event.queue.comms"],
]);

const RESULT_LABELS = new Map<string, AdminMessageKey>([
  ["version_conflict", "admin.journal.versionConflict"],
  ["oauth_completed", "admin.journal.code.oauth_completed"],
  ["oauth_failed", "admin.journal.code.oauth_failed"],
  ["transfer_failed", "admin.journal.code.transfer_failed"],
  ["transfer_completed", "admin.journal.code.transfer_completed"],
  ["client_disconnected", "admin.journal.code.client_disconnected"],
  ["slow_consumer", "admin.journal.code.slow_consumer"],
  ["stream_capacity", "admin.journal.code.stream_capacity"],
  ["tool_completed", "admin.journal.code.tool_completed"],
  ["tool_rejected", "admin.journal.code.tool_rejected"],
  ["tool_cancelled", "admin.journal.code.tool_cancelled"],
  ["tool_timeout", "admin.journal.code.tool_timeout"],
  ["unknown_tool", "admin.journal.code.unknown_tool"],
  ["network_error", "admin.journal.code.network_error"],
  ["job_queued", "admin.journal.code.job_queued"],
  ["job_started", "admin.journal.code.job_started"],
  ["job_completed", "admin.journal.code.job_completed"],
  ["job_retry", "admin.journal.code.job_retry"],
  ["job_failed", "admin.journal.code.job_failed"],
  ["job_skipped", "admin.journal.code.job_skipped"],
  ["job_partial_failure", "admin.journal.code.job_partial_failure"],
  ["dependency_unavailable", "admin.journal.code.dependency_unavailable"],
  ["dependency_recovered", "admin.journal.code.dependency_recovered"],
  ["gateway_timeout", "admin.journal.code.gateway_timeout"],
  ["gateway_failed", "admin.journal.code.gateway_failed"],
  ["asset_missing", "admin.journal.code.asset_missing"],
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

const EVENT_FAMILIES = new Map<string, AdminMessageKey>([
  ["boards", "admin.journal.family.boards"],
  ["cards", "admin.journal.family.cards"],
  ["epics", "admin.journal.family.epics"],
  ["comments", "admin.journal.family.comments"],
  ["attachments", "admin.journal.family.attachments"],
  ["board_shares", "admin.journal.family.board_shares"],
  ["share", "admin.journal.family.share"],
  ["admin", "admin.journal.family.admin"],
  ["auth", "admin.journal.family.auth"],
  ["auth.password", "admin.journal.family.auth.password"],
  ["auth.email", "admin.journal.family.auth.email"],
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
  onFind: (code: string) => void;
  onNearby: (time: number) => void;
  busy: boolean;
}) {
  const t = useAdminT();
  const [copyResult, setCopyResult] = useState<{
    field: string;
    success: boolean;
  }>();
  const eventKey = EVENT_LABELS.get(record.event);
  const method = /^([a-z_.]+)\.(get|post|put|patch|delete|head|options)$/.exec(
    record.event,
  );
  const family = method && EVENT_FAMILIES.get(method[1]);
  const toolName = record.event.startsWith("tool.janosik_")
    ? record.event.slice(5)
    : undefined;
  const event = eventKey
    ? t(eventKey)
    : toolName
      ? t("admin.journal.event.tool", { tool: toolName })
      : family && method
        ? `${t(family)} · ${method[2].toUpperCase()}`
        : method?.[1] === "http"
          ? t("admin.journal.event.apiRequest", {
              method: method[2].toUpperCase(),
            })
          : record.event;
  const codeKey = record.code && RESULT_LABELS.get(record.code);
  const result = codeKey ? t(codeKey) : record.code;
  const status = record.status;
  const occurredAt = record.occurredAt ?? record.time;
  const source =
    record.source === "browser" || record.source === "proxy"
      ? t(`admin.journal.source.${record.source}`)
      : record.source.toUpperCase();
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
      record.code,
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
      <details className="group">
        <summary className="grid min-w-0 cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-3 py-3 hover:bg-hover/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-4 lg:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)_minmax(10rem,1.5fr)_auto] [&::-webkit-details-marker]:hidden">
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
              <div>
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

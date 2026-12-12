import { API_ERROR_CODES, type JournalRecord } from "@janosik/shared";
import { useI18n } from "@/i18n";
import { useAdminT } from "./admin-i18n";
import { journalDiagnosis } from "./journal-diagnosis";
import { hints, labels } from "./journal-catalog";
import { historyOutcome } from "./journal-details";

const confirmed = new Set([
  "tool_completed",
  "job_completed",
  "migrations_completed",
  "transfer_completed",
  "oauth_completed",
]);
const issues = new Set<string>([
  ...API_ERROR_CODES,
  "board_changed",
  "ambiguous_epic_key",
  "filesystem_error",
  "preview_unavailable",
  "session_limit",
  "token_limit",
  "tool_rejected",
  "tool_cancelled",
  "tool_timeout",
  "job_failed",

  "client_disconnected",
  "transfer_failed",
  "network_error",
]);

function priority(record: JournalRecord) {
  if (
    record.code === "unknown_write_outcome" ||
    historyOutcome(record) === "unknown"
  )
    return 3;
  if (record.code === "job_partial_failure") return 2;
  if (
    record.level === "error" ||
    (record.status ?? 0) >= 400 ||
    historyOutcome(record) === "failed" ||
    issues.has(record.code ?? "")
  )
    return 1;
  return 0;
}

/** HTTP delivery does not settle a write. Never collapse matching IDs into one operation. */
export function JournalSummary({ records }: { records: JournalRecord[] }) {
  const { lang } = useI18n();
  const t = useAdminT();
  const ordered = [...records].sort(
    (a, b) => (b.occurredAt ?? b.time) - (a.occurredAt ?? a.time),
  );
  const problem = ordered.reduce<JournalRecord | undefined>(
    (current, row) =>
      priority(row) >= (current ? priority(current) : 1) ? row : current,
    undefined,
  );
  const transport = ordered.find((r) => r.status !== undefined);
  const operation = ordered.find(
    (r) =>
      confirmed.has(r.code ?? "") ||
      historyOutcome(r) === "changed" ||
      priority(r) > 0,
  );
  const retries = ordered.filter(
    (r) => r.code === "job_retry" || r.code === "migrations_retry",
  ).length;
  const summary = (r: JournalRecord) => {
    const { event, result } = journalDiagnosis(r, t, lang);
    return [event, result].join(" · ");
  };
  const latest = operation ?? ordered[0];
  return (
    <dl className="grid gap-3 border-b border-border bg-muted/30 p-3 text-ui-meta [overflow-wrap:anywhere] sm:grid-cols-2 sm:px-4">
      {problem && (
        <div>
          <dt className="font-semibold">{labels("significant", lang)}</dt>
          <dd>{summary(problem)}</dd>
          {priority(problem) === 3 && (
            <dd className="mt-1 text-(--chip-warning)">
              {hints("unknown_write_outcome", lang)}
            </dd>
          )}
        </div>
      )}
      {latest && latest !== problem && (
        <div>
          <dt className="font-semibold">
            {labels(
              problem && operation && !priority(operation)
                ? "recovered"
                : "latest",
              lang,
            )}
          </dt>
          <dd>{summary(latest)}</dd>
        </div>
      )}
      {transport && (
        <div>
          <dt className="font-semibold">{labels("latestTransport", lang)}</dt>
          <dd>
            HTTP {transport.status} ·{" "}
            {journalDiagnosis(transport, t, lang).event}
          </dd>
        </div>
      )}
      {retries > 0 && (
        <div>
          <dt className="font-semibold">{labels("retry", lang)}</dt>
          <dd>{retries}</dd>
        </div>
      )}
    </dl>
  );
}

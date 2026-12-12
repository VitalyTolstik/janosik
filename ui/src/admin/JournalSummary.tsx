import type { JournalRecord } from "@janosik/shared";
import { useI18n } from "@/i18n";
import { useAdminT } from "./admin-i18n";
import { journalDiagnosis } from "./journal-diagnosis";
import { labels } from "./journal-catalog";

/** Summarize only loaded matches. Nearby events are never in this group. */
export function JournalSummary({ records }: { records: JournalRecord[] }) {
  const { lang } = useI18n();
  const t = useAdminT();
  const ordered = [...records].sort(
    (a, b) => (b.occurredAt ?? b.time) - (a.occurredAt ?? a.time),
  );
  const first = ordered
    .slice()
    .reverse()
    .find((r) => r.level === "error" || (r.status ?? 0) >= 400);
  const recent = ordered[0];
  const retries = ordered.filter(
    (r) => r.code === "job_retry" || r.code === "migrations_retry",
  ).length;
  const summary = (r: JournalRecord) => {
    const { event, result } = journalDiagnosis(r, t, lang);
    return [event, result].join(" · ");
  };
  return (
    <dl className="grid gap-3 border-b border-border bg-muted/30 p-3 text-ui-meta [overflow-wrap:anywhere] sm:grid-cols-2 sm:px-4">
      {first && first !== recent && (
        <div>
          <dt className="font-semibold">{labels("initial", lang)}</dt>
          <dd>{summary(first)}</dd>
        </div>
      )}
      <div>
        <dt className="font-semibold">{labels("latest", lang)}</dt>
        <dd>{summary(recent)}</dd>
      </div>
      {retries > 0 && (
        <div>
          <dt className="font-semibold">{labels("retry", lang)}</dt>
          <dd>{retries}</dd>
        </div>
      )}
    </dl>
  );
}

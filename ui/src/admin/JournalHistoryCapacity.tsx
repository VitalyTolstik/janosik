import type { HistoryCapacity } from "@janosik/shared";
import { AlertTriangle, ChartNoAxesCombined, ChevronDown } from "lucide-react";
import { useI18n } from "@/i18n";
import { Panel } from "./ui";

export function JournalHistoryCapacity({
  sample,
  date,
}: {
  sample: HistoryCapacity | null;
  date: (value: number | null) => string;
}) {
  const { lang } = useI18n();
  const ru = lang === "ru";
  if (!sample)
    return (
      <p role="status" className="text-ui-body text-muted-foreground">
        {ru
          ? "Размер истории PostgreSQL сейчас недоступен."
          : "PostgreSQL history size is currently unavailable."}
      </p>
    );
  const { historyBytes, queueBytes, budgetBytes, change, sampledAt } = sample;
  const total = historyBytes + queueBytes;
  const over = total >= budgetBytes;
  const warn = total >= budgetBytes * 0.8;
  const format = new Intl.NumberFormat(lang, { maximumFractionDigits: 1 });
  const bytes = (value: number) => {
    const i = Math.abs(value);
    const unit = i >= 2 ** 30 ? 3 : i >= 2 ** 20 ? 2 : i >= 1024 ? 1 : 0;
    return (
      format.format(value / 1024 ** unit) +
      " " +
      (ru ? ["Б", "КиБ", "МиБ", "ГиБ"] : ["B", "KiB", "MiB", "GiB"])[unit]
    );
  };
  const title = ru ? "История PostgreSQL" : "PostgreSQL history";
  const usage = bytes(total) + " / " + bytes(budgetBytes);
  return (
    <Panel className="min-w-0">
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl p-3 focus-visible:outline-2 focus-visible:outline-ring sm:px-4 [&::-webkit-details-marker]:hidden">
          <ChartNoAxesCombined
            aria-hidden
            className="size-4 shrink-0 text-primary"
          />
          <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="text-ui-body font-medium">{title}</span>
            <span className="flex min-w-0 flex-wrap items-center gap-2 text-ui-meta tabular-nums text-muted-foreground">
              <progress
                className="h-1.5 w-16 accent-primary"
                aria-label={title}
                aria-valuetext={usage}
                value={Math.min(total, budgetBytes)}
                max={budgetBytes}
              />
              {usage}
            </span>
          </span>
          <ChevronDown
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"
          />
        </summary>
        <div className="space-y-2 border-t border-border p-3 text-ui-meta sm:px-4">
          <dl className="grid gap-3 sm:grid-cols-3">
            {[
              [
                ru ? "История и индексы" : "History and indexes",
                bytes(historyBytes),
              ],
              [ru ? "Очередь доставки" : "Delivery queue", bytes(queueBytes)],
              [
                change
                  ? (ru ? "Изменение с " : "Change since ") + date(change.since)
                  : ru
                    ? "Изменение"
                    : "Change",
                change
                  ? (change.bytes > 0 ? "+" : "") + bytes(change.bytes)
                  : ru
                    ? "Ждём второй замер"
                    : "Waiting for a second sample",
              ],
            ].map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="font-medium tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-muted-foreground">
            {ru ? "Замер " : "Measured "}
            {date(sampledAt)} ·{" "}
            {ru
              ? "Бюджет для предупреждений. История не удаляется при ротации SQLite."
              : "Advisory budget. SQLite rotation keeps PostgreSQL history intact."}
          </p>
        </div>
      </details>
      {warn ? (
        <div
          role="alert"
          className="flex items-start gap-2 border-t border-border p-3 text-ui-body sm:px-4"
        >
          <AlertTriangle
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
          />
          <span>
            {over
              ? ru
                ? "Бюджет истории исчерпан."
                : "History budget reached."
              : ru
                ? "Использовано от 80% бюджета истории."
                : "At least 80% of the history budget is in use."}{" "}
            {ru
              ? "Проверьте свободное место на сервере PostgreSQL."
              : "Check the free disk space on the PostgreSQL server."}
          </span>
        </div>
      ) : null}
    </Panel>
  );
}

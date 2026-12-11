import { ChevronDown, Database } from "lucide-react";
import type { JournalPage } from "@janosik/shared";
import { useI18n } from "@/i18n";
import { useAdminT } from "./admin-i18n";
import { Badge, Panel } from "./ui";

export function JournalStorage({
  storage,
  date,
}: {
  storage: JournalPage["storage"];
  date: (value: number | null) => string;
}) {
  const t = useAdminT();
  const { lang } = useI18n();
  const number = new Intl.NumberFormat(lang, { maximumFractionDigits: 1 });
  const bytes = (value: number) =>
    value >= 1_048_576
      ? t("admin.journal.mib", { value: number.format(value / 1_048_576) })
      : value >= 1_024
        ? t("admin.journal.kib", { value: number.format(value / 1_024) })
        : t("admin.journal.bytes", { value: number.format(value) });
  const budget = `${bytes(storage.usedBytes)} / ${bytes(storage.maxBytes)}`;

  return (
    <Panel>
      <details className="group">
        <summary className="grid cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-xl p-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:grid-cols-[minmax(10rem,1fr)_minmax(0,1.4fr)_auto] sm:px-4 [&::-webkit-details-marker]:hidden">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Database className="size-4 shrink-0 text-primary" aria-hidden />
            <span className="text-ui-body font-medium">
              {t("admin.journal.storage")}
            </span>
            <span className="text-ui-meta text-muted-foreground">
              {t("admin.journal.fileCount", {
                count: storage.files.length,
                total: storage.maxFiles,
              })}
            </span>
          </div>
          <div className="col-start-1 row-start-2 flex min-w-0 flex-wrap items-center gap-2 sm:col-auto sm:row-auto sm:justify-end">
            <progress
              className="h-1.5 w-16 appearance-none overflow-hidden rounded-full bg-hover [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-hover [&::-webkit-progress-value]:bg-primary"
              value={storage.usedBytes}
              max={storage.maxBytes}
              aria-label={t("admin.journal.storageUsage")}
              aria-valuetext={budget}
            />
            <span className="text-ui-meta text-muted-foreground tabular-nums">
              {budget}
            </span>
          </div>
          <ChevronDown
            className="col-start-2 row-start-1 size-4 text-muted-foreground group-open:rotate-180 sm:col-auto sm:row-auto"
            aria-hidden
          />
        </summary>
        <div className="space-y-3 border-t border-border p-3 sm:px-4">
          <dl className="grid gap-3 text-ui-meta sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">
                {t("admin.journal.availableRange")}
              </dt>
              <dd className="mt-0.5 text-ui-label tabular-nums">
                {storage.oldestAt === null
                  ? "—"
                  : `${date(storage.oldestAt)} – ${date(storage.latestAt)}`}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t("admin.journal.lastRotation")}
              </dt>
              <dd className="mt-0.5 text-ui-label tabular-nums">
                {date(storage.rotatedAt)}
              </dd>
            </div>
          </dl>
          {storage.files.length > 0 ? (
            <ul className="divide-y divide-border rounded-md border border-border">
              {storage.files.map((file) => (
                <li
                  key={file.name}
                  className="grid gap-x-3 gap-y-1.5 p-2.5 text-ui-meta sm:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1fr)]"
                >
                  <div className="space-y-1">
                    <code className="block [overflow-wrap:anywhere]">
                      {file.name}
                    </code>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={file.active ? "primary" : "neutral"}>
                        {t(
                          file.active
                            ? "admin.journal.active"
                            : "admin.journal.closed",
                        )}
                      </Badge>
                      <span className="tabular-nums text-muted-foreground">
                        {bytes(file.bytes)}
                      </span>
                    </div>
                  </div>
                  <dl>
                    <dt className="text-muted-foreground">
                      {t("admin.journal.created")}
                    </dt>
                    <dd className="tabular-nums">{date(file.createdAt)}</dd>
                  </dl>
                  <dl>
                    <dt className="text-muted-foreground">
                      {t("admin.journal.lastEntry")}
                    </dt>
                    <dd className="tabular-nums">{date(file.lastAt)}</dd>
                  </dl>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </details>
    </Panel>
  );
}

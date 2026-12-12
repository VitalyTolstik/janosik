import { useState } from "react";
import { ChevronDown, Database } from "lucide-react";
import type { JournalPage } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { createId } from "@/utils/id";
import { adminApi } from "./admin-client";
import { useAdminT } from "./admin-i18n";
import { Badge, Panel } from "./ui";

type RetentionOperation = {
  id: string;
  picked: number;
  expected: number;
  revision?: string;
};
const operationKey = "janosik-journal-retention-operation";

function readOperation(): RetentionOperation | undefined {
  try {
    const raw = sessionStorage.getItem(operationKey);
    if (!raw) return;
    const value = JSON.parse(raw);
    if (
      typeof value?.id === "string" &&
      Number.isInteger(value.picked) &&
      Number.isInteger(value.expected) &&
      (value.revision === undefined || typeof value.revision === "string")
    )
      return value;
  } catch {
    // The operation can still be retried while this page stays open.
  }
}

function persistOperation(operation?: RetentionOperation): void {
  try {
    if (operation)
      sessionStorage.setItem(operationKey, JSON.stringify(operation));
    else sessionStorage.removeItem(operationKey);
  } catch {
    // Browsers can disable tab storage.
  }
}

export function JournalStorage({
  storage,
  date,
  onSaved,
  canChangeRetention,
  disabled,
}: {
  storage: JournalPage["storage"];
  date: (value: number | null) => string;
  onSaved: (segmentMiB?: number) => void;
  disabled: boolean;
  canChangeRetention: boolean;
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

  const storedMiB = storage.maxBytes / storage.maxFiles / 1_048_576;
  const [operation, setOperation] = useState(readOperation);
  const [draftLimit, setDraftLimit] = useState(() => operation?.picked);
  const picked = draftLimit ?? storedMiB;
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<"saved" | "saveError">();

  function remember(next?: RetentionOperation) {
    persistOperation(next);
    setOperation(next);
  }

  async function saveLimit() {
    setPending(true);
    setResult(undefined);
    try {
      const retry =
        operation?.picked === picked
          ? operation
          : {
              id: createId(),
              picked,
              expected: storedMiB,
              revision: storage.retentionRevision,
            };
      remember(retry);
      await adminApi.updateJournalRetention(
        retry.picked,
        retry.expected,
        retry.id,
        retry.revision,
      );
      remember();
      setDraftLimit(undefined);
      setResult("saved");
      onSaved(picked);
    } catch (error) {
      setResult("saveError");
      if (error instanceof Error && "status" in error && error.status === 409) {
        remember();
        setDraftLimit(undefined);
        onSaved();
      }
    } finally {
      setPending(false);
    }
  }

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
          {canChangeRetention ? (
            <div className="space-y-2 rounded-md border border-border p-3">
              <div className="flex flex-wrap items-end gap-2">
                <label className="grid gap-1 text-ui-meta font-medium">
                  {t("admin.journal.retention.fileLimit")}
                  <select
                    className="h-10 rounded-md border border-input bg-background px-2 text-ui-body"
                    disabled={pending || disabled}
                    value={picked}
                    onChange={(event) => {
                      remember();
                      setDraftLimit(Number(event.target.value));
                      setResult(undefined);
                    }}
                  >
                    {Array.from(
                      { length: 10 },
                      (_, index) => (index + 1) * 100,
                    ).map((size) => (
                      <option key={size} value={size}>
                        {bytes(size * 1_048_576)}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  size="sm"
                  className="h-10"
                  type="button"
                  disabled={
                    pending || disabled || (!operation && picked === storedMiB)
                  }
                  onClick={() => void saveLimit()}
                >
                  {t("admin.journal.retention.save")}
                </Button>
              </div>
              <p className="text-ui-meta text-muted-foreground">
                {t("admin.journal.retention.budget", {
                  count: storage.maxFiles,
                  value: bytes(picked * storage.maxFiles * 1_048_576),
                })}
              </p>
              {picked < storedMiB ? (
                <p className="text-ui-meta text-(--chip-warning)">
                  {t("admin.journal.retention.shrink")}
                </p>
              ) : null}
              {result ? (
                <p role="status" className="text-ui-meta text-muted-foreground">
                  {t(`admin.journal.retention.${result}`)}
                </p>
              ) : null}
            </div>
          ) : null}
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

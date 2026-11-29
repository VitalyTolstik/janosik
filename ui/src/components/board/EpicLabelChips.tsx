import { LABEL_COLOR_CHIP, type Label } from "@janosik/shared";

import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

export function EpicLabelChips({
  labels,
  limit,
}: {
  labels: Label[];
  limit?: number;
}) {
  const { t } = useI18n();
  if (labels.length === 0) return null;
  const visible = labels.slice(0, limit ?? labels.length);
  const overflow = labels.slice(visible.length);
  return (
    <ul
      aria-label={t("epic.labels")}
      className={cn(
        "flex min-w-0 items-center gap-1 text-ui-micro font-medium",
        limit === undefined && "flex-wrap",
      )}
    >
      {visible.map((label) => (
        <li
          key={label.id}
          title={label.name}
          className={cn(
            "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded px-1.5 uppercase",
            LABEL_COLOR_CHIP[label.color],
          )}
        >
          <span
            aria-hidden
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-current"
          />
          <span
            className={cn(
              "min-w-0",
              limit === undefined ? "break-words" : "truncate",
            )}
          >
            {label.name}
          </span>
        </li>
      ))}
      {overflow.length > 0 ? (
        <li
          className="shrink-0 rounded bg-muted px-1 text-muted-foreground"
          title={overflow.map((label) => label.name).join(", ")}
        >
          +{overflow.length}
        </li>
      ) : null}
    </ul>
  );
}

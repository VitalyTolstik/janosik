import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface CardEpicChip {
  /** The display code can be provisional until the server assigns a number. */
  issueNumber?: number;
  code: string;
  title: string;
  completed: boolean;
}

export function EpicChip({
  code,
  title,
  completed,
  showTitle = false,
}: CardEpicChip & { showTitle?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-testid="card-epic-chip"
          tabIndex={0}
          className={cn(
            "rounded border px-1 text-ui-micro font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
            showTitle
              ? "inline-flex min-w-0 max-w-full items-center gap-1"
              : "shrink-0",
            completed
              ? "border-border bg-muted text-muted-foreground"
              : "border-(--epic-border) bg-(--epic-surface) text-(--epic-ink)",
          )}
        >
          <span className="shrink-0">{code}</span>{" "}
          <span className={showTitle ? "min-w-0 truncate" : "sr-only"}>
            {title}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs break-words">{title}</TooltipContent>
    </Tooltip>
  );
}

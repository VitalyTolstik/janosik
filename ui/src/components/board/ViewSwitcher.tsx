import {
  CalendarDays,
  Check,
  ChevronDown,
  Eye,
  KanbanSquare,
  Table2,
} from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/** The projections of the same board data (TASK-14, watch TASK-142). */
export type BoardView = "board" | "calendar" | "table" | "watch";

const VIEWS: {
  id: BoardView;
  icon: typeof KanbanSquare;
  labelKey: "view.board" | "view.calendar" | "view.table" | "view.watch";
}[] = [
  { id: "board", icon: KanbanSquare, labelKey: "view.board" },
  { id: "calendar", icon: CalendarDays, labelKey: "view.calendar" },
  { id: "table", icon: Table2, labelKey: "view.table" },
  { id: "watch", icon: Eye, labelKey: "view.watch" },
];

interface ViewSwitcherProps {
  value: BoardView;
  onChange: (view: BoardView) => void;
  /**
   * Observed width of the toolbar row (JC-130 follow-up). The ladder keys
   * off the container, not the viewport: an open workspace panel narrows
   * the row without a viewport change. `undefined` falls back to viewport
   * media queries (tests, standalone use).
   */
  containerWidth?: number;
}

/**
 * Segmented control switching how the board is rendered, with three
 * responsive modes (JC-130) based on the width of the toolbar:
 * below 480 px a single "current view" dropdown button, 480–1023 px the four
 * 44 px icon segments, from 1024 px segments with visible labels. Every view
 * shows the same (optionally filtered) cards — only the projection changes,
 * so the switcher is safe to keep visible alongside the filter toolbar.
 */
export function ViewSwitcher({
  value,
  onChange,
  containerWidth,
}: ViewSwitcherProps) {
  const { t } = useI18n();
  const dropdownViewport = useMediaQuery("(max-width: 479px)");
  const labelsViewport = useMediaQuery("(min-width: 1024px)");
  const dropdown =
    containerWidth !== undefined ? containerWidth < 480 : dropdownViewport;
  const showLabels =
    containerWidth !== undefined ? containerWidth >= 1024 : labelsViewport;
  const current = VIEWS.find((view) => view.id === value) ?? VIEWS[0];
  const CurrentIcon = current.icon;

  if (dropdown) {
    const name = `${t("view.label")}: ${t(current.labelKey)}`;
    return (
      <div
        role="group"
        aria-label={t("view.label")}
        data-testid="view-switcher"
        className="inline-flex"
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={name}
              title={name}
              className="flex h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-lg border border-border/60 bg-card/80 px-2 shadow-sm lg:h-8 lg:min-w-8"
            >
              <CurrentIcon className="h-4 w-4" aria-hidden />
              <ChevronDown
                className="h-3.5 w-3.5 text-muted-foreground"
                aria-hidden
              />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            collisionPadding={8}
            className="w-[min(16rem,calc(100vw-1rem))]"
          >
            {VIEWS.map(({ id, icon: Icon, labelKey }) => (
              <DropdownMenuItem
                key={id}
                data-testid={`view-${id}`}
                className="min-h-11"
                // The check icon is aria-hidden, so expose the current
                // projection to assistive tech through aria-current.
                aria-current={value === id ? "true" : undefined}
                onSelect={() => onChange(id)}
              >
                <Icon className="h-4 w-4" aria-hidden />
                <span className="min-w-0 flex-1">{t(labelKey)}</span>
                {value === id ? (
                  <Check className="h-4 w-4 text-primary" aria-hidden />
                ) : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }

  return (
    <div
      role="group"
      aria-label={t("view.label")}
      data-testid="view-switcher"
      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-card/80 px-1 shadow-sm ring-1 ring-border/60 ring-inset max-sm:gap-0.5 max-sm:px-0.5"
    >
      {VIEWS.map(({ id, icon: Icon, labelKey }) => (
        <button
          key={id}
          type="button"
          data-testid={`view-${id}`}
          aria-pressed={value === id}
          onClick={() => onChange(id)}
          className={cn(
            "relative isolate flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-md px-2 text-ui-label font-medium transition-colors before:pointer-events-none before:absolute before:inset-x-0 before:inset-y-1 before:-z-10 before:rounded-md before:transition-colors sm:px-2.5 lg:h-8 lg:min-w-8",
            value === id
              ? "text-(--tab-text) before:bg-primary/15"
              : "text-muted-foreground hover:text-foreground hover:before:bg-hover",
          )}
        >
          <Icon className="size-4 shrink-0" aria-hidden />
          <span className={showLabels ? "not-sr-only" : "sr-only"}>
            {t(labelKey)}
          </span>
        </button>
      ))}
    </div>
  );
}

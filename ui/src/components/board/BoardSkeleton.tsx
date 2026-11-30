import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

export interface BoardShellSkeletonProps {
  /**
   * Assistive label. The authenticated shell says "Loading boards…"; the
   * pre-auth boot boundary is generic because the session is not known yet.
   */
  label?: string;
  /** Root test id, so the boot skeleton is not mistaken for the board one. */
  testId?: string;
}

/**
 * First-paint board shell (SKELETON-AUDIT §4.2). The geometry follows the
 * real shell — `Header` is 105 px on phones and 52 px from `sm`, the toolbar
 * wraps into 154/106/37 px rows, `BoardSection` pads px-4/pt-4/sm:px-6,
 * `ColumnView` is w-[80vw]/sm:w-72 and a full card is h-[132px] — so replacing
 * this block with the board does not shift the page.
 */
export function BoardShellSkeleton({
  label,
  testId = "board-shell-skeleton",
}: BoardShellSkeletonProps = {}) {
  const { t, lang } = useI18n();
  const ru = lang.startsWith("ru");
  const columns = [0, 1, 2, 3];

  return (
    <SkeletonRegion
      label={label ?? t("sync.loading")}
      testId={testId}
      className="flex min-h-0 flex-1 flex-col"
      contentClassName="flex min-h-0 flex-1 flex-col"
      delayMs={150}
    >
      {/* Header: on phones it is two rows (primary + actions), from `sm` up
          one 52 px row. Matching both heights keeps the board below in place
          when the real `Header` takes over. */}
      <header className="flex min-h-[105px] shrink-0 flex-col gap-1 border-b bg-background/80 bg-gradient-to-br from-primary/15 via-secondary/10 to-transparent py-1.5 pr-[max(0.75rem,env(safe-area-inset-right))] pl-[max(0.75rem,env(safe-area-inset-left))] backdrop-blur-md max-sm:pt-[max(0.375rem,env(safe-area-inset-top))] sm:h-[calc(52px_+_env(safe-area-inset-top))] sm:min-h-[calc(52px_+_env(safe-area-inset-top))] sm:flex-row sm:items-center sm:justify-between sm:gap-0 sm:pb-0 sm:pt-[env(safe-area-inset-top)] sm:pr-[max(1.5rem,env(safe-area-inset-right))] sm:pl-[max(1.5rem,env(safe-area-inset-left))]">
        <div className="flex h-11 w-full min-w-0 items-center gap-1 sm:w-auto sm:flex-1 lg:gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center lg:h-8 lg:w-8">
            <Skeleton variant="circle" width={32} height={32} />
          </div>
          <Skeleton className="h-4 w-36 sm:w-40" />
          <div className="flex items-center gap-1 sm:gap-2">
            {[0, 1, 2].map((index) => (
              <Skeleton
                key={index}
                className="h-11 w-11 rounded-md sm:h-8 sm:w-8"
              />
            ))}
          </div>
        </div>
        <div className="ml-auto flex h-11 w-full items-center justify-end gap-0.5 sm:h-auto sm:w-auto sm:gap-1">
          {[0, 1, 2].map((index) => (
            <Skeleton
              key={index}
              className="h-11 w-11 rounded-md sm:h-8 sm:w-8"
            />
          ))}
          <Skeleton className="h-11 w-11 rounded-full sm:h-8 sm:w-8" />
        </div>
      </header>

      {/* A div, not <main>: the boot gate owns the accessible landmark and
          this whole subtree is aria-hidden. Nested <main> elements are
          invalid HTML even when hidden. */}
      <div className="flex min-h-0 w-full flex-1 flex-col px-4 pb-4 pt-4 sm:px-6">
        {/* The real toolbar wraps exactly like this: search flex-1/basis-56,
            filters, saved views, view switcher, select, appearance. The
            responsive widths and heights reproduce its 154/106/37 px rows. */}
        <div
          data-testid="board-skeleton-toolbar"
          className="mb-3 flex min-w-0 flex-wrap items-center gap-2"
        >
          <div className="min-w-0 flex-1 basis-56">
            <Skeleton className="h-11 w-full rounded-lg lg:h-9" />
          </div>
          {/* The real controls size themselves from their localized labels;
              at 1024 RU the appearance menu is the item that wraps. */}
          <Skeleton
            className={cn(
              "h-11 rounded-md lg:h-8",
              ru ? "w-[131.1px]" : "w-28",
            )}
          />
          <Skeleton className="h-11 w-11 rounded-md lg:h-9 lg:w-9" />
          <Skeleton
            className={cn(
              "h-[50px] w-[188px] rounded-lg sm:h-[54px] lg:h-[36.8px]",
              ru ? "sm:w-[411.5px]" : "sm:w-[337px]",
            )}
          />
          <Skeleton
            className={cn(
              "h-11 rounded-md lg:h-9",
              ru ? "w-[104.4px]" : "w-[87px]",
            )}
          />
          <Skeleton className="h-11 w-11 rounded-md lg:h-8 lg:w-8" />
        </div>

        <div
          className="flex min-h-0 flex-1 items-stretch gap-3 overflow-hidden pb-4"
          data-testid="board-skeleton-columns"
        >
          {columns.map((index) => (
            <div
              key={index}
              data-testid="board-skeleton-column"
              className={
                "flex max-h-full w-[80vw] max-w-72 shrink-0 flex-col rounded-xl border border-border sm:w-72 sm:max-w-none" +
                (index === 3 ? " hidden lg:flex" : " flex")
              }
            >
              {/* Real column header: py-2.5 around 44 px touch controls until
                  `lg`, 24–32 px controls after; 64/44 px total. */}
              <div className="flex h-16 items-center px-3 lg:h-11">
                <Skeleton className="h-4 w-28" />
              </div>
              {/* 1 px column border + ul py-1 (4) + first 8 px insert zone. */}
              <div className="space-y-2 px-2 pb-2 pt-3">
                {[0, 1, 2].map((card) => (
                  <Skeleton
                    key={card}
                    variant="card"
                    data-testid="board-skeleton-card"
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </SkeletonRegion>
  );
}

/**
 * Pending rows at the bottom of the board switcher while the background
 * hydration still streams the remaining aggregates in (SKELETON-AUDIT §4.3).
 * The row height mirrors a real `px-2 py-1.5` row plus its 28 px avatar.
 */
export function BoardListSkeleton({ pending }: { pending: number }) {
  const { t } = useI18n();
  const rows = Math.min(2, Math.max(0, pending));
  if (rows === 0) return null;

  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={t("board.switcher.loading")}
      data-testid="board-switcher-skeleton"
      className="janosik-skeleton-region space-y-0.5 p-1.5"
    >
      <span className="sr-only">{t("board.switcher.loading")}</span>
      <div aria-hidden="true" className="space-y-0.5">
        {Array.from({ length: rows }, (_, index) => (
          <div
            key={index}
            data-testid="board-switcher-skeleton-row"
            className="flex h-10 items-center gap-2.5 rounded-lg px-2"
          >
            <Skeleton width={28} height={28} className="rounded-md" />
            <Skeleton className="h-3.5 w-32" />
          </div>
        ))}
      </div>
    </div>
  );
}

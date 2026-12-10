import {
  ArrowDownAZ,
  Archive,
  CalendarClock,
  Clock4,
  CopyPlus,
  EllipsisVertical,
  ArrowDownUp,
  Gauge,
  Pencil,
  Signal,
  Trash2,
} from "lucide-react";
import { useRef, type RefObject } from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ColumnSortBy } from "@janosik/shared";

interface ColumnMenuProps {
  triggerRef?: RefObject<HTMLButtonElement>;
  onRename: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  /** Fired when a sort criterion is picked (one-shot action). */
  onSort: (sortBy: ColumnSortBy) => void;
  /** Opens the WIP-limit dialog. */
  onSetWipLimit: () => void;
  /** Archives every card of the column (TASK-18.1, confirm upstream). */
  onArchiveCards: () => void;
  /** The column's current WIP limit (labels the menu item). */
  wipLimit?: number;
  /** Blocks "Duplicate column" (the board is at LIMITS.columnsPerBoard). */
  duplicateDisabled?: boolean;
  /** Tooltip text shown while `duplicateDisabled`. */
  duplicateDisabledReason?: string;
}

const SORT_ITEMS: Array<{ sortBy: ColumnSortBy; icon: typeof Clock4 }> = [
  { sortBy: "createdAt", icon: Clock4 },
  { sortBy: "dueDate", icon: CalendarClock },
  { sortBy: "title", icon: ArrowDownAZ },
  { sortBy: "priority", icon: Signal },
];

/**
 * Overflow menu on a column header: rename / duplicate / sort / delete.
 * Sort is a one-shot action (dragging afterwards restores manual order),
 * so the sub-menu uses plain items instead of a checked state. Stops
 * pointer events from bubbling up to the header's drag handle.
 */
export function ColumnMenu({
  triggerRef,
  onRename,
  onDuplicate,
  onDelete,
  onSort,
  onSetWipLimit,
  onArchiveCards,
  wipLimit,
  duplicateDisabled = false,
  duplicateDisabledReason,
}: ColumnMenuProps) {
  const { t } = useI18n();
  // Radix always opens a submenu to the right; at phone width it would run
  // past the viewport, so the criteria are inlined instead.
  const narrow = useMediaQuery("(max-width: 639px)");
  const openingForm = useRef(false);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={t("column.options")}
          className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-hover hover:text-foreground max-lg:h-11 max-lg:w-11"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <EllipsisVertical className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (!openingForm.current) return;
          openingForm.current = false;
          event.preventDefault();
        }}
        className={cn(
          "w-40",
          // A short phone viewport fits less than the inlined list. Radix
          // exposes the space it measured; cap to that and scroll the rest
          // so every action stays reachable.
          narrow &&
            "max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto overscroll-contain",
        )}
      >
        <DropdownMenuItem
          onSelect={() => {
            openingForm.current = true;
            onRename();
          }}
        >
          <Pencil className="h-4 w-4" />
          {t("column.rename")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={onDuplicate}
          disabled={duplicateDisabled}
          title={duplicateDisabled ? duplicateDisabledReason : undefined}
        >
          <CopyPlus className="h-4 w-4" />
          {t("column.duplicate")}
        </DropdownMenuItem>
        {narrow ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t("column.sort")}</DropdownMenuLabel>
            {SORT_ITEMS.map(({ sortBy, icon: Icon }) => (
              <DropdownMenuItem key={sortBy} onClick={() => onSort(sortBy)}>
                <Icon className="h-4 w-4" />
                {t(`column.sort.${sortBy}`)}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
          </>
        ) : (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <ArrowDownUp className="h-4 w-4" />
              {t("column.sort")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-44">
              {SORT_ITEMS.map(({ sortBy, icon: Icon }) => (
                <DropdownMenuItem key={sortBy} onClick={() => onSort(sortBy)}>
                  <Icon className="h-4 w-4" />
                  {t(`column.sort.${sortBy}`)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuItem
          onSelect={() => {
            openingForm.current = true;
            onSetWipLimit();
          }}
        >
          <Gauge className="h-4 w-4" />
          {t("column.wipLimit")}
          {wipLimit !== undefined && (
            <span className="ml-auto text-ui-label text-muted-foreground">
              {wipLimit}
            </span>
          )}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onArchiveCards}>
          <Archive className="h-4 w-4" />
          {t("column.archiveCards")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={onDelete}>
          <Trash2 className="h-4 w-4" />
          {t("column.delete")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

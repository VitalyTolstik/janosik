import { useState } from "react";
import { SlidersHorizontal } from "lucide-react";

import { BoardAppearanceMenuItems } from "@/components/board/BoardDisplayMenu";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";

/**
 * The toolbar's appearance trigger (recommended header): Board appearance
 * only. The slider icon keeps it distinct from the header's Board menu, whose
 * `...` overflow carries the low-frequency board actions — the two menus never
 * repeat an item.
 */
export function BoardAppearanceMenu({
  showLabel = false,
  testId = "board-toolbar-menu",
}: {
  showLabel?: boolean;
  testId?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const label = t("view.displayMenu");

  return (
    <Tooltip>
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={label}
              data-testid={testId}
              className={
                showLabel
                  ? "h-11 w-full justify-start px-3"
                  : "max-lg:h-11 max-lg:w-11 max-lg:min-w-11 lg:h-8 lg:w-8 lg:min-w-8"
              }
            >
              <SlidersHorizontal className="h-[18px] w-[18px]" aria-hidden />
              {showLabel ? label : null}
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <DropdownMenuContent
          align="end"
          collisionPadding={8}
          className="w-64 max-lg:max-h-[var(--radix-dropdown-menu-content-available-height)] max-lg:w-[min(20rem,calc(100vw-1rem))] max-lg:overflow-y-auto max-lg:overscroll-contain"
        >
          <BoardAppearanceMenuItems />
        </DropdownMenuContent>
      </DropdownMenu>
      {showLabel ? null : <TooltipContent>{label}</TooltipContent>}
    </Tooltip>
  );
}

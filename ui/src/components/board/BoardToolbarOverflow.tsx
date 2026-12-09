import { useRef, useState, type ReactNode } from "react";
import { Ellipsis } from "lucide-react";

import { BoardAppearanceMenu } from "@/components/board/BoardAppearanceMenu";
import { BoardSelectionToggle } from "@/components/board/BulkActionBar";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useI18n } from "@/i18n";

export function BoardToolbarOverflow({
  savedViews,
}: {
  savedViews: ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const closingForSelection = useRef(false);
  const label = t("board.toolbarMore");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-11 shrink-0 lg:size-8"
          aria-label={label}
          title={label}
          data-testid="board-toolbar-overflow"
        >
          <Ellipsis aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={8}
        aria-label={label}
        className="flex w-[min(16rem,calc(100vw-1rem))] flex-col gap-1 p-1.5"
        onCloseAutoFocus={(event) => {
          if (closingForSelection.current) event.preventDefault();
          closingForSelection.current = false;
        }}
      >
        {savedViews}
        <BoardSelectionToggle
          showLabel
          onToggle={() => {
            closingForSelection.current = true;
            setOpen(false);
          }}
        />
        <BoardAppearanceMenu showLabel />
      </PopoverContent>
    </Popover>
  );
}

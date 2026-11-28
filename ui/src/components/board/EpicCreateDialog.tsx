import type { BoardMemberDto } from "@janosik/shared";
import type { RefObject } from "react";

import { EpicForm, type EpicFormValues } from "@/components/board/EpicForm";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useI18n } from "@/i18n";

interface EpicCreateDialogProps {
  open: boolean;
  members: BoardMemberDto[];
  busy: boolean;
  returnFocus: RefObject<HTMLElement | null>;
  onOpenChange: (open: boolean) => void;
  onCreate: (values: EpicFormValues) => Promise<boolean>;
}

/** Compact create dialog opened by `+ New epic` and the Epics popover. */
export function EpicCreateDialog({
  open,
  members,
  busy,
  returnFocus,
  onOpenChange,
  onCreate,
}: EpicCreateDialogProps) {
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className="sm:max-w-xl"
        onCloseAutoFocus={(event) => {
          const target = returnFocus.current;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("epic.newTitle")}</DialogTitle>
        </DialogHeader>
        <EpicForm
          members={members}
          submitLabel={t("epic.createEpic")}
          allowFirstSubtask
          busy={busy}
          onSubmit={async (values) => {
            if (await onCreate(values)) onOpenChange(false);
          }}
          onCancel={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

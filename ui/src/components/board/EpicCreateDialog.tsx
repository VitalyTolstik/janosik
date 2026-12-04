import { Layers } from "lucide-react";
import type { BoardMemberDto } from "@janosik/shared";
import type { RefObject } from "react";

import { EpicForm, type EpicFormValues } from "@/components/board/EpicForm";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { useI18n } from "@/i18n";

interface EpicCreateDialogProps {
  open: boolean;
  members: BoardMemberDto[];
  busy: boolean;
  returnFocus: RefObject<HTMLElement | null>;
  /** The panel surface (RP-07) keeps the same form but no centered modal. */
  surface?: "dialog" | "panel";
  boardTitle?: string;
  onOpenChange: (open: boolean) => void;
  onCreate: (values: EpicFormValues) => Promise<boolean>;
  /** Cancel/Back from the nested create view returns to the epic list. */
  onCancel?: () => void;
}

/** Compact create surface opened by `+ Epic`, the list footer and the chip. */
export function EpicCreateDialog({
  open,
  members,
  busy,
  returnFocus,
  surface = "dialog",
  boardTitle,
  onOpenChange,
  onCreate,
  onCancel,
}: EpicCreateDialogProps) {
  const { t } = useI18n();
  const cancel = () => {
    if (onCancel) onCancel();
    else onOpenChange(false);
  };
  const form = (
    <EpicForm
      members={members}
      submitLabel={t("epic.createEpic")}
      allowFirstSubtask
      busy={busy}
      onSubmit={async (values) => {
        if (await onCreate(values)) onOpenChange(false);
      }}
      onCancel={cancel}
    />
  );

  if (surface === "panel") {
    return (
      <WorkspacePanel
        id="epics"
        title={t("epic.newTitle")}
        subtitle={boardTitle}
        icon={Layers}
        role="dialog"
        testId="epic-create-panel"
        closeLabel={t("common.close")}
        onEscape={() => {
          cancel();
          return true;
        }}
      >
        {form}
      </WorkspacePanel>
    );
  }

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
        {form}
      </DialogContent>
    </Dialog>
  );
}

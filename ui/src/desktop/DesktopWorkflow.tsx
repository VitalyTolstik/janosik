import type { Board, BoardWorkflow } from "@janosik/shared";
import { GitBranch } from "lucide-react";
import { useRef, useState } from "react";

import { useToast } from "@/components/Toast";
import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { WorkflowSettings } from "@/components/board/workflow/WorkflowSettings";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { useBoardActions } from "@/store/BoardContext";

export function DesktopWorkflow({ board }: { board: Board }) {
  const { t } = useI18n();
  const toast = useToast();
  const { setBoardWorkflow } = useBoardActions();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  function changeOpen(next: boolean) {
    if (saving) return;
    if (!next && dirty) {
      setConfirmDiscard(true);
      return;
    }
    setOpen(next);
  }

  async function save(workflow: BoardWorkflow | undefined) {
    setSaving(true);
    try {
      const accepted = await setBoardWorkflow(workflow, board.id);
      // The editor retains a rejected draft. A board switch unmounts this trigger.
      if (accepted === false || !trigger.current) return false;
      toast.success(t("workflow.savedToast"));
      setOpen(false);
      return true;
    } finally {
      setSaving(false);
    }
  }

  const label = t("board.settings.shell.workflow");
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button
          ref={trigger}
          type="button"
          variant="ghost"
          size="sm"
          aria-label={label}
          title={label}
          data-testid="board-settings-trigger"
        >
          <GitBranch aria-hidden />
          <span className="hidden sm:inline">{label}</span>
        </Button>
      </DialogTrigger>
      <DialogContent
        hideClose
        className="h-[min(47.25rem,calc(100dvh-2rem))] max-w-[1040px] gap-0 overflow-hidden p-0"
      >
        <fieldset
          disabled={saving}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <WorkflowSettings
            variant="dialog"
            columns={board.columns}
            cards={board.cards}
            workflow={board.workflow}
            workflowInvalid={board.workflowInvalid}
            canEdit
            saving={saving}
            onSave={save}
            onDirtyChange={setDirty}
          />
        </fieldset>
      </DialogContent>
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title={t("workflow.discardTitle")}
        description={t("workflow.discardDescription")}
        confirmLabel={t("workflow.discard")}
        destructive
        onConfirm={() => setOpen(false)}
      />
    </Dialog>
  );
}

import type { Board, BoardWorkflow } from "@janosik/shared";
import { GitBranch } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useToast } from "@/components/Toast";
import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { WorkflowSettings } from "@/components/board/workflow/WorkflowSettings";
import { Button } from "@/components/ui/button";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import type { PanelLeaveDecision } from "@/components/workspace/workspace-panel";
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
  const [pending, setPending] = useState<PanelLeaveDecision | null>(null);

  const notice = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = notice.current;
    if (!pending || !element) return;
    let animation: Animation | undefined;
    function pulse(event?: PointerEvent) {
      if (!element || (event && event.composedPath().includes(element))) return;
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
        return;
      animation?.cancel();
      animation = element.animate?.(
        [
          { boxShadow: "0 0 0 0 transparent" },
          { boxShadow: "0 0 0 3px var(--ring)" },
          { boxShadow: "0 0 0 0 transparent" },
        ],
        { duration: 680, iterations: 2, easing: "ease-in-out" },
      );
    }
    pulse();
    document.addEventListener("pointerdown", pulse, true);
    return () => {
      animation?.cancel();
      document.removeEventListener("pointerdown", pulse, true);
    };
  }, [pending]);

  function cancelLeave() {
    pending?.cancel();
    setPending(null);
  }

  function beforeLeave(decision: PanelLeaveDecision) {
    if (saving) decision.cancel();
    else if (dirty) setPending(decision);
    else decision.proceed();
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
    <>
      <Button
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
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
      <WorkspaceDialog
        open={open}
        onOpenChange={setOpen}
        title={t("board.settings.title")}
        description={t("board.settings.subtitle")}
        icon={GitBranch}
        returnFocusRef={trigger}
        testId="desktop-workflow-panel"
        closeTestId="workflow-close"
        onBeforeLeave={beforeLeave}
        dismissOnOutside={!dirty}
        onEscape={() => {
          if (!pending) return false;
          cancelLeave();
          return true;
        }}
        fill
        contentClassName="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {pending && (
          <div
            ref={notice}
            data-testid="workflow-leave-notice"
            className="mx-3 my-2 max-h-[50dvh] shrink-0 overflow-y-auto rounded-lg border border-ring bg-popover [&>div]:my-0 [&>div]:border-0"
          >
            <ConfirmDialog
              presentation="inline"
              open
              onOpenChange={(next) => {
                if (!next) cancelLeave();
              }}
              title={t("workflow.leaveTitle")}
              description={t("workflow.leaveHint")}
              cancelLabel={t("workflow.keepEditing")}
              confirmLabel={t("workflow.leaveDiscard")}
              destructive
              onConfirm={() => pending.proceed()}
            />
          </div>
        )}
        <fieldset
          disabled={saving || pending !== null}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <WorkflowSettings
            variant="embedded"
            insideSettingsShell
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
      </WorkspaceDialog>
    </>
  );
}

import { Gauge } from "lucide-react";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useState, type RefObject } from "react";

import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { NumberStepper } from "@/components/ui/number-stepper";
import { LIMITS } from "@janosik/shared";
import { clamp } from "@janosik/shared";

interface WipLimitDialogProps {
  returnFocusRef?: RefObject<HTMLElement>;
  open: boolean;
  columnTitle: string;
  /** The column's current limit, or `undefined` when unset. */
  initialLimit?: number;
  onOpenChange: (open: boolean) => void;
  onSave: (wipLimit?: number) => void;
}

/**
 * WIP-limit dialog for a column (TASK-13): a numeric input (1…
 * LIMITS.wipLimitMax). Saving an empty value removes the limit; the
 * explicit "Remove limit" button does the same in one click.
 */
export function WipLimitDialog({
  open,
  columnTitle,
  initialLimit,
  onOpenChange,
  onSave,
  returnFocusRef,
}: WipLimitDialogProps) {
  const { t } = useI18n();
  return (
    <WorkspaceDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("column.wipLimitDialogTitle", { title: columnTitle })}
      icon={Gauge}
      returnFocusRef={returnFocusRef}
      dismissOnOutside
      className="sm:max-w-sm"
      contentClassName="flex flex-col gap-3"
    >
      <WipLimitForm
        initialLimit={initialLimit}
        onOpenChange={onOpenChange}
        onSave={onSave}
      />
    </WorkspaceDialog>
  );
}

interface WipLimitFormProps {
  initialLimit?: number;
  onOpenChange: (open: boolean) => void;
  onSave: (wipLimit?: number) => void;
}

function WipLimitForm({
  initialLimit,
  onOpenChange,
  onSave,
}: WipLimitFormProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(
    initialLimit === undefined ? "" : String(initialLimit),
  );

  const save = () => {
    const trimmed = draft.trim();
    if (!trimmed) {
      onSave(undefined);
    } else {
      const parsed = Number.parseInt(trimmed, 10);
      const value = Number.isFinite(parsed)
        ? clamp(parsed, 1, LIMITS.wipLimitMax)
        : undefined;
      onSave(value);
    }
    onOpenChange(false);
  };

  return (
    <>
      {/* The shared numeric field (a text input plus themed chevrons): the
          native number spinners are unstyleable and render dark-on-dark in
          the dark theme. */}
      <NumberStepper
        autoFocus
        name="wip-limit"
        value={draft}
        onChange={setDraft}
        min={1}
        max={LIMITS.wipLimitMax}
        maxLength={String(LIMITS.wipLimitMax).length}
        placeholder={t("column.wipLimitPlaceholder")}
        ariaLabel={t("column.wipLimit")}
        increaseLabel={t("column.wipLimitIncrease")}
        decreaseLabel={t("column.wipLimitDecrease")}
        onEnter={save}
        onEscape={() => onOpenChange(false)}
      />
      <p className="text-ui-label text-muted-foreground">
        {t("column.wipLimitHint")}
      </p>
      <DialogFooter className="mt-2">
        {initialLimit !== undefined && (
          <Button
            variant="outline"
            className="text-destructive focus:text-destructive"
            onClick={() => {
              onSave(undefined);
              onOpenChange(false);
            }}
          >
            {t("column.wipLimitRemove")}
          </Button>
        )}
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          {t("common.cancel")}
        </Button>
        <Button onClick={save}>{t("common.save")}</Button>
      </DialogFooter>
    </>
  );
}

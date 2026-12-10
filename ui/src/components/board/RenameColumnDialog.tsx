import { Pencil } from "lucide-react";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useState, type RefObject } from "react";

import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { LIMITS } from "@janosik/shared";
import { LimitCounter } from "@/components/ui/limit-counter";

interface RenameColumnDialogProps {
  returnFocusRef?: RefObject<HTMLElement>;
  open: boolean;
  initialTitle: string;
  onOpenChange: (open: boolean) => void;
  onSave: (title: string) => void;
}

/**
 * Rename dialog for a column: a single inline text input, commit on Save or
 * Enter, cancel on Escape.
 */
export function RenameColumnDialog({
  open,
  initialTitle,
  onOpenChange,
  onSave,
  returnFocusRef,
}: RenameColumnDialogProps) {
  const { t } = useI18n();
  return (
    <WorkspaceDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("column.renameDialogTitle")}
      icon={Pencil}
      returnFocusRef={returnFocusRef}
      dismissOnOutside
      className="sm:max-w-sm"
      contentClassName="flex flex-col gap-3"
    >
      <RenameColumnForm
        initialTitle={initialTitle}
        onOpenChange={onOpenChange}
        onSave={onSave}
      />
    </WorkspaceDialog>
  );
}

interface RenameColumnFormProps {
  initialTitle: string;
  onOpenChange: (open: boolean) => void;
  onSave: (title: string) => void;
}

function RenameColumnForm({
  initialTitle,
  onOpenChange,
  onSave,
}: RenameColumnFormProps) {
  const { t } = useI18n();
  const [title, setTitle] = useState(initialTitle);

  const handleSave = () => {
    const trimmed = title.trim();
    if (trimmed) onSave(trimmed);
    onOpenChange(false);
  };

  return (
    <>
      <Input
        name="column-rename"
        autoFocus
        data-workspace-initial-focus=""
        value={title}
        maxLength={LIMITS.columnTitle}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") handleSave();
          if (e.key === "Escape") onOpenChange(false);
        }}
        onFocus={(e) => e.target.select()}
        aria-describedby="column-rename-limit"
        placeholder={t("column.renamePlaceholder")}
      />
      <LimitCounter
        id="column-rename-limit"
        length={title.length}
        limit={LIMITS.columnTitle}
        testId="column-rename-limit"
      />
      <DialogFooter className="mt-2">
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          {t("common.cancel")}
        </Button>
        <Button onClick={handleSave}>{t("common.save")}</Button>
      </DialogFooter>
    </>
  );
}

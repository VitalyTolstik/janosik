import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import { useCallback, useEffect, useState, type RefObject } from "react";
import { Check, DatabaseBackup, RotateCcw, Trash2, X } from "lucide-react";

import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { useBoard } from "@/store/BoardContext";
import { isApiEnabled } from "@/api/client";
import { formatBackupTimestamp } from "@/utils/backup-timestamp";
import {
  createBackup,
  deleteBackup,
  listBackups,
  loadBackup,
  type BackupMeta,
} from "@/utils/backup";

interface BackupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef?: RefObject<HTMLElement>;
}

/**
 * Automatic backups browser (same UI pattern as the card archive): a
 * dedicated dialog opened from the data menu, so the dropdown stays
 * compact. Restore keeps a safety snapshot of the current state first;
 * delete asks an inline ✓ / ✗ confirmation.
 */
export function BackupDialog({
  open,
  onOpenChange,
  returnFocusRef,
}: BackupDialogProps) {
  const { t } = useI18n();
  const workspace = useOptionalWorkspacePanel();
  if (workspace) {
    return (
      <WorkspaceDialog
        open={open}
        onOpenChange={onOpenChange}
        returnFocusRef={returnFocusRef}
        title={t("data.backupTitle")}
        icon={DatabaseBackup}
        testId="backup-workspace-panel"
        contentClassName="flex flex-col gap-3"
      >
        <BackupContent embedded />
      </WorkspaceDialog>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[calc(100vw-1.5rem)] sm:max-w-lg"
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef?.current;
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        {/* The list and its inline restore confirm live inside
            `DialogContent`: Radix unmounts it on close, so each open
            re-reads the snapshots and starts with no pending confirmation —
            no `open` effect (docs/engineering.md: reset by remount). */}
        <BackupContent />
      </DialogContent>
    </Dialog>
  );
}

function BackupContent({ embedded = false }: { embedded?: boolean }) {
  const { t, tp, lang } = useI18n();
  const hour12 = useHour12();
  const toast = useToast();
  const { boards, importBoards } = useBoard();
  // Server mode has no local board list to replace: "restore" would POST the
  // backup as *new* boards and duplicate everything (TASK-151, C15).
  const serverMode = isApiEnabled();
  const [backups, setBackups] = useState<BackupMeta[] | null>(null);
  const [confirmRestoreId, setConfirmRestoreId] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      setBackups(await listBackups());
    } catch {
      setBackups([]);
    }
  }, []);

  // Re-read on mount — the component remounts on every dialog open, so the
  // restored/deleted entries always render accurately.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRestore = async (id: number) => {
    if (serverMode) {
      toast.error(t("data.restoreServerMode"));
      return;
    }
    try {
      const restored = await loadBackup(id);
      if (!restored) {
        toast.error(t("data.restoreFailed"));
        return;
      }
      // Safety net: snapshot the current state before it is overwritten.
      await createBackup(boards);
      importBoards(restored);
      await refresh();
      toast.success(t("data.restoreSuccess"));
    } catch {
      toast.error(t("data.restoreFailed"));
    }
  };

  const handleDelete = async (id: number) => {
    try {
      await deleteBackup(id);
      await refresh();
    } catch {
      toast.error(t("data.backupFailed"));
    }
  };

  const summary =
    backups !== null && backups.length > 0
      ? tp("data.backupCount", backups.length)
      : t("data.backupEmpty");

  return (
    <>
      {embedded ? (
        <p className="text-ui-body text-muted-foreground">{summary}</p>
      ) : (
        <DialogHeader>
          <DialogTitle>{t("data.backupTitle")}</DialogTitle>
          <DialogDescription>{summary}</DialogDescription>
        </DialogHeader>
      )}

      <div
        className={
          embedded ? "min-h-0" : "-mx-6 min-h-0 flex-1 overflow-y-auto px-6"
        }
        data-testid="backup-list"
        aria-busy={backups === null}
      >
        {backups === null ? (
          <SkeletonRegion
            label={t("common.loading")}
            testId="backup-list-skeleton"
          >
            <div className="space-y-1.5 py-1" aria-hidden="true">
              {Array.from({ length: 3 }, (_, index) => (
                <div
                  key={index}
                  className="flex h-9 items-center gap-2 rounded-lg border border-border/60 px-2.5"
                >
                  <Skeleton width={120} height={12} />
                  <Skeleton width={60} height={10} />
                  <Skeleton width={48} height={24} className="ml-auto" />
                </div>
              ))}
            </div>
          </SkeletonRegion>
        ) : backups.length === 0 ? (
          <p className="py-8 text-center text-ui-body text-muted-foreground">
            {t("data.backupEmpty")}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {backups.map((backup) => {
              const confirming = confirmRestoreId === backup.id;
              return (
                <li
                  key={backup.id}
                  data-testid="backup-row"
                  className="flex items-center gap-1 rounded-lg border border-border/60 px-2.5 py-2"
                >
                  {confirming ? (
                    <>
                      <span className="flex-1 text-ui-body">
                        {t("data.restoreConfirm")}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-danger hover:bg-danger/10"
                        aria-label={t("data.restoreConfirmYes")}
                        onClick={() => {
                          setConfirmRestoreId(null);
                          void handleRestore(backup.id);
                        }}
                      >
                        <Check className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-muted-foreground hover:bg-hover"
                        aria-label={t("data.restoreConfirmCancel")}
                        onClick={() => setConfirmRestoreId(null)}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </>
                  ) : (
                    <>
                      <span
                        className="flex-1 truncate text-ui-body text-foreground/90"
                        title={formatDate(backup.createdAt, lang, hour12)}
                      >
                        {formatBackupTimestamp(
                          new Date(backup.createdAt).getTime(),
                          Date.now(),
                          lang,
                          hour12,
                        )}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-muted-foreground hover:text-foreground"
                        aria-label={t("data.restore")}
                        title={
                          serverMode ? t("data.restoreServerMode") : undefined
                        }
                        disabled={serverMode}
                        onClick={() => setConfirmRestoreId(backup.id)}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-muted-foreground hover:text-destructive"
                        aria-label={t("data.deleteBackup")}
                        onClick={() => void handleDelete(backup.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}

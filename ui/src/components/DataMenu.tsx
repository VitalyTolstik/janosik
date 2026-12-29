import { useRef, useState, type RefObject } from "react";
import {
  Archive,
  Download,
  FileDown,
  HardDrive,
  HardDriveDownload,
  Undo2,
  Upload,
  Workflow,
} from "lucide-react";

import { ArchiveDialog } from "@/components/board/ArchiveDialog";
import { BackupDialog } from "@/components/board/BackupDialog";
import { RecentlyDeletedDialog } from "@/components/board/RecentlyDeletedDialog";
import { WorkflowRulesDialog } from "@/components/board/WorkflowRulesDialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { useQuotaFeedback } from "@/components/ui/use-quota-feedback";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import { useSlots } from "@/extensions/slots";
import { LazyAnimatedIcon } from "@/components/ui/lazy-animated-icon";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useDataMenu, type DataMenuController } from "@/hooks/use-data-menu";
import { useI18n } from "@/i18n";
import { useBoardActions } from "@/store/BoardContext";
import { localTransport } from "@/utils/transport-readiness";

/**
 * Data & backups actions — export/import the board data as JSON, create a
 * manual backup copy, plus entry points that open the card archive and the
 * automatic backups browser. Export failures and import validation errors
 * surface as toasts. With a server (TASK-29) import goes to
 * `POST /boards/import`; the account itself lives in the header panel
 * (TASK-36.1), not here.
 *
 * H1 splits the stateful controller (`useDataMenu`) from the menu rows: the
 * header's Board menu renders the same rows in a submenu, so the standalone
 * DataMenu and the Board menu can never drift into two implementations.
 */

/** The menu rows. `includeArchive` is false in the Board menu, which lifts
 *  the card archive to a top-level item. */
export function DataMenuItems({
  menu,
  includeArchive = true,
  openAfterMenu = (open) => open(),
}: {
  menu: DataMenuController;
  includeArchive?: boolean;
  openAfterMenu?: (open: () => void) => void;
}) {
  const { t } = useI18n();
  const boardsOnly =
    !localTransport &&
    (menu.menuBoard === undefined ||
      menu.menuRole === undefined ||
      menu.menuRole === "VIEWER");
  return (
    <>
      <DropdownMenuItem
        className="max-lg:h-11"
        data-testid="data-export-board"
        disabled={menu.menuBoard === undefined}
        title={
          menu.menuBoard === undefined
            ? t("data.exportBoardDisabled")
            : undefined
        }
        onClick={() => void menu.handleExportBoard()}
      >
        <FileDown className="h-4 w-4" />
        {t("data.exportBoard")}
      </DropdownMenuItem>
      <DropdownMenuItem
        className="max-lg:h-11"
        onClick={() => void menu.handleExport()}
      >
        <Download className="h-4 w-4" />
        {t("data.export")}
      </DropdownMenuItem>
      <DropdownMenuItem
        className="max-lg:h-11"
        onSelect={() => menu.inputRef.current?.click()}
      >
        <Upload className="h-4 w-4" />
        {t("data.import")}
      </DropdownMenuItem>
      {!menu.serverMode ? (
        <DropdownMenuItem
          className="max-lg:h-11"
          onClick={() => void menu.handleBackupNow()}
        >
          <HardDriveDownload className="h-4 w-4" />
          {t("data.backupNow")}
        </DropdownMenuItem>
      ) : null}
      {includeArchive ? (
        <DropdownMenuItem
          className="max-lg:h-11"
          data-testid="data-archive"
          onSelect={() => openAfterMenu(() => menu.setArchiveOpen(true))}
        >
          <Archive className="h-4 w-4" />
          {menu.archivedCount > 0
            ? `${t("data.archiveTitle")} · ${menu.archivedCount}`
            : t("data.archiveTitle")}
        </DropdownMenuItem>
      ) : null}
      {menu.serverMode && (!localTransport || menu.menuRole !== "VIEWER") ? (
        <DropdownMenuItem
          className="max-lg:h-11"
          data-testid="data-deleted"
          disabled={
            localTransport !== undefined &&
            (menu.menuBoard === undefined || menu.menuRole === undefined)
          }
          title={
            localTransport &&
            (menu.menuBoard === undefined || menu.menuRole === undefined)
              ? t("data.exportBoardDisabled")
              : undefined
          }
          onSelect={() => openAfterMenu(() => menu.setDeletedOpen(true))}
        >
          <Undo2 className="h-4 w-4" />
          {t(boardsOnly ? "deleted.boardsOnly" : "deleted.title")}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        className="max-lg:h-11"
        data-testid="data-workflow-rules"
        onSelect={() => openAfterMenu(() => menu.setRulesOpen(true))}
      >
        <Workflow className="h-4 w-4" />
        {t("workflow.rules")}
      </DropdownMenuItem>
      {!menu.serverMode ? (
        <DropdownMenuItem
          className="max-lg:h-11"
          data-testid="data-backups"
          onClick={() => menu.setBackupsOpen(true)}
        >
          <HardDrive className="h-4 w-4" />
          {menu.backupCount !== null && menu.backupCount > 0
            ? `${t("data.backupTitle")} · ${menu.backupCount}`
            : t("data.backupTitle")}
          {menu.backupCount === null ? (
            <Skeleton
              width={18}
              height={10}
              data-testid="data-backup-count-skeleton"
            />
          ) : null}
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

/** Dialogs and the hidden import input, mounted once per controller. */
export function DataMenuDialogs({
  menu,
  returnFocusRef,
}: {
  menu: DataMenuController;
  returnFocusRef?: RefObject<HTMLElement>;
}) {
  const {
    archiveOpen,
    backupsOpen,
    deletedOpen,
    handleFileChosen,
    inputRef,
    menuBoard,
    menuRole,
    rulesOpen,
    serverMode,
    setArchiveOpen,
    setBackupsOpen,
    setDeletedOpen,
    setRulesOpen,
  } = menu;
  const { t } = useI18n();
  const { refreshBoards } = useBoardActions();
  const onBoardRestored =
    serverMode && !localTransport ? refreshBoards : undefined;
  const deletedContentBoardId =
    menuRole === "ADMIN" || menuRole === "MEMBER" ? menuBoard?.id : undefined;
  const workspace = useOptionalWorkspacePanel();
  const { formatQuotaError } = useSlots();
  const feedback = useQuotaFeedback();
  const [file, setFile] = useState<File>();
  const [pending, setPending] = useState(false);
  const submitRef = useRef<HTMLButtonElement>(null);
  const active = useRef<object | null>(null);

  const closeImport = () => {
    active.current = null;
    setPending(false);
    setFile(undefined);
    feedback.clear();
  };

  const importFile = async (selected: File) => {
    if (active.current) return;
    if (!workspace || !formatQuotaError) {
      await handleFileChosen(selected);
      return;
    }
    // Keep the user's file in this panel only. A refusal never schedules
    // another import, even if the quota changes while the panel is open.
    const attempt = {};
    active.current = attempt;
    setFile(selected);
    setPending(true);
    feedback.clear();
    let refused = false;
    try {
      await handleFileChosen(selected, (quota) => {
        if (active.current === attempt) refused = feedback.report(quota);
      });
    } finally {
      if (active.current === attempt) {
        active.current = null;
        setPending(false);
        if (!refused) setFile(undefined);
      }
    }
  };
  return (
    <>
      <input
        ref={inputRef}
        name="import-file"
        type="file"
        accept="application/json,.json"
        aria-label={t("data.import")}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void importFile(file);
          e.target.value = "";
        }}
      />
      {file && workspace ? (
        <WorkspaceDialog
          open
          onOpenChange={(open) => {
            if (!open) closeImport();
          }}
          returnFocusRef={returnFocusRef}
          title={t("data.import")}
          icon={Upload}
          testId="import-workspace-panel"
          initialFocusRef={submitRef}
          contentClassName="space-y-3"
        >
          <p className="break-all text-ui-body">{file.name}</p>
          {feedback.alert}
          <div className="flex flex-wrap gap-2">
            <Button
              ref={submitRef}
              aria-describedby={feedback.describedBy}
              aria-disabled={pending}
              aria-busy={pending}
              onClick={() => void importFile(file)}
            >
              {t("data.import")}
            </Button>
            <Button variant="outline" disabled={pending} onClick={closeImport}>
              {t("common.cancel")}
            </Button>
          </div>
        </WorkspaceDialog>
      ) : null}
      <ArchiveDialog
        open={archiveOpen}
        onOpenChange={setArchiveOpen}
        boardId={menuBoard?.id}
        returnFocusRef={returnFocusRef}
      />
      <RecentlyDeletedDialog
        open={
          deletedOpen &&
          (deletedContentBoardId !== undefined || onBoardRestored !== undefined)
        }
        onOpenChange={setDeletedOpen}
        boardId={deletedContentBoardId}
        onBoardRestored={onBoardRestored}
        returnFocusRef={returnFocusRef}
      />
      {!serverMode ? (
        <BackupDialog
          open={backupsOpen}
          onOpenChange={setBackupsOpen}
          returnFocusRef={returnFocusRef}
        />
      ) : null}
      <WorkflowRulesDialog
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        returnFocusRef={returnFocusRef}
      />
    </>
  );
}

/** Standalone Data & backups menu (kept for tests and other board shells). */
export function DataMenu() {
  const { t } = useI18n();
  const menu = useDataMenu();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingPanel = useRef<(() => void) | null>(null);

  return (
    <>
      <DropdownMenu onOpenChange={menu.onMenuOpenChange}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                ref={triggerRef}
                variant="ghost"
                size="icon"
                aria-label={t("data.tooltip")}
                className="max-lg:h-11 max-lg:w-11 max-lg:min-w-11"
              >
                {/* Cloud + restore-cycle: the recognizable “backup” symbol
                 * (same as OneDrive/iCloud sync badges). Intentionally static. */}
                <LazyAnimatedIcon name="archive" size={20} />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>{t("data.tooltip")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          className="w-64"
          onCloseAutoFocus={(event) => {
            const open = pendingPanel.current;
            pendingPanel.current = null;
            if (open === null) return;
            event.preventDefault();
            open();
          }}
        >
          <DropdownMenuLabel>{t("data.tooltip")}</DropdownMenuLabel>
          <DataMenuItems
            menu={menu}
            openAfterMenu={(open) => {
              pendingPanel.current = open;
            }}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      <DataMenuDialogs menu={menu} returnFocusRef={triggerRef} />
    </>
  );
}

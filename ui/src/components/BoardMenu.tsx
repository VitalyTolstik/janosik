import { useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import {
  Archive,
  Database,
  HelpCircle,
  Keyboard,
  MoreHorizontal,
  Settings2,
} from "lucide-react";

import { DataMenuDialogs, DataMenuItems } from "@/components/DataMenu";
import { useDataMenu } from "@/hooks/use-data-menu";
import { HelpMenuItems } from "@/components/HelpMenu";
import { ShortcutsTable } from "@/components/ShortcutsDialog";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { useWorkspacePanel } from "@/components/workspace/workspace-panel";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useShortcutsHotkey } from "@/hooks/use-shortcuts-hotkey";
import { useI18n } from "@/i18n";

/**
 * The board's overflow menu (H1): low-frequency admin and recovery actions
 * that used to hold permanent header slots. Board settings, data & backups,
 * help and the card archive live here at every width, so the header can keep
 * only the daily jobs and the card archive is never stranded on a phone.
 *
 * The menu rows reuse the existing DataMenu controller, HelpMenu items and
 * dialogs. Focus returns to this trigger after every dialog; after Settings,
 * `restoreBoardSettingsFocus` resolves this trigger once the item itself has
 * unmounted with the menu.
 */
interface BoardMenuProps {
  onOpenSettings?: () => void;
  openDataRef?: Ref<() => void>;
  filter?: boolean;
  kanban?: boolean;
  canEdit?: boolean;
  selectable?: boolean;
}

export function BoardMenu({
  onOpenSettings,
  openDataRef,
  filter,
  kanban,
  canEdit,
  selectable,
}: BoardMenuProps) {
  const { t } = useI18n();
  const data = useDataMenu();
  // A submenu is 256 px wide and Radix anchors it beside the 240 px root
  // menu. On a phone neither side fits, so it flips left and lands almost
  // entirely outside the viewport (Data/Help were unreadable at 390 px).
  // Below `sm`, render those groups inline in the same menu instead.
  const inlineGroups = useMediaQuery("(max-width: 639px)");
  const [menuOpen, setMenuOpen] = useState(false);
  const [dataOnly, setDataOnly] = useState(false);
  const dataLabelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const shortcutsFromMenu = useRef(false);
  const { openPanel } = useWorkspacePanel();

  const openShortcutsFromMenu = () => {
    shortcutsFromMenu.current = true;
    openPanel("shortcuts", triggerRef.current);
  };

  useShortcutsHotkey(() => {
    const target = document.activeElement;
    openPanel(
      "shortcuts",
      target instanceof HTMLElement && target !== document.body
        ? target
        : triggerRef.current,
    );
  });

  const { onMenuOpenChange } = data;
  useImperativeHandle(
    openDataRef,
    () => () => {
      // Present the existing Data rows directly in the Board menu for this entry.
      setDataOnly(true);
      setMenuOpen(true);
      onMenuOpenChange(true);
    },
    [onMenuOpenChange],
  );

  return (
    <>
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          if (open) setDataOnly(false);
          setMenuOpen(open);
          onMenuOpenChange(open);
        }}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                ref={triggerRef}
                variant="ghost"
                size="icon"
                aria-label={t("board.menu.button")}
                data-testid="board-menu-trigger"
                className="max-lg:h-11 max-lg:w-11 max-lg:min-w-11 lg:h-8 lg:w-8 lg:min-w-8"
              >
                <MoreHorizontal className="h-[18px] w-[18px]" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>{t("board.menu.button")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          className="w-60"
          onCloseAutoFocus={(event) => {
            if (!shortcutsFromMenu.current) return;
            shortcutsFromMenu.current = false;
            event.preventDefault();
          }}
          {...(dataOnly ? { "aria-labelledby": dataLabelId } : {})}
        >
          {!dataOnly && onOpenSettings ? (
            <>
              <DropdownMenuItem
                className="max-lg:h-11"
                data-testid="board-settings-trigger"
                onClick={onOpenSettings}
              >
                <Settings2 className="h-4 w-4" />
                {t("board.settings.button")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}

          {dataOnly || inlineGroups ? (
            <>
              <DropdownMenuLabel
                id={dataLabelId}
                className="text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground"
              >
                {t("data.tooltip")}
              </DropdownMenuLabel>
              <DataMenuItems menu={data} includeArchive={false} />
            </>
          ) : (
            <DropdownMenuSub
              onOpenChange={(open) => {
                if (open) data.onMenuOpenChange(true);
              }}
            >
              <DropdownMenuSubTrigger
                className="max-lg:h-11"
                data-testid="board-menu-data"
              >
                <Database className="h-4 w-4" />
                {t("data.tooltip")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-64">
                <DataMenuItems menu={data} includeArchive={false} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}

          {!dataOnly ? (
            <>
              <DropdownMenuItem
                className="max-lg:h-11"
                data-testid="board-menu-archive"
                onClick={() => data.setArchiveOpen(true)}
              >
                <Archive className="h-4 w-4" />
                {data.archivedCount > 0
                  ? `${t("data.archiveTitle")} · ${data.archivedCount}`
                  : t("data.archiveTitle")}
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              {inlineGroups ? (
                <>
                  <DropdownMenuLabel className="text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground">
                    {t("help.aria")}
                  </DropdownMenuLabel>
                  <HelpMenuItems onShortcuts={openShortcutsFromMenu} />
                </>
              ) : (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    className="max-lg:h-11"
                    data-testid="board-menu-help"
                  >
                    <HelpCircle className="h-4 w-4" />
                    {t("help.aria")}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-56">
                    <HelpMenuItems onShortcuts={openShortcutsFromMenu} />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      <DataMenuDialogs menu={data} returnFocusRef={triggerRef} />
      <WorkspacePanel
        id="shortcuts"
        title={t("shortcuts.title")}
        icon={Keyboard}
      >
        <ShortcutsTable
          filter={filter}
          kanban={kanban}
          canEdit={canEdit}
          selectable={selectable}
        />
      </WorkspacePanel>
    </>
  );
}

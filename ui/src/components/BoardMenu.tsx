import { useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Archive,
  Database,
  HelpCircle,
  Keyboard,
  MoreHorizontal,
  Settings2,
  Share2,
  UserPlus,
  UserRound,
} from "lucide-react";

import { isApiEnabled } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { DataMenuDialogs, DataMenuItems } from "@/components/DataMenu";
import { useDataMenu } from "@/hooks/use-data-menu";
import { useBoardPeople, type PeopleDialog } from "@/hooks/use-board-people";
import { HelpMenuItems } from "@/components/HelpMenu";
import { LazyAnimatedIcon } from "@/components/ui/lazy-animated-icon";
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
import { useBoardActions, useBoardHistory } from "@/store/BoardContext";
import { accountPath } from "@/utils/account-nav";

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
  boardAction?: { label: string; icon: React.ReactNode; open: () => void };
  onOpenSettings?: () => void;
  onOpenSearch?: (opener: HTMLElement | null) => void;
  openDataRef?: Ref<() => void>;
  filter?: boolean;
  kanban?: boolean;
  canEdit?: boolean;
  selectable?: boolean;
}

export function BoardMenu({
  boardAction,
  onOpenSettings,
  onOpenSearch,
  openDataRef,
  filter,
  kanban,
  canEdit,
  selectable,
}: BoardMenuProps) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { undo, redo } = useBoardActions();
  const { canUndo, canRedo } = useBoardHistory();
  const people = useBoardPeople();
  const data = useDataMenu();
  // A submenu is 256 px wide and Radix anchors it beside the 240 px root
  // menu. On a phone neither side fits, so it flips left and lands almost
  // entirely outside the viewport (Data/Help were unreadable at 390 px).
  // Below `sm`, render those groups inline in the same menu instead.
  const isPhone = useMediaQuery("(max-width: 639px)");
  const searchInMenu = useMediaQuery("(width < 721px)");
  const [menuOpen, setMenuOpen] = useState(false);
  const [dataOnly, setDataOnly] = useState(false);
  const dataLabelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const shortcutsFromMenu = useRef(false);
  const searchFromMenu = useRef(false);
  const boardActionFromMenu = useRef<string | null>(null);
  const dataPanelFromMenu = useRef<(() => void) | null>(null);
  const peopleFromMenu = useRef<PeopleDialog | null>(null);
  const { openPanel } = useWorkspacePanel();
  const openDataPanelAfterMenu = (open: () => void) => {
    dataPanelFromMenu.current = open;
  };

  const openShortcutsFromMenu = () => {
    shortcutsFromMenu.current = true;
    openPanel("shortcuts", triggerRef.current);
  };

  // The account trigger is hidden on phones (one-row header); the burger item
  // reuses the dialog's existing `?account=` deep link instead of duplicating
  // its state.
  const openAccount = () => {
    navigate(accountPath(location.pathname, location.search, "profile"));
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
      boardActionFromMenu.current = null;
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
          if (open) {
            boardActionFromMenu.current = null;
            setDataOnly(false);
          }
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
                data-workspace-keep-open=""
                className="max-lg:h-11 max-lg:w-11 max-lg:min-w-11 lg:h-8 lg:w-8 lg:min-w-8"
              >
                {isPhone ? (
                  <LazyAnimatedIcon
                    name="menu"
                    size={18}
                    className="-ml-0.5"
                    open={menuOpen}
                    aria-hidden
                  />
                ) : (
                  <MoreHorizontal className="h-[18px] w-[18px]" aria-hidden />
                )}
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>{t("board.menu.button")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          // The one-row phone header folds undo/redo, People and the account
          // entry into this menu; on a short viewport (a 600 px-tall window,
          // an older SE) the inline rows can outgrow the screen. Cap the menu
          // at the space Radix measured below the trigger and scroll the rest
          // so the last rows stay reachable.
          className="w-60 max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto"
          onCloseAutoFocus={(event) => {
            const openDataPanel = dataPanelFromMenu.current;
            dataPanelFromMenu.current = null;
            if (openDataPanel !== null) {
              event.preventDefault();
              openDataPanel();
              return;
            }
            const actionLocationKey = boardActionFromMenu.current;
            boardActionFromMenu.current = null;
            if (actionLocationKey === location.key && boardAction) {
              // Release the menu focus scope before opening the routed panel.
              event.preventDefault();
              boardAction.open();
              return;
            }
            const peopleDialog = peopleFromMenu.current;
            if (peopleDialog !== null) {
              peopleFromMenu.current = null;
              event.preventDefault();
              people?.openDialog(peopleDialog, triggerRef.current ?? undefined);
              return;
            }
            if (searchFromMenu.current) {
              searchFromMenu.current = false;
              event.preventDefault();
              onOpenSearch?.(triggerRef.current);
              return;
            }
            if (!shortcutsFromMenu.current) return;
            shortcutsFromMenu.current = false;
            event.preventDefault();
          }}
          {...(dataOnly ? { "aria-labelledby": dataLabelId } : {})}
        >
          {searchInMenu && !dataOnly && onOpenSearch ? (
            <DropdownMenuItem
              className="max-lg:h-11"
              data-testid="board-menu-search"
              onSelect={() => {
                searchFromMenu.current = true;
              }}
            >
              <LazyAnimatedIcon name="search" size={16} aria-hidden />
              {t("search.label")}
            </DropdownMenuItem>
          ) : null}
          {boardAction && !dataOnly ? (
            <DropdownMenuItem
              className="min-h-11"
              onSelect={() => {
                boardActionFromMenu.current = location.key;
              }}
            >
              {boardAction.icon}
              {boardAction.label}
            </DropdownMenuItem>
          ) : null}
          {isPhone && !dataOnly ? (
            <>
              {canEdit ? (
                <>
                  <DropdownMenuItem
                    className="max-lg:h-11"
                    data-testid="board-menu-undo"
                    disabled={!canUndo}
                    onClick={undo}
                  >
                    <LazyAnimatedIcon name="arrow-left" size={16} aria-hidden />
                    {t("undo.aria")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="max-lg:h-11"
                    data-testid="board-menu-redo"
                    disabled={!canRedo}
                    onClick={redo}
                  >
                    <LazyAnimatedIcon
                      name="arrow-right"
                      size={16}
                      aria-hidden
                    />
                    {t("redo.aria")}
                  </DropdownMenuItem>
                </>
              ) : null}
              {people?.showMembers || people?.showShare ? (
                <>
                  {people.showMembers ? (
                    <DropdownMenuItem
                      className="max-lg:h-11"
                      data-testid="board-menu-members"
                      onSelect={() => {
                        peopleFromMenu.current = "members";
                      }}
                    >
                      <UserPlus className="h-4 w-4" />
                      {t("board.members.button")}
                    </DropdownMenuItem>
                  ) : null}
                  {people.showShare ? (
                    <DropdownMenuItem
                      className="max-lg:h-11"
                      data-testid="board-menu-share"
                      onSelect={() => {
                        peopleFromMenu.current = "share";
                      }}
                    >
                      <Share2 className="h-4 w-4" />
                      {t("share.button")}
                    </DropdownMenuItem>
                  ) : null}
                </>
              ) : null}
              {canEdit || people?.showMembers || people?.showShare ? (
                <DropdownMenuSeparator />
              ) : null}
            </>
          ) : null}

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

          {dataOnly || isPhone ? (
            <>
              <DropdownMenuLabel
                id={dataLabelId}
                className="text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground"
              >
                {t("data.tooltip")}
              </DropdownMenuLabel>
              <DataMenuItems
                menu={data}
                includeArchive={false}
                openAfterMenu={openDataPanelAfterMenu}
              />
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
                <DataMenuItems
                  menu={data}
                  includeArchive={false}
                  openAfterMenu={openDataPanelAfterMenu}
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}

          {!dataOnly ? (
            <>
              <DropdownMenuItem
                className="max-lg:h-11"
                data-testid="board-menu-archive"
                onSelect={() =>
                  openDataPanelAfterMenu(() => data.setArchiveOpen(true))
                }
              >
                <Archive className="h-4 w-4" />
                {data.archivedCount > 0
                  ? `${t("data.archiveTitle")} · ${data.archivedCount}`
                  : t("data.archiveTitle")}
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              {isPhone ? (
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

          {isPhone && !dataOnly && isApiEnabled() && user !== null ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="max-lg:h-11"
                data-testid="board-menu-account"
                onClick={openAccount}
              >
                <UserRound className="h-4 w-4" />
                {t("account.aria")}
              </DropdownMenuItem>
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

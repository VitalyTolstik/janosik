import { CardReference } from "@/components/board/CardReference";
import { Archive } from "lucide-react";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { useNavigate } from "react-router-dom";
import {
  ArchiveRestore,
  ChevronLeft,
  ChevronRight,
  Search,
  Trash2,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ArchivedBoardNotice } from "@/components/board/ArchivedBoardNotice";
import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Check, X } from "lucide-react";
import { useCardKeyDetail } from "@/hooks/use-card-key-detail";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { routes } from "@/routes";
import { useBoard } from "@/store/BoardContext";
import { LIMITS, type BoardAction, type Card } from "@janosik/shared";
import { createId } from "@/utils/id";
import { localTransport } from "@/utils/transport-readiness";
import { restoreTargetBlockReason } from "@/utils/workflow";

interface ArchiveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * The board in the URL. A `?card=` deep link onto an archived board views
   * that board without making it active, so the archive must read the route
   * board instead of falling back to whatever active board is mounted.
   */
  boardId?: string;
  /** Board menu trigger, so closing returns focus there, not BODY. */
  returnFocusRef?: RefObject<HTMLElement>;
  cardSurface?: "dialog" | "panel";
}

const MIN_PAGE_SIZE = 5;
const MAX_PAGE_SIZE = 25;

function bulkAction(
  kind: "delete" | "restore",
  boardId: string,
  cardId: string,
  columnId?: string,
): BoardAction {
  const at = Date.now();
  return kind === "delete"
    ? { type: "DELETE_CARD", boardId, cardId, at }
    : {
        type: "UNARCHIVE_CARD",
        boardId,
        cardId,
        columnId,
        activityIds: [createId()],
        at,
      };
}

function subscribeToResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function archivePageSize() {
  const rowHeight = window.innerWidth < 640 ? 64 : 41;
  return Math.max(
    MIN_PAGE_SIZE,
    Math.min(MAX_PAGE_SIZE, Math.floor((window.innerHeight - 300) / rowHeight)),
  );
}

/**
 * Board card archive (TASK-18.1): search, restore to a picked column and
 * delete-forever for the viewed board's archived cards. Opened from the
 * data menu — a full dialog keeps the dropdown light even with hundreds
 * of archived cards.
 */
export function ArchiveDialog({
  open,
  onOpenChange,
  boardId,
  returnFocusRef,
  cardSurface,
}: ArchiveDialogProps) {
  const { t } = useI18n();
  const workspace = useOptionalWorkspacePanel();
  if (workspace && cardSurface !== "dialog") {
    return (
      <WorkspaceDialog
        open={open}
        onOpenChange={onOpenChange}
        returnFocusRef={returnFocusRef}
        title={t("archive.title")}
        icon={Archive}
        testId="archive-workspace-panel"
        nested={cardSurface === "panel"}
        contentClassName="flex flex-col gap-3"
      >
        <ArchiveContent
          onOpenChange={onOpenChange}
          boardId={boardId}
          embedded
        />
      </WorkspaceDialog>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="h-[calc(100dvh-2rem)] w-[calc(100vw-1.5rem)] sm:max-w-5xl xl:max-w-6xl"
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef?.current;
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        {/* Search query and the inline delete confirm live inside
            `DialogContent`: Radix unmounts it on close, so every open starts
            clean without an `open` effect (docs/engineering.md: reset by remount). */}
        <ArchiveContent onOpenChange={onOpenChange} boardId={boardId} />
      </DialogContent>
    </Dialog>
  );
}

interface ArchiveContentProps {
  embedded?: boolean;
  onOpenChange: (open: boolean) => void;
  boardId?: string;
}

function ArchiveContent({
  onOpenChange,
  boardId,
  embedded,
}: ArchiveContentProps) {
  const {
    board: activeBoard,
    boards,
    roleOf,
    dispatch,
    readModelPartial,
    retryReadModel,
    archiveBatch,
    startArchiveBatch,
  } = useBoard();
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  const navigate = useNavigate();
  const selectAllId = useId();
  const titleRef = useRef<HTMLHeadingElement & HTMLParagraphElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const rowDeleteOpener = useRef<HTMLLIElement | null>(null);
  const rowDeleteCancel = useRef<HTMLButtonElement>(null);
  const pageSize = useSyncExternalStore(
    subscribeToResize,
    archivePageSize,
    () => 10,
  );
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);

  useLayoutEffect(() => {
    if (confirmDeleteId !== null) {
      rowDeleteCancel.current?.focus();
      return;
    }
    rowDeleteOpener.current
      ?.querySelector<HTMLButtonElement>('[data-testid="archive-delete"]')
      ?.focus();
    rowDeleteOpener.current = null;
  }, [confirmDeleteId]);

  const board =
    boardId === undefined
      ? activeBoard
      : boards.find((entry) => entry.id === boardId);
  useCardKeyDetail(board, query);
  if (!board) return null;

  // The pinned archive may not be the active route board: use the pinned
  // board's role, never the active one (an active ADMIN is not an ADMIN of
  // every board, and vice versa).
  const role = roleOf(board.id);

  const busy = archiveBatch !== null;
  const currentBatch = archiveBatch?.boardId === board.id ? archiveBatch : null;
  const pendingIds = new Set(currentBatch?.cardIds ?? []);
  // The desktop summary lists every archived id in cursor order. Preserve
  // that order for equal timestamps, even for integer-looking object keys.
  const orderedIds = localTransport && board.archivedCardIds;
  const rows = orderedIds
    ? orderedIds.map((id) => board.cards[id])
    : Object.values(board.cards);
  const incomplete = orderedIds && rows.some((card) => card === undefined);
  const archived = rows
    .filter(
      (card): card is Card =>
        card?.archivedAt !== undefined && !pendingIds.has(card.id),
    )
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? archived
        .filter(
          (card) =>
            card.issueKey?.toLowerCase() === needle ||
            card.title.toLowerCase().includes(needle),
        )
        .sort(
          (a, b) =>
            Number(b.issueKey?.toLowerCase() === needle) -
            Number(a.issueKey?.toLowerCase() === needle),
        )
    : archived;
  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const pageCards = visible.slice(
    currentPage * pageSize,
    (currentPage + 1) * pageSize,
  );
  const selected = archived.filter((card) => selectedIds.has(card.id));
  const visibleIds = new Set(visible.map((card) => card.id));
  const hiddenSelectedCount = selected.filter(
    (card) => !visibleIds.has(card.id),
  ).length;
  const allVisibleSelected =
    visible.length > 0 && visible.every((card) => selectedIds.has(card.id));
  // Restoring/deleting is a write: VIEWERs and an archived board's read-only
  // view keep every per-row and bulk action hidden (QA-04). The role is the
  // pinned board's, and every write carries `board.id`, so a dialog that
  // outlives a restore cannot dispatch into the active board.
  const canManage =
    role !== undefined && role !== "VIEWER" && board.archivedAt === undefined;

  const runBulk = (kind: "delete" | "restore", columnId?: string) => {
    if (busy || selected.length === 0) return;
    // The list is newest-archived first, and a restore appends to the target
    // column. Restoring oldest-first keeps the original archive order
    // (`Live, One, Two, Three`) instead of reversing it (QA-07).
    const targets =
      kind === "restore"
        ? [...selected].sort(
            (a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0),
          )
        : selected;
    const actions = targets.map((card) =>
      bulkAction(kind, board.id, card.id, columnId),
    );
    if (startArchiveBatch(board.id, actions)) {
      setSelectedIds(new Set());
    }
  };

  const openCard = (cardId: string) => {
    onOpenChange(false);
    navigate(`${routes.board(board.id)}?card=${encodeURIComponent(cardId)}`);
  };

  return (
    <>
      {embedded ? (
        <p
          className="text-ui-body text-muted-foreground"
          tabIndex={-1}
          ref={titleRef}
        >
          {t("archive.subtitle", {
            board: board.title,
            count: archived.length,
          })}
        </p>
      ) : (
        <DialogHeader>
          <DialogTitle
            ref={titleRef}
            tabIndex={-1}
            className="focus:outline-none"
          >
            {t("archive.title")}
          </DialogTitle>
          <DialogDescription>
            {t("archive.subtitle", {
              board: board.title,
              count: archived.length,
            })}
          </DialogDescription>
        </DialogHeader>
      )}

      {board.archivedAt !== undefined ? (
        <ArchivedBoardNotice
          boardId={board.id}
          onRestored={() =>
            window.requestAnimationFrame(() =>
              (searchRef.current ?? titleRef.current)?.focus(),
            )
          }
        />
      ) : null}

      {incomplete && (
        <div
          role="status"
          className="flex items-center gap-2 text-ui-label text-muted-foreground"
        >
          {t(readModelPartial ? "board.partialRead" : "common.loading")}
          {readModelPartial && (
            <Button size="sm" variant="outline" onClick={retryReadModel}>
              {t("board.retryRead")}
            </Button>
          )}
        </div>
      )}
      {archived.length > 0 || query !== "" ? (
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchRef}
            name="archive-search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(0);
            }}
            placeholder={t("archive.searchPlaceholder")}
            data-testid="archive-search"
            className="h-8 pl-8 text-ui-body"
          />
        </div>
      ) : null}

      {canManage && (archived.length > 0 || busy) && (
        <div className="space-y-2" data-testid="archive-bulk-controls">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <div className="flex min-w-0 items-center gap-1">
                <Checkbox
                  id={selectAllId}
                  checked={
                    allVisibleSelected ||
                    (selected.length > hiddenSelectedCount ? "mixed" : false)
                  }
                  touchTarget
                  disabled={busy || incomplete || visible.length === 0}
                  aria-label={t("archive.selectVisible")}
                  onCheckedChange={(checked) =>
                    setSelectedIds((current) => {
                      const next = new Set(current);
                      for (const card of visible) {
                        if (checked) next.add(card.id);
                        else next.delete(card.id);
                      }
                      return next;
                    })
                  }
                />
                <label
                  htmlFor={selectAllId}
                  className="cursor-pointer text-ui-label text-foreground"
                >
                  {t(needle ? "archive.selectMatching" : "archive.selectAll")}
                </label>
              </div>
              <span className="text-ui-label text-muted-foreground">
                {t("archive.selected", { count: selected.length })}
              </span>
              {selected.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => setSelectedIds(new Set())}
                  className="max-lg:h-11 lg:h-8"
                >
                  {t("archive.clearSelection")}
                </Button>
              )}
            </div>
            <div className="grid min-w-0 max-w-full grid-cols-2 gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || selected.length === 0}
                    className="h-auto min-h-11 max-w-full whitespace-normal py-1 text-left lg:min-h-8"
                  >
                    <ArchiveRestore className="h-4 w-4" />
                    {t("archive.restoreSelected")}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-56">
                  <DropdownMenuLabel>{t("card.restoreTo")}</DropdownMenuLabel>
                  {board.columns.map((column) => {
                    const reason =
                      selected
                        .map((card) =>
                          restoreTargetBlockReason(
                            board,
                            card,
                            column,
                            role,
                            t,
                          ),
                        )
                        .find((value) => value !== null) ??
                      (column.cardIds.length + selected.length >
                      Math.min(
                        column.wipLimit ?? LIMITS.cardsPerColumn,
                        LIMITS.cardsPerColumn,
                      )
                        ? t("archive.restoreCapacity")
                        : null);
                    return (
                      <DropdownMenuItem
                        key={column.id}
                        disabled={reason !== null}
                        title={reason ?? undefined}
                        onSelect={() => void runBulk("restore", column.id)}
                      >
                        <span className="truncate">{column.title}</span>
                        {column.wipLimit !== undefined && (
                          <span className="ml-auto pl-2 text-ui-label tabular-nums text-muted-foreground">
                            {column.cardIds.length}/{column.wipLimit}
                          </span>
                        )}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || selected.length === 0}
                onClick={() => {
                  rowDeleteOpener.current = null;
                  setConfirmDeleteId(null);
                  setConfirmBulkDelete(true);
                }}
                className="h-auto min-h-11 max-w-full whitespace-normal py-1 text-left text-destructive hover:text-destructive lg:min-h-8"
              >
                <Trash2 className="h-4 w-4" />
                {t("archive.deleteSelected")}
              </Button>
            </div>
          </div>
          <ConfirmDialog
            presentation="inline"
            open={confirmBulkDelete}
            onOpenChange={setConfirmBulkDelete}
            title={t("archive.bulkDeleteTitle", { count: selected.length })}
            description={t("archive.bulkDeleteDescription", {
              count: selected.length,
            })}
            confirmLabel={t("archive.deleteSelected")}
            destructive
            onConfirm={() => void runBulk("delete")}
          />
          {currentBatch && (
            <p
              role="status"
              className="px-2.5 text-ui-label text-muted-foreground"
            >
              {t("archive.progress", {
                done: currentBatch.done,
                total: currentBatch.total,
              })}
            </p>
          )}
          {busy && !currentBatch && (
            <p
              role="status"
              className="px-2.5 text-ui-label text-muted-foreground"
            >
              {t("archive.backgroundOtherBoard")}
            </p>
          )}
          {hiddenSelectedCount > 0 && !busy && (
            <p className="px-2.5 text-ui-label text-muted-foreground">
              {t("archive.hiddenSelected", { count: hiddenSelectedCount })}
            </p>
          )}
        </div>
      )}

      <div
        className="-mx-6 min-h-0 flex-1 overflow-y-auto px-6"
        data-testid="archive-list"
      >
        {archived.length === 0 ? (
          <p className="flex h-full items-center justify-center py-8 text-center text-ui-body text-muted-foreground">
            {t(currentBatch ? "archive.backgroundEmpty" : "archive.empty")}
          </p>
        ) : visible.length === 0 ? (
          <p className="flex h-full items-center justify-center py-8 text-center text-ui-body text-muted-foreground">
            {t("archive.noMatches")}
          </p>
        ) : (
          <ul className="divide-y divide-border/60">
            {pageCards.map((card) => {
              const confirming = confirmDeleteId === card.id;
              return (
                <li
                  key={card.id}
                  data-testid="archive-row"
                  className="flex flex-wrap items-center gap-y-2 py-2 transition-colors hover:bg-hover/60"
                >
                  {canManage && (
                    <Checkbox
                      checked={selectedIds.has(card.id)}
                      disabled={busy}
                      aria-label={t("archive.selectCard", {
                        title: card.title,
                      })}
                      onCheckedChange={(checked) =>
                        setSelectedIds((current) => {
                          const next = new Set(current);
                          if (checked) next.add(card.id);
                          else next.delete(card.id);
                          return next;
                        })
                      }
                      touchTarget
                    />
                  )}
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5 px-1">
                    <button
                      type="button"
                      data-testid="archive-row-title"
                      onClick={() => openCard(card.id)}
                      disabled={busy}
                      className="w-full text-left text-ui-body font-medium text-foreground/90 transition-colors hover:text-primary"
                      title={[card.issueKey, card.title]
                        .filter(Boolean)
                        .join(" · ")}
                    >
                      <CardReference
                        title={card.title}
                        issueKey={card.issueKey}
                        titleClassName="line-clamp-2 whitespace-normal wrap-anywhere"
                      />
                    </button>
                    <div className="text-ui-meta text-muted-foreground wrap-anywhere">
                      {t("archive.created", {
                        date: formatDate(card.createdAt, lang, hour12),
                      })}
                      {" · "}
                      {t("archive.archivedAt", {
                        date: formatDate(card.archivedAt ?? 0, lang, hour12),
                      })}
                    </div>
                  </div>
                  {canManage ? (
                    confirming ? (
                      <div
                        className="flex w-full min-w-0 items-center justify-end gap-0.5"
                        onKeyDown={(event) => {
                          if (event.key !== "Escape") return;
                          event.preventDefault();
                          event.stopPropagation();
                          setConfirmDeleteId(null);
                        }}
                      >
                        <span className="min-w-0 whitespace-normal break-words text-right text-ui-label leading-tight text-muted-foreground">
                          {t("archive.deleteConfirm")}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-11 w-11 shrink-0 text-success hover:text-success lg:h-6 lg:w-6"
                          aria-label={t("archive.deleteConfirmYes")}
                          disabled={busy}
                          onClick={() => {
                            rowDeleteOpener.current = null;
                            const nextFocus =
                              archived.length > 1 || query !== ""
                                ? searchRef.current
                                : titleRef.current;
                            nextFocus?.focus({ preventScroll: true });
                            setConfirmDeleteId(null);
                            void dispatch(
                              bulkAction("delete", board.id, card.id),
                            );
                          }}
                        >
                          <Check className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          ref={rowDeleteCancel}
                          variant="ghost"
                          size="icon"
                          className="h-11 w-11 shrink-0 text-muted-foreground lg:h-6 lg:w-6"
                          aria-label={t("archive.deleteConfirmCancel")}
                          disabled={busy}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ) : (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-11 w-11 shrink-0 text-muted-foreground hover:text-foreground lg:h-6 lg:w-6"
                              aria-label={t("card.unarchive")}
                              data-testid="archive-restore"
                              disabled={busy}
                            >
                              <ArchiveRestore className="h-3.5 w-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-44">
                            <DropdownMenuLabel>
                              {t("card.restoreTo")}
                            </DropdownMenuLabel>
                            {board.columns.map((column) => {
                              const reason = restoreTargetBlockReason(
                                board,
                                card,
                                column,
                                role,
                                t,
                              );
                              return (
                                <DropdownMenuItem
                                  key={column.id}
                                  disabled={reason !== null}
                                  title={reason ?? undefined}
                                  onSelect={() =>
                                    void dispatch(
                                      bulkAction(
                                        "restore",
                                        board.id,
                                        card.id,
                                        column.id,
                                      ),
                                    )
                                  }
                                >
                                  <span className="truncate">
                                    {column.title}
                                  </span>
                                  {column.wipLimit !== undefined && (
                                    <span className="ml-auto pl-2 text-ui-label tabular-nums text-muted-foreground">
                                      {column.cardIds.length}/{column.wipLimit}
                                    </span>
                                  )}
                                </DropdownMenuItem>
                              );
                            })}
                          </DropdownMenuContent>
                        </DropdownMenu>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-11 w-11 shrink-0 text-muted-foreground hover:text-destructive lg:h-6 lg:w-6"
                          aria-label={t("archive.delete")}
                          data-testid="archive-delete"
                          disabled={busy}
                          onClick={(event) => {
                            rowDeleteOpener.current =
                              event.currentTarget.closest("li");
                            setConfirmBulkDelete(false);
                            setConfirmDeleteId(card.id);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {canManage ? (
        <p
          data-testid="archive-undo-hint"
          className="text-ui-label text-muted-foreground"
        >
          {t("archive.restoreUndoHint")}
        </p>
      ) : null}
      {visible.length > pageSize && (
        <div
          className="flex items-center justify-between gap-3 border-t pt-3"
          data-testid="archive-pagination"
        >
          <span className="text-ui-label text-muted-foreground">
            {t("archive.page", { page: currentPage + 1, total: pageCount })}
          </span>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon"
              className="max-lg:h-11 max-lg:w-11 lg:h-8 lg:w-8"
              aria-label={t("archive.previousPage")}
              disabled={busy || currentPage === 0}
              onClick={() => setPage(currentPage - 1)}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="max-lg:h-11 max-lg:w-11 lg:h-8 lg:w-8"
              aria-label={t("archive.nextPage")}
              disabled={busy || currentPage >= pageCount - 1}
              onClick={() => setPage(currentPage + 1)}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

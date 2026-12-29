import { localTransport } from "@/utils/transport-readiness";
import { CardReference } from "@/components/board/CardReference";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlignLeft,
  Archive,
  Check,
  ListChecks,
  MessageSquare,
  MoreHorizontal,
  Plus,
  Settings2,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";

import { EpicChip, type CardEpicChip } from "@/components/board/EpicChip";
import { EPIC_THEME } from "@/components/board/epic-theme";
import { collectBacklogEpics } from "@/utils/backlog-rows";
import { CardContextMenu } from "@/components/board/CardContextMenu";
import {
  OPTIONAL_COLUMNS,
  SortHeader,
  checklistProgress,
  compareTableRows,
  readStoredColumns,
  writeStoredColumns,
  type OptionalColumn,
  type SortKey,
  type SortState,
} from "@/components/board/table-parts";
import { DueBadge } from "@/components/board/DueBadge";
import { cardHasDescription } from "@/store/read-model";
import { PriorityBadge } from "@/components/board/PriorityBadge";
import { ComposerLabelPicker } from "@/components/board/ComposerLabelPicker";
import { LabelPicker } from "@/components/board/LabelPicker";
import { DueDatePickerContent } from "@/components/board/CardDueDate";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { UserAvatar } from "@/components/ui/user-avatar";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useToast } from "@/components/Toast";
import { formatDateOnly, useI18n } from "@/i18n";
import { useCardLabels } from "@/hooks/use-card-labels";
import { useComposerLabels } from "@/hooks/use-composer-labels";
import { useTouchDrag } from "@/hooks/use-touch-drag";
import {
  cardHref,
  openCardInNewTab,
  shouldLeaveToBrowser,
} from "@/utils/card-nav";
import {
  useBoardMember,
  useBoardMembersList,
  useEntityAttribution,
} from "@/store/board-live";
import { userAvatarVar, userLabel } from "@/utils/avatar";
import { isColumnFull } from "@janosik/shared";
import { cn } from "@/lib/utils";
import { createId } from "@/utils/id";
import {
  useBoard,
  useBoardAccess,
  type CardSubmission,
} from "@/store/BoardContext";
import { useCardSelection } from "@/store/board-selection";
import {
  LABEL_COLOR_CHIP,
  type BoardRole,
  type BoardWorkflow,
  type Card,
  type Column,
  type Label,
  type LabelColor,
  LIMITS,
} from "@janosik/shared";
import { boardMoveBlockReason, moveTargetBlockReason } from "@/utils/workflow";

/** Stable empty list, so the label resolver survives a board-less render. */
const NO_LABELS: Label[] = [];

/**
 * Row windowing (TASK-139). The full 2400-card table mounted ~49k DOM nodes,
 * ~510 MB heap and blocked the main thread for ~1.9 s; below the threshold a
 * table renders whole (tests, small boards) and drops none of the inline
 * editors into a virtual window.
 */
const VIRTUALIZE_TABLE_FROM = 60;
/** Estimated row height (py-2 + 20px line + border); refined by measurement. */
const TABLE_ROW_ESTIMATE = 37;
/** The sticky-less `<thead>` occupies this much of the scroll offset. */
const TABLE_HEADER_OFFSET = 37;

interface TableViewProps {
  /** Per-column card ids with a filter applied — overrides the stored
   *  order while the filter is active. */
  filteredCardIds?: Record<string, string[]>;
  /** True while a board filter is active (chooses the empty-state text). */
  isFiltering?: boolean;
  /** Server comment/attachment lookup still pending for the current query. */
  filterPending?: boolean;
  /** Search query highlighted inside titles. */
  highlight?: string;
  /** Fired on a row click — opens the card detail dialog. */
  onCardClick: (cardId: string) => void;
  /** VIEWER mode (TASK-35): inline editors and destructive actions off. */
  readOnly?: boolean;
  /**
   * Publishes the ids in the table's current visual order (sort + filter),
   * so bulk Shift ranges and select-all target the rows the user sees, not
   * the underlying board order.
   */
  onVisibleOrderChange?: (cardIds: readonly string[]) => void;
}

/**
 * Table view (TASK-14.1) — a working surface, not just a projection:
 * sortable headers (asc → desc → board order), inline editing of the
 * due date / column / labels / title through the same undoable actions
 * the board uses (WIP limits respected, with the drag toast), a "+ card"
 * composer and show/hide column settings. The active filter applies
 * exactly as on the board.
 */
export function TableView({
  filteredCardIds,
  isFiltering = false,
  filterPending = false,
  highlight,
  onCardClick,
  readOnly = false,
  onVisibleOrderChange,
}: TableViewProps) {
  const {
    board,
    addCard,
    updateCard,
    moveCard,
    archiveCard,
    duplicateCard,
    toggleCardLabel,
    addLabel,
    renameLabel,
    setLabelColor,
    deleteLabel,
  } = useBoard();
  const { role } = useBoardAccess();
  const selection = useCardSelection();
  const { t, lang } = useI18n();
  const toast = useToast();
  const labelsOf = useCardLabels(board?.labels ?? NO_LABELS);
  // The member directory powers the assignee column (name resolution for
  // sorting) — one subscription for the whole table (TASK-49).
  const members = useBoardMembersList(board?.id);
  const assigneeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      map.set(
        member.userId,
        userLabel(member.displayName, member.email).toLowerCase(),
      );
    }
    return map;
  }, [members]);

  const epics = useMemo(
    () => (board?.epics?.length ? collectBacklogEpics(board) : undefined),
    [board],
  );
  const [sort, setSort] = useState<SortState | null>(null);
  const [visibleColumns, setVisibleColumns] =
    useState<OptionalColumn[]>(readStoredColumns);
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  // Row archive uses the same two-step confirm as the board card (✓ / ✗).
  const [archiveConfirmId, setArchiveConfirmId] = useState<string | null>(null);
  // The "+ card" popover is controlled so the composer's Cancel can close it.
  const [addOpen, setAddOpen] = useState(false);

  // The row callbacks must keep their identity, otherwise `memo` on
  // TableRow never holds (TASK-21.4.1) — so they read the current board
  // from a ref instead of closing over it.
  const boardRef = useRef(board);
  useEffect(() => {
    boardRef.current = board;
  }, [board]);

  const submitTitleEdit = useCallback(
    (cardId: string, title: string) => {
      const trimmed = title.trim();
      setEditingTitleId(null);
      if (trimmed && trimmed !== boardRef.current?.cards[cardId]?.title) {
        updateCard(cardId, { title: trimmed });
      }
    },
    [updateCard],
  );

  const cancelTitleEdit = useCallback(() => setEditingTitleId(null), []);

  const handleCreateLabel = useCallback(
    (cardId: string, name: string, color: LabelColor) => {
      const label = { id: createId(), name, color };
      addLabel(label);
      toggleCardLabel(cardId, label.id);
    },
    [addLabel, toggleCardLabel],
  );

  const moveToColumn = useCallback(
    (cardId: string, fromColumnId: string, toColumnId: string) => {
      if (toColumnId === fromColumnId) return;
      const board = boardRef.current;
      const target = board?.columns.find((col) => col.id === toColumnId);
      if (!board || !target) return;
      // Workflow and WIP are the same pre-check the board drag uses; the
      // reducer would silently no-op a forbidden move, so the table must
      // explain the refusal itself.
      const reason = boardMoveBlockReason(board, cardId, target, role, t);
      if (reason !== null) {
        toast.error(reason);
        return;
      }
      moveCard(cardId, fromColumnId, toColumnId, target.cardIds.length);
    },
    [moveCard, t, toast, role],
  );

  /** Duplicate action shared by the row's explicit menu. */
  const duplicateFromMenu = useCallback(
    (cardId: string) => {
      const card = boardRef.current?.cards[cardId];
      if (!card) return;
      duplicateCard(cardId, t("card.duplicateTitle", { title: card.title }));
    },
    [duplicateCard, t],
  );

  // The sorted view is a visual projection, so dropping a row between two
  // visually adjacent rows would commit a position from the underlying order.
  // Cross-column drops stay available; same-column reordering waits for the
  // board order (no sort).
  const sortRef = useRef(sort);
  useEffect(() => {
    sortRef.current = sort;
  }, [sort]);

  /**
   * Touch row move (TASK-31). A long press lifts a row; releasing it over
   * another row moves the card into that row's column (workflow and WIP are
   * checked exactly like the column menu). Same-column drops only reorder in
   * board order, where the target index is meaningful.
   */
  const handleTouchRowDrop = useCallback(
    (cardId: string, targetCardId: string) => {
      if (readOnly || cardId === targetCardId) return;
      const board = boardRef.current;
      if (!board) return;
      const fromColumn = board.columns.find((column) =>
        column.cardIds.includes(cardId),
      );
      const targetColumn = board.columns.find((column) =>
        column.cardIds.includes(targetCardId),
      );
      if (!fromColumn || !targetColumn || !board.cards[targetCardId]) return;

      if (fromColumn.id === targetColumn.id) {
        if (sortRef.current !== null) {
          toast.info(t("view.table.sortBlocksReorder"));
          return;
        }
        const toIndex = targetColumn.cardIds.indexOf(targetCardId);
        if (toIndex !== -1) {
          moveCard(cardId, fromColumn.id, targetColumn.id, toIndex);
        }
        return;
      }

      const reason = boardMoveBlockReason(board, cardId, targetColumn, role, t);
      if (reason !== null) {
        toast.error(reason);
        return;
      }
      const toIndex = targetColumn.cardIds.indexOf(targetCardId);
      moveCard(
        cardId,
        fromColumn.id,
        targetColumn.id,
        toIndex === -1 ? targetColumn.cardIds.length : toIndex,
      );
    },
    [moveCard, readOnly, role, t, toast],
  );

  const touchDrag = useTouchDrag({
    targetSelector: '[data-testid="table-row"][data-table-row-card-id]',
    targetKeyAttribute: "data-table-row-card-id",
    ignoreSelector:
      'button, a, input, textarea, select, [contenteditable="true"], [role="menu"], [role="menuitem"]',
    disabled: readOnly,
    onDrop: handleTouchRowDrop,
  });

  // Persist the column choice next to the view/scale choices.
  useEffect(() => {
    writeStoredColumns(visibleColumns);
  }, [visibleColumns]);

  // TASK-117: rebuilding the rows/sort on every keystroke was O(n log n) per
  // render; memoize both so a card edit does not recompute the whole table.
  const rows = useMemo(() => {
    if (!board) return [];
    return board.columns.flatMap((column) => {
      const ids = filteredCardIds?.[column.id] ?? column.cardIds;
      return ids
        .map((id) => board.cards[id])
        .filter((card) => card !== undefined)
        .map((card) => ({ card, column }));
    });
  }, [board, filteredCardIds]);

  // Sort a copy — the stored board order is never touched (visual only).
  const sortedRows = useMemo(() => {
    if (!board || !sort) return rows;
    const columnIndex = new Map(
      board.columns.map((col, index) => [col.id, index]),
    );
    const cmp = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
      compareTableRows(
        a,
        b,
        sort,
        columnIndex,
        (userId) => assigneeNameById.get(userId) ?? "",
        lang,
        (epicId) => epics?.get(epicId)?.epic.title,
      );
    return [...rows].sort(cmp);
  }, [board, rows, sort, lang, assigneeNameById, epics]);

  // The selection provider lives above the view (BoardSection) and cannot
  // see this visual sort; publish the row order whenever it changes. The key
  // keeps a title edit from re-publishing an identical order.
  const visibleOrderKey = sortedRows.map((row) => row.card.id).join("\u0000");
  const publishedOrderRef = useRef("");
  useEffect(() => {
    if (publishedOrderRef.current === visibleOrderKey) return;
    publishedOrderRef.current = visibleOrderKey;
    onVisibleOrderChange?.(
      visibleOrderKey === "" ? [] : visibleOrderKey.split("\u0000"),
    );
  }, [onVisibleOrderChange, visibleOrderKey]);

  // Row virtualizer (TASK-139): every row is a real <tr>, so the window keeps
  // the table's own column layout and only mounts the rows around the
  // viewport. Spacer rows preserve the scroll height; measured rows refine
  // the estimate for the variable-height label cell.
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const rowVirtualizer = useVirtualizer({
    count: sortedRows.length,
    getScrollElement: () => tableScrollRef.current,
    estimateSize: () => TABLE_ROW_ESTIMATE,
    overscan: 12,
    getItemKey: (index) => sortedRows[index]?.card.id ?? index,
    scrollMargin: TABLE_HEADER_OFFSET,
    initialRect: { width: 0, height: 600 },
  });
  const virtualizeRows = sortedRows.length > VIRTUALIZE_TABLE_FROM;
  const virtualRows = virtualizeRows ? rowVirtualizer.getVirtualItems() : [];
  // Pin the touch-drag source inside the rendered range. Without it the
  // window unmounts the source as auto-scroll moves it away, and Chrome
  // cancels the pointer with the row.
  const activeSourceIndex = touchDrag.activePayload
    ? sortedRows.findIndex((row) => row.card.id === touchDrag.activePayload)
    : -1;
  const firstVirtualIndex = virtualRows[0]?.index ?? 0;
  const lastVirtualIndex = virtualRows[virtualRows.length - 1]?.index ?? -1;
  const renderStart =
    activeSourceIndex >= 0
      ? Math.min(firstVirtualIndex, activeSourceIndex)
      : firstVirtualIndex;
  const renderEnd =
    activeSourceIndex >= 0
      ? Math.max(lastVirtualIndex, activeSourceIndex)
      : lastVirtualIndex;
  const renderedVirtualRows = virtualizeRows
    ? sortedRows.slice(renderStart, renderEnd + 1).map((row, offset) => ({
        index: renderStart + offset,
        row,
      }))
    : [];
  const topSpacer = renderedVirtualRows.length
    ? (rowVirtualizer.measurementsCache[renderStart]?.start ??
        renderStart * TABLE_ROW_ESTIMATE) - TABLE_HEADER_OFFSET
    : 0;
  const bottomSpacer = renderedVirtualRows.length
    ? rowVirtualizer.getTotalSize() -
      (rowVirtualizer.measurementsCache[renderEnd]?.end ??
        (renderEnd + 1) * TABLE_ROW_ESTIMATE) +
      TABLE_HEADER_OFFSET
    : 0;

  const renderRow = (
    { card, column }: (typeof sortedRows)[number],
    rowIndex?: number,
    measureRef?: (node: HTMLTableRowElement | null) => void,
  ) => (
    <TableRow
      key={card.id}
      card={card}
      epicChip={
        card.epicId === undefined ? undefined : epics?.get(card.epicId)?.chip
      }
      boardId={board?.id}
      cardLabels={labelsOf(card.labelIds)}
      columnId={column.id}
      columnTitle={column.title}
      columns={board?.columns ?? []}
      labels={board?.labels ?? NO_LABELS}
      workflow={board?.workflow}
      role={role}
      visibleColumns={visibleColumns}
      highlight={highlight}
      readOnly={readOnly}
      isEditingTitle={editingTitleId === card.id}
      isArchiveConfirm={archiveConfirmId === card.id}
      selected={selection.selectedSet.has(card.id)}
      selectionMode={selection.enabled && selection.mode}
      onToggleSelect={selection.enabled ? selection.toggle : undefined}
      onOpen={onCardClick}
      onStartTitleEdit={setEditingTitleId}
      onSubmitTitle={submitTitleEdit}
      onCancelTitle={cancelTitleEdit}
      onArchiveConfirm={setArchiveConfirmId}
      onArchive={archiveCard}
      onDuplicate={duplicateFromMenu}
      onMoveToColumn={moveToColumn}
      onToggleLabel={toggleCardLabel}
      onCreateLabel={handleCreateLabel}
      onRenameLabel={renameLabel}
      onRecolorLabel={setLabelColor}
      onDeleteLabel={deleteLabel}
      onTouchDragStart={readOnly ? undefined : touchDrag.onPointerDown}
      onTouchStart={readOnly ? undefined : touchDrag.onTouchStart}
      isTouchDragging={touchDrag.activePayload === card.id}
      isTouchOver={touchDrag.overKey === card.id}
      rowIndex={rowIndex}
      measureRef={measureRef}
    />
  );

  if (!board) return null;

  const cycleSort = (key: SortKey) => {
    setSort((prev) => {
      if (prev?.key !== key) return { key, dir: 1 };
      if (prev.dir === 1) return { key, dir: -1 };
      return null; // third click resets to the board order
    });
  };

  const optionalCount = visibleColumns.length;
  const showEpic = visibleColumns.includes("epic");

  // The toolbar "+ Card" is dead weight when every column is full —
  // the popover would only show disabled choices.
  const anyColumnWithRoom = board.columns.some((col) => !isColumnFull(col));

  return (
    <div className="flex flex-1 flex-col overflow-hidden rounded-xl border border-border/60 bg-card/60 backdrop-blur-sm">
      {/* Toolbar: + card composer and the column settings (TASK-14.1 item 10/11). */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-2 py-2 sm:px-3">
        {readOnly ? null : (
          <Popover open={addOpen} onOpenChange={setAddOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 border-dashed border-primary/40 bg-primary/10 px-2 text-ui-label font-medium text-(--tab-text) hover:bg-primary/20 hover:text-(--tab-text)"
                data-testid="table-add-card"
                aria-label={t("composer.addLabel")}
                disabled={!anyColumnWithRoom}
                title={anyColumnWithRoom ? undefined : t("limits.columnsFull")}
              >
                <Plus className="h-3.5 w-3.5" />
                <span aria-hidden="true">{t("composer.addShort")}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-2">
              <TableCardComposer
                columns={board.columns.map((col) => ({
                  id: col.id,
                  title: col.title,
                  full: isColumnFull(col),
                  count: col.cardIds.length,
                  wipLimit: col.wipLimit,
                }))}
                labels={board.labels}
                onSubmit={(columnId, title, labelIds) =>
                  addCard(columnId, title, labelIds)
                }
                onCancel={() => setAddOpen(false)}
              />
            </PopoverContent>
          </Popover>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-7 gap-1 px-2 text-ui-label max-lg:h-11 max-lg:min-w-11 sm:hidden md:inline-flex"
              aria-label={t("view.table.columnsSettings")}
              data-testid="table-columns-settings"
            >
              <Settings2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {t("view.table.columnsSettings")}
              </span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>
              {t("view.table.columnsSettings")}
            </DropdownMenuLabel>
            {OPTIONAL_COLUMNS.map((column) => (
              <DropdownMenuCheckboxItem
                key={column}
                className={cn(
                  "max-lg:min-h-11",
                  column === "priority" && "hidden md:flex",
                  column !== "epic" &&
                    column !== "priority" &&
                    "hidden lg:flex",
                )}
                checked={visibleColumns.includes(column)}
                onCheckedChange={() =>
                  setVisibleColumns((prev) =>
                    prev.includes(column)
                      ? prev.filter((c) => c !== column)
                      : [...prev, column],
                  )
                }
                onSelect={(event) => event.preventDefault()}
              >
                {t(`view.table.${column}`)}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div
        ref={tableScrollRef}
        data-testid="table-scroll"
        data-workspace-scroll="table"
        className="flex-1 overflow-x-auto overflow-y-auto overscroll-contain"
      >
        <table
          className="w-full table-fixed border-collapse text-ui-body"
          style={EPIC_THEME}
        >
          <thead>
            <tr className="border-b border-border/60">
              <SortHeader
                label={t("view.table.title")}
                sortKey="title"
                sort={sort}
                onCycle={cycleSort}
                className="w-[57%] sm:w-44 lg:w-72"
              />
              <SortHeader
                label={t("view.table.column")}
                sortKey="column"
                sort={sort}
                onCycle={cycleSort}
                className={cn(
                  showEpic ? "w-[16%]" : "w-[24%]",
                  "max-sm:px-2 sm:w-24 lg:w-40",
                )}
              />
              <SortHeader
                label={t("dueDate.label")}
                sortKey="due"
                sort={sort}
                onCycle={cycleSort}
                className={cn(
                  showEpic ? "w-[14%]" : "w-[19%]",
                  "max-sm:px-2 sm:w-24 lg:w-48",
                )}
              />
              <th
                scope="col"
                className="hidden w-32 px-3 py-2 text-left text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground sm:table-cell lg:w-44"
              >
                {t("view.table.labels")}
              </th>
              {visibleColumns.includes("priority") ? (
                <SortHeader
                  label={t("view.table.priority")}
                  sortKey="priority"
                  sort={sort}
                  onCycle={cycleSort}
                  className="hidden w-28 md:table-cell"
                />
              ) : null}
              {visibleColumns.includes("assignee") ? (
                <SortHeader
                  label={t("view.table.assignee")}
                  sortKey="assignee"
                  sort={sort}
                  onCycle={cycleSort}
                  className="hidden w-28 md:table-cell lg:w-36"
                />
              ) : null}
              {showEpic ? (
                <SortHeader
                  label={t("view.table.epic")}
                  sortKey="epic"
                  sort={sort}
                  onCycle={cycleSort}
                  className="w-[13%] max-sm:px-2 sm:w-28 lg:w-44"
                />
              ) : null}
              {visibleColumns.includes("checklists") ? (
                <th
                  scope="col"
                  className="hidden w-24 px-3 py-2 text-left text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground lg:table-cell"
                >
                  {t("view.table.checklists")}
                </th>
              ) : null}
              {visibleColumns.includes("description") ? (
                <th
                  scope="col"
                  className="hidden w-16 px-3 py-2 text-left text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground lg:table-cell"
                >
                  {t("view.table.description")}
                </th>
              ) : null}
              {visibleColumns.includes("createdAt") ? (
                <SortHeader
                  label={t("view.table.createdAt")}
                  sortKey="createdAt"
                  sort={sort}
                  onCycle={cycleSort}
                  className="hidden w-28 lg:table-cell"
                />
              ) : null}
              {visibleColumns.includes("updatedAt") ? (
                <th
                  scope="col"
                  className="hidden w-28 px-3 py-2 text-left text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground lg:table-cell"
                >
                  {t("view.table.updatedAt")}
                </th>
              ) : null}
              {visibleColumns.includes("activity") ? (
                <th
                  scope="col"
                  className="hidden w-20 px-3 py-2 text-left text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground lg:table-cell"
                >
                  {t("view.table.activity")}
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {virtualizeRows ? (
              <>
                {topSpacer > 0 ? (
                  <tr aria-hidden>
                    <td
                      colSpan={4 + optionalCount}
                      style={{ height: topSpacer, padding: 0, border: 0 }}
                    />
                  </tr>
                ) : null}
                {renderedVirtualRows.map((virtualRow) => {
                  return renderRow(
                    virtualRow.row,
                    virtualRow.index,
                    rowVirtualizer.measureElement,
                  );
                })}
                {bottomSpacer > 0 ? (
                  <tr aria-hidden>
                    <td
                      colSpan={4 + optionalCount}
                      style={{ height: bottomSpacer, padding: 0, border: 0 }}
                    />
                  </tr>
                ) : null}
              </>
            ) : sortedRows.length === 0 ? (
              <tr>
                <td
                  colSpan={4 + optionalCount}
                  className="px-3 py-8 text-center text-muted-foreground"
                >
                  {isFiltering && filterPending
                    ? t("filter.searchingServer")
                    : isFiltering
                      ? t("filter.noMatch")
                      : t("view.table.empty")}
                </td>
              </tr>
            ) : (
              sortedRows.map((row) => renderRow(row))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface TableRowProps {
  card: Card;
  epicChip?: CardEpicChip;
  /** The board id — resolves the assignee cell's member (TASK-49). */
  boardId: string | undefined;
  /** Resolved labels of this card (stable — see `useCardLabels`). */
  cardLabels: Label[];
  columnId: string;
  columnTitle: string;
  /** Every column, for the "move to" menu. */
  columns: Column[];
  /** Every board label, for the picker. */
  labels: Label[];
  /** Optional workflow config — drives the column move menu. */
  workflow?: BoardWorkflow;
  /** Caller role — role-restricted transitions are disabled with a reason. */
  role?: BoardRole;
  visibleColumns: OptionalColumn[];
  highlight?: string;
  /** VIEWER mode (TASK-35): no inline editors, no archive, no move menu. */
  readOnly?: boolean;
  isEditingTitle: boolean;
  isArchiveConfirm: boolean;
  /** True while the row is part of a bulk selection. */
  selected?: boolean;
  /** Checkbox mode: a plain row click toggles the selection. */
  selectionMode?: boolean;
  /** Toggles this row in the bulk selection (shift extends the range). */
  onToggleSelect?: (cardId: string, shiftKey?: boolean) => void;
  onOpen: (cardId: string) => void;
  onStartTitleEdit: (cardId: string) => void;
  /** Commits the inline editor's own (uncontrolled) value. */
  onSubmitTitle: (cardId: string, title: string) => void;
  onCancelTitle: () => void;
  onArchiveConfirm: (cardId: string | null) => void;
  onArchive: (cardId: string) => void;
  /** Duplicates the card from the row's explicit card menu. */
  onDuplicate: (cardId: string) => void;
  onMoveToColumn: (
    cardId: string,
    fromColumnId: string,
    toColumnId: string,
  ) => void;
  onToggleLabel: (cardId: string, labelId: string) => void;
  onCreateLabel: (cardId: string, name: string, color: LabelColor) => void;
  onRenameLabel: (labelId: string, name: string) => void;
  onRecolorLabel: (labelId: string, color: LabelColor) => void;
  onDeleteLabel: (labelId: string) => void;
  /** Touch long-press starts a row move (TASK-31); absent for VIEWER. */
  onTouchDragStart?: (
    event: ReactPointerEvent<HTMLTableRowElement>,
    cardId: string,
  ) => void;
  /** Suppresses the row's context-menu long press whenever touch drag is on. */
  onTouchStart?: (event: ReactTouchEvent<HTMLTableRowElement>) => void;
  /** This row is the one lifted by the touch drag. */
  isTouchDragging?: boolean;
  /** The touch drag currently hovers this row as its drop target. */
  isTouchOver?: boolean;
  /** TanStack item index — only set for a windowed row. */
  rowIndex?: number;
  /** TanStack row measurement callback — only set for a windowed row. */
  measureRef?: (node: HTMLTableRowElement | null) => void;
}

function TableRowBody({
  card,
  epicChip,
  boardId,
  cardLabels,
  columnId,
  columnTitle,
  columns,
  labels,
  workflow,
  role,
  visibleColumns,
  highlight,
  readOnly = false,
  isEditingTitle,
  isArchiveConfirm,
  selected = false,
  selectionMode = false,
  onToggleSelect,
  onOpen,
  onStartTitleEdit,
  onSubmitTitle,
  onCancelTitle,
  onArchiveConfirm,
  onArchive,
  onDuplicate,
  onMoveToColumn,
  onToggleLabel,
  onCreateLabel,
  onRenameLabel,
  onRecolorLabel,
  onDeleteLabel,
  onTouchDragStart,
  onTouchStart,
  isTouchDragging = false,
  isTouchOver = false,
  rowIndex,
  measureRef,
}: TableRowProps) {
  const { t, lang } = useI18n();
  const showEpic = visibleColumns.includes("epic");
  // Attribution (TASK-36): the transient foreign highlight only — the
  // "who changed it" avatar chip was retired in TASK-49 (owner's call).
  const attribution = useEntityAttribution(card.id);
  const authorMember = useBoardMember(
    attribution?.boardId,
    attribution?.userId,
  );
  const foreignColor = userAvatarVar(
    attribution?.userId ?? "",
    authorMember?.avatarColor,
  );
  // A title click must be able to become a double-click: opening the row
  // dialog on the first click would make the inline title editor unreachable
  // in a real browser (the unit test fired `doubleClick` without the clicks).
  // Only title-cell single clicks wait for the second click; every other cell
  // opens immediately. (TASK-162 review, T-02.)
  const openTimer = useRef<number | null>(null);
  const cancelPendingOpen = () => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  };
  useEffect(
    () => () => {
      if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    },
    [],
  );
  return (
    <CardContextMenu
      cardId={card.id}
      readOnly={readOnly}
      onOpen={onOpen}
      onArchive={onArchive}
      onDuplicate={onDuplicate}
    >
      {({ open: openMenu }) => (
        <tr
          ref={measureRef}
          data-index={rowIndex}
          data-table-row-card-id={card.id}
          onPointerDown={
            onTouchDragStart
              ? (event) => onTouchDragStart(event, card.id)
              : undefined
          }
          onTouchStart={onTouchStart}
          onClick={(event) => {
            // Checkbox mode turns the row into the selection target; Shift
            // extends the range instead of opening a new tab, while Ctrl/Cmd
            // keeps the browser's new-tab gesture.
            if (onToggleSelect && selectionMode) {
              event.preventDefault();
              onToggleSelect(card.id, event.shiftKey);
              return;
            }
            // Ctrl/Cmd/Shift/Alt and non-primary clicks are the browser's
            // "open elsewhere" gestures; the row is a <tr>, so bridge the
            // deep link ourselves instead of opening the dialog in place.
            if (shouldLeaveToBrowser(event)) {
              if (boardId) {
                event.preventDefault();
                openCardInNewTab(boardId, card.id);
              }
              return;
            }
            const target = event.target as HTMLElement;
            if (target.closest('[data-testid="table-title-cell"]') === null) {
              onOpen(card.id);
              return;
            }
            if (event.detail > 1) {
              cancelPendingOpen();
              return;
            }
            cancelPendingOpen();
            openTimer.current = window.setTimeout(() => {
              openTimer.current = null;
              onOpen(card.id);
            }, 220);
          }}
          onAuxClick={(event) => {
            // Wheel-click (middle button) opens the card in a new tab — the
            // row is a <tr>, so the browser has no href to act on by itself.
            if (event.button === 1 && boardId) {
              event.preventDefault();
              openCardInNewTab(boardId, card.id);
            }
          }}
          data-testid="table-row"
          data-card-selected={selected || undefined}
          data-card-href={boardId ? cardHref(boardId, card.id) : undefined}
          className={cn(
            "cursor-pointer touch-manipulation border-b border-border/40 transition-colors last:border-b-0 hover:bg-muted/40",
            selected && "bg-primary/5",
            attribution?.highlight === true && "janosik-foreign-row",
            isTouchDragging && "opacity-60",
            isTouchOver && "bg-primary/10 ring-1 ring-inset ring-primary/40",
          )}
          style={
            attribution?.highlight === true
              ? ({ "--janosik-foreign-color": foreignColor } as CSSProperties)
              : undefined
          }
        >
          <td
            className={cn(
              "relative min-w-0 px-2 py-2 max-sm:py-0 sm:px-3",
              onToggleSelect &&
                (selectionMode || selected) &&
                "pl-8 max-lg:pl-12 sm:pl-9",
            )}
          >
            {onToggleSelect && (selectionMode || selected) ? (
              <span
                data-testid="table-select"
                className="absolute left-1 top-1/2 z-10 flex h-7 w-7 -translate-y-1/2 items-center justify-center max-lg:h-11 max-lg:w-11"
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleSelect(card.id, event.shiftKey);
                }}
                onPointerDown={(event) => event.stopPropagation()}
              >
                <Checkbox
                  checked={selected}
                  aria-label={
                    selected
                      ? t("bulk.deselectCard", { title: card.title })
                      : t("bulk.selectCard", { title: card.title })
                  }
                  className={cn(!selected && "bg-card")}
                  onCheckedChange={() => undefined}
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggleSelect(card.id, event.shiftKey);
                  }}
                />
              </span>
            ) : null}
            {isEditingTitle ? (
              <Input
                autoFocus
                name="table-title-edit"
                defaultValue={card.title}
                maxLength={LIMITS.cardTitle}
                aria-label={t("view.table.rename")}
                data-testid="table-title-input"
                onClick={(event) => event.stopPropagation()}
                onBlur={(event) => onSubmitTitle(card.id, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter")
                    onSubmitTitle(card.id, event.currentTarget.value);
                  if (event.key === "Escape") onCancelTitle();
                }}
                className="h-7 text-ui-body"
              />
            ) : (
              <span
                data-testid="table-title-cell"
                className="group/title block"
              >
                <span
                  role="button"
                  tabIndex={0}
                  title={[card.issueKey, card.title]
                    .filter(Boolean)
                    .join(" · ")}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (selectionMode && onToggleSelect) {
                      onToggleSelect(card.id);
                      return;
                    }
                    onOpen(card.id);
                  }}
                  onDoubleClick={
                    readOnly || selectionMode
                      ? undefined
                      : (event) => {
                          cancelPendingOpen();
                          event.stopPropagation();
                          onStartTitleEdit(card.id);
                        }
                  }
                  className={cn(
                    "@container/table-title block min-w-0 text-foreground/90 focus-visible:ring-2 focus-visible:ring-primary/40",
                    !readOnly &&
                      !selectionMode &&
                      "pr-[50px] sm:pr-14 lg:pr-16",
                  )}
                >
                  <CardReference
                    title={card.title}
                    issueKey={card.issueKey}
                    query={highlight}
                    className={
                      card.issueKey
                        ? "@max-[10rem]/table-title:flex-col @max-[10rem]/table-title:items-start @max-[10rem]/table-title:gap-0 @max-[10rem]/table-title:py-1"
                        : undefined
                    }
                    keyClassName="max-w-full @max-[10rem]/table-title:break-all"
                    titleClassName="max-w-full"
                  />
                </span>
                {readOnly || selectionMode ? null : isArchiveConfirm ? (
                  <span
                    data-testid="table-archive-confirm"
                    className="absolute right-2 top-1/2 z-10 flex h-6 -translate-y-1/2 items-center gap-0.5 rounded-md border border-border/60 bg-card/95 px-0.5 shadow-sm backdrop-blur-sm"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <button
                      type="button"
                      aria-label={t("card.archiveConfirmYes")}
                      className="flex h-5 w-5 items-center justify-center rounded-md text-(--chip-red) hover:bg-danger/10"
                      onClick={(event) => {
                        event.stopPropagation();
                        onArchiveConfirm(null);
                        onArchive(card.id);
                      }}
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("card.archiveConfirmCancel")}
                      className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground hover:bg-hover"
                      onClick={(event) => {
                        event.stopPropagation();
                        onArchiveConfirm(null);
                      }}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    aria-label={t("card.archive")}
                    data-testid="table-archive-btn"
                    onClick={(event) => {
                      event.stopPropagation();
                      onArchiveConfirm(card.id);
                    }}
                    className="no-hover:hidden absolute right-2 top-1/2 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md border border-border/60 bg-card/90 text-muted-foreground opacity-0 shadow-sm backdrop-blur-sm transition-opacity hover:bg-warning/10 hover:text-(--chip-warning) focus-visible:opacity-100 group-hover/title:opacity-100 max-lg:hidden"
                  >
                    <Archive className="h-3.5 w-3.5" />
                  </button>
                )}
                {readOnly || isArchiveConfirm || selectionMode ? null : (
                  <button
                    type="button"
                    data-testid="table-row-menu"
                    aria-label={t("card.actions")}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      openMenu(event.currentTarget);
                    }}
                    className="absolute right-2 top-1/2 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-100 transition-opacity hover:bg-hover hover:text-foreground focus-visible:opacity-100 no-hover:opacity-100 max-lg:right-1 max-lg:h-11 max-lg:w-11 sm:opacity-0 sm:group-hover/title:opacity-100 lg:right-9"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                  </button>
                )}
              </span>
            )}
          </td>
          <td
            className="px-2 py-2 sm:px-3"
            onClick={(event) => event.stopPropagation()}
          >
            {readOnly ? (
              <span className="inline-flex max-w-full items-center truncate rounded-md bg-muted/50 px-1.5 py-0.5 text-ui-label text-muted-foreground">
                {columnTitle}
              </span>
            ) : (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    data-testid="table-column-cell"
                    title={t("view.table.moveHint")}
                    className="inline-flex max-w-full items-center truncate rounded-md bg-muted/50 px-1.5 py-0.5 text-ui-label text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    {columnTitle}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuLabel>
                    {t("view.table.column")}
                  </DropdownMenuLabel>
                  {columns.map((col) => {
                    const current = col.id === columnId;
                    const reason = current
                      ? null
                      : moveTargetBlockReason(
                          {
                            workflow,
                            card,
                            fromColumnId: columnId,
                            fromTitle: columnTitle,
                            target: col,
                            role,
                          },
                          t,
                        );
                    return (
                      <DropdownMenuItem
                        key={col.id}
                        disabled={current || reason !== null}
                        title={reason ?? undefined}
                        onSelect={() =>
                          onMoveToColumn(card.id, columnId, col.id)
                        }
                        data-testid={`table-move-${col.id}`}
                        className="items-start"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{col.title}</span>
                          {reason ? (
                            <span
                              className="block whitespace-normal text-ui-label leading-snug text-muted-foreground"
                              data-testid={`table-move-reason-${col.id}`}
                            >
                              {reason}
                            </span>
                          ) : null}
                        </span>
                        {col.wipLimit !== undefined && (
                          <span className="ml-auto pl-2 text-ui-meta tabular-nums text-muted-foreground">
                            {col.cardIds.length}/{col.wipLimit}
                          </span>
                        )}
                      </DropdownMenuItem>
                    );
                  })}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    data-testid="table-archive-card"
                    onSelect={() => onArchive(card.id)}
                  >
                    <Archive className="h-4 w-4" />
                    {t("card.archive")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </td>
          <td
            className="px-2 py-2 max-lg:py-0 sm:px-3 max-lg:[&_[data-due-status]]:h-auto max-lg:[&_[data-due-status]]:min-h-5 max-lg:[&_[data-due-status]]:max-w-full"
            onClick={(event) => event.stopPropagation()}
          >
            {readOnly ? (
              typeof card.dueDate === "number" ? (
                <DueBadge dueDate={card.dueDate} />
              ) : (
                <span className="text-ui-meta text-muted-foreground">—</span>
              )
            ) : (
              <Popover>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    data-testid="table-due-cell"
                    className="block max-w-full rounded text-left transition-opacity hover:opacity-80 max-lg:flex max-lg:min-h-11 max-lg:w-full max-lg:items-center lg:truncate"
                  >
                    <span className="sr-only">{t("dueDate.label")} </span>
                    {typeof card.dueDate === "number" ? (
                      <DueBadge dueDate={card.dueDate} />
                    ) : (
                      <span className="text-ui-meta text-muted-foreground">
                        —
                      </span>
                    )}
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  align="start"
                  className="relative w-auto p-3 max-lg:w-[min(20rem,calc(100vw-1rem))] max-lg:max-w-[calc(100vw-1rem)]"
                >
                  <DueDatePickerContent
                    cardId={card.id}
                    dueDate={card.dueDate}
                  />
                </PopoverContent>
              </Popover>
            )}
          </td>
          <td
            className="hidden px-3 py-2 max-lg:py-0 sm:table-cell"
            onClick={(event) => event.stopPropagation()}
          >
            {readOnly ? (
              <span className="flex max-w-44 flex-wrap gap-1">
                {cardLabels.map((label) => (
                  <span
                    key={label.id}
                    className={
                      "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-ui-micro font-semibold uppercase tracking-wide " +
                      LABEL_COLOR_CHIP[label.color]
                    }
                  >
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-current"
                      aria-hidden
                    />
                    {label.name}
                  </span>
                ))}
                {cardLabels.length === 0 ? (
                  <span className="text-ui-meta text-muted-foreground">—</span>
                ) : null}
              </span>
            ) : (
              <Popover>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    data-testid="table-labels-cell"
                    className="flex w-full max-w-44 items-center max-lg:min-h-11"
                  >
                    <span className="sr-only">{t("view.table.labels")} </span>
                    {card.labelIds.length > 0 ? (
                      <span className="flex flex-wrap gap-1">
                        {cardLabels.map((label) => (
                          <span
                            key={label.id}
                            className={
                              "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-ui-micro font-semibold uppercase tracking-wide " +
                              LABEL_COLOR_CHIP[label.color]
                            }
                          >
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-current"
                              aria-hidden
                            />
                            {label.name}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span className="text-ui-meta text-muted-foreground">
                        —
                      </span>
                    )}
                  </button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-64 p-3">
                  <LabelPicker
                    labels={labels}
                    selected={card.labelIds}
                    onToggle={(labelId) => onToggleLabel(card.id, labelId)}
                    onCreate={(name, color) =>
                      onCreateLabel(card.id, name, color)
                    }
                    onRename={onRenameLabel}
                    onRecolor={onRecolorLabel}
                    onDelete={onDeleteLabel}
                  />
                </PopoverContent>
              </Popover>
            )}
          </td>
          {visibleColumns.includes("priority") ? (
            <td
              className="hidden px-3 py-2 md:table-cell"
              data-testid="table-priority"
            >
              <PriorityBadge priority={card.priority ?? "medium"} showLabel />
            </td>
          ) : null}
          {visibleColumns.includes("assignee") ? (
            <td
              className="hidden min-w-0 px-3 py-2 md:table-cell"
              data-testid="table-assignee"
            >
              <AssigneeCell boardId={boardId} assigneeId={card.assigneeId} />
            </td>
          ) : null}
          {showEpic ? (
            <td className="min-w-0 px-2 py-2 sm:px-3" data-testid="table-epic">
              {epicChip ? (
                <EpicChip {...epicChip} showTitle />
              ) : (
                <span
                  aria-label={t("epic.none")}
                  className="text-muted-foreground"
                >
                  —
                </span>
              )}
            </td>
          ) : null}
          {visibleColumns.includes("checklists") ? (
            <td className="hidden px-3 py-2 lg:table-cell">
              {(() => {
                const { done, total } = checklistProgress(card);
                return total > 0 ? (
                  <span
                    data-testid="table-checklist"
                    title={t("checklist.badgeTooltip", { done, total })}
                    className="inline-flex items-center gap-1 rounded-md bg-muted/50 px-1.5 py-0.5 text-ui-meta text-muted-foreground"
                  >
                    <ListChecks className="h-3 w-3" aria-hidden />
                    {done}/{total}
                  </span>
                ) : (
                  <span className="text-ui-meta text-muted-foreground">—</span>
                );
              })()}
            </td>
          ) : null}
          {visibleColumns.includes("description") ? (
            <td className="hidden px-3 py-2 lg:table-cell">
              {cardHasDescription(card) ? (
                <AlignLeft
                  data-testid="table-description"
                  className="h-3.5 w-3.5 text-muted-foreground"
                  aria-label={t("view.table.description")}
                />
              ) : (
                <span className="text-ui-meta text-muted-foreground">—</span>
              )}
            </td>
          ) : null}
          {visibleColumns.includes("createdAt") ? (
            <td className="hidden px-3 py-2 text-ui-meta text-muted-foreground lg:table-cell">
              {formatDateOnly(card.createdAt, lang)}
            </td>
          ) : null}
          {visibleColumns.includes("updatedAt") ? (
            <td className="hidden px-3 py-2 text-ui-meta text-muted-foreground lg:table-cell">
              {formatDateOnly(card.updatedAt, lang)}
            </td>
          ) : null}
          {visibleColumns.includes("activity") ? (
            <td className="hidden px-3 py-2 lg:table-cell">
              <span className="inline-flex items-center gap-1 text-ui-meta text-muted-foreground">
                <MessageSquare className="h-3 w-3" aria-hidden />
                {card.activity?.length ?? 0}
              </span>
            </td>
          ) : null}
        </tr>
      )}
    </CardContextMenu>
  );
}

/**
 * Memoized (TASK-21.4.1): the table lists every card of the board, so an
 * edit anywhere used to re-render all of them — measured at 40 rows per
 * keystroke. The props are stable by construction: resolved labels come
 * from `useCardLabels`, `columns`/`labels` straight from the board (both
 * survive card edits), the per-row flags are booleans, and the callbacks
 * take a card id so one handler serves every row. The inline title editor
 * is uncontrolled, so typing in one row does not touch the others.
 */
const TableRow = memo(TableRowBody);

/**
 * One assignee cell (TASK-49): avatar + name from the member directory,
 * initials fallback when the assignee has left the board. `—` keeps the
 * column honest while the card is unassigned.
 */
function AssigneeCell({
  boardId,
  assigneeId,
}: {
  boardId: string | undefined;
  assigneeId?: string;
}) {
  const { t } = useI18n();
  const member = useBoardMember(boardId, assigneeId ?? null);
  if (!assigneeId) {
    return <span className="text-ui-meta text-muted-foreground">—</span>;
  }
  if (localTransport)
    return <span className="text-ui-body">{t("desktop.mine")}</span>;
  // The assignee cell is a bounded table column now: a long e-mail must
  // truncate inside it instead of widening the column and squeezing the
  // title on a portrait tablet (QA-06).
  const label = userLabel(member?.displayName ?? null, member?.email ?? "");
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-ui-body">
      <UserAvatar
        userId={assigneeId}
        displayName={member?.displayName ?? null}
        email={member?.email ?? ""}
        color={member?.avatarColor}
        avatarPath={member?.avatarPath}
        size="xs"
        className="shrink-0 ring-1 ring-border/60"
      />
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
    </span>
  );
}

/** Table header cell with the asc → desc → reset click cycle. */
/** "+ card" composer body: title, column chooser and label chips (TASK-14.1 item 10). */
function TableCardComposer({
  columns,
  labels,
  onSubmit,
  onCancel,
}: {
  /** `full` marks columns that cannot take another card right now; the
   *  counter `count`/`wipLimit` is shown for WIP-limited ones. */
  columns: {
    id: string;
    title: string;
    full: boolean;
    count?: number;
    wipLimit?: number;
  }[];
  labels?: Label[];
  onSubmit: (
    columnId: string,
    title: string,
    labelIds?: string[],
  ) => CardSubmission;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState("");
  // Default to the first column that can actually take the card — a full
  // default column would only produce a disabled submit.
  const [columnId, setColumnId] = useState(
    (columns.find((col) => !col.full) ?? columns[0])?.id ?? "",
  );
  const {
    selectedLabels,
    toggleLabel,
    pending,
    submit: submitCard,
    feedback,
    inputRef,
  } = useComposerLabels(labels);

  const selected = columns.find((col) => col.id === columnId);
  // The reducer refuses an add into a full column — the composer says so
  // up front instead of letting the user type into a dead submit.
  const selectedFull = selected?.full ?? true;
  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed || !columnId || selectedFull) return;
    submitCard(
      () => onSubmit(columnId, trimmed, selectedLabels),
      () => setTitle(""),
    );
  };

  return (
    <div className="space-y-2">
      <Input
        autoFocus
        name="table-composer"
        ref={inputRef}
        aria-describedby={feedback.describedBy}
        value={title}
        readOnly={pending}
        maxLength={LIMITS.cardTitle}
        data-testid="table-composer-input"
        placeholder={t("composer.placeholder")}
        aria-label={t("composer.add")}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") submit();
        }}
        className="h-8 text-ui-body"
      />
      {feedback.alert}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className="h-7 w-full justify-start text-ui-body"
            data-testid="table-composer-column"
            disabled={pending}
          >
            {selected?.title ?? "—"}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="max-h-44 w-[var(--radix-dropdown-menu-trigger-width)] min-w-0 overflow-y-auto"
        >
          {columns.map((col) => (
            <DropdownMenuItem
              key={col.id}
              onSelect={() => setColumnId(col.id)}
              disabled={col.full}
              title={
                col.full
                  ? t("limits.columnFull", { limit: LIMITS.cardsPerColumn })
                  : undefined
              }
            >
              <span className="truncate">{col.title}</span>
              {col.wipLimit !== undefined && col.count !== undefined && (
                <span className="ml-auto pl-2 text-ui-meta tabular-nums text-muted-foreground">
                  {col.count}/{col.wipLimit}
                </span>
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <ComposerLabelPicker
        labels={labels}
        selected={selectedLabels}
        onToggle={toggleLabel}
        disabled={pending}
        testId="table-composer-labels"
      />
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          className="h-7 flex-1 text-ui-label"
          disabled={pending || !title.trim() || selectedFull}
          title={
            selectedFull
              ? t("limits.columnFull", { limit: LIMITS.cardsPerColumn })
              : undefined
          }
          onClick={submit}
        >
          {t("composer.submit")}
        </Button>
        {/* Same pair as the board composer: Cancel just closes the popover. */}
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-muted-foreground hover:text-foreground"
          onClick={onCancel}
        >
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}

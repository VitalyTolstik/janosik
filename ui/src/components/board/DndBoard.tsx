import {
  closestCenter,
  DndContext,
  DragOverlay,
  getFirstCollision,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  rectIntersection,
  TouchSensor,
  useSensor,
  useSensors,
  type CollisionDetection,
  type UniqueIdentifier,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { AddColumnControl } from "@/components/board/AddColumnControl";
import { CardItem } from "@/components/board/CardItem";
import { ColumnView } from "@/components/board/ColumnView";
import { columnAccentVars } from "@/utils/column-accent";
import { useCardLabels } from "@/hooks/use-card-labels";
import { useCardList } from "@/hooks/use-card-list";
import type { BoardDensity } from "@/hooks/use-board-density";
import { useI18n } from "@/i18n";
import { useBoard, useBoardAccess } from "@/store/BoardContext";
import { cardById } from "@/store/read-model";
import { useCardSelection } from "@/store/board-selection";
import { useToast } from "@/components/Toast";
import { isColumnFull } from "@janosik/shared";
import { blockedMoveMessage, workflowBlockReason } from "@/utils/workflow";
import { EPIC_THEME } from "@/components/board/epic-theme";
import type { EpicCollapse } from "@/hooks/use-epic-collapse";
import type { EpicSurfaceHandler } from "@/utils/epic-actions";
import {
  BACKLOG_BODY_DROP_ID,
  buildBacklogRows,
  OTHER_CARDS_DROP_ID,
  type BacklogEpic,
  type BacklogRows,
} from "@/utils/backlog-rows";
import { applyCardOver } from "@/utils/dnd";
import { cn } from "@/lib/utils";
import { cardLinkIndex, linkSignature } from "@/utils/links";
import { isBoardShortcutBlocked, shortcutLetterCode } from "@/utils/keyboard";
import { LIMITS, type Card, type Column, type Label } from "@janosik/shared";
import { DEFAULT_COLUMN_ACCENT_STYLE } from "@janosik/shared";

/** Stable empties, so the resolvers survive a board-less render. */
const NO_LABELS: Label[] = [];
const NO_CARDS: Record<string, Card> = {};
const NO_COLUMNS: Column[] = [];

/**
 * Live draft while a drag is in progress. The store is only touched on drag
 * end; during the drag we keep a working copy so moves stay smooth and local.
 *
 * - Card mode: each column's ordered card ids (dragging a card).
 * - Column mode: the ordered list of column ids (dragging a column header).
 */
type CardDraft = {
  mode: "card";
  columns: Record<string, string[]>;
  activeCardId: string;
};

type ColumnDraft = {
  mode: "column";
  columnOrder: string[];
  activeColumnId: string;
};

type Draft = CardDraft | ColumnDraft;

type CollisionFrame = Parameters<CollisionDetection>[0];

// A fast drag can cross the activation threshold on its only mousemove.
// Commit activation once so dnd-kit has an active sensor on mouseup. Keep
// subsequent pointer moves batched, including long drags on large boards.
class BoardMouseSensor extends MouseSensor {
  constructor(props: ConstructorParameters<typeof MouseSensor>[0]) {
    super({
      ...props,
      onStart: (coordinates) => flushSync(() => props.onStart(coordinates)),
    });
  }
}

// A mouse move and release can share a frame. In that case dnd-kit still
// reports the previous card in `over`. Reuse the board's collision rules
// with the final pointer, including the translated overlay for closestCenter.
function mouseDrop(
  frame: CollisionFrame | null,
  release: CollisionFrame["pointerCoordinates"],
  detect: CollisionDetection,
) {
  if (!frame?.pointerCoordinates || !release) return;
  const dx = release.x - frame.pointerCoordinates.x;
  const dy = release.y - frame.pointerCoordinates.y;
  if (dx === 0 && dy === 0) return;
  const rect = frame.collisionRect;
  const collisionRect = {
    width: rect.width,
    height: rect.height,
    left: rect.left + dx,
    right: rect.right + dx,
    top: rect.top + dy,
    bottom: rect.bottom + dy,
  };
  const args = { ...frame, pointerCoordinates: release, collisionRect };
  if (!pointerWithin(args).length) return;
  const id = getFirstCollision(detect(args), "id");
  if (id == null) return;
  return { id, rect: frame.droppableRects.get(id), top: collisionRect.top };
}

/**
 * Keyboard drag starts on Space only: dnd-kit's default also starts it on
 * Enter, which made Enter on a focused card lift it instead of opening it
 * (a11y). Enter now opens the card (see `SortableCard`); Space picks it up,
 * arrows move it, Space/Enter drops and Escape cancels — unchanged.
 */
const KEYBOARD_SENSOR_OPTIONS = {
  coordinateGetter: sortableKeyboardCoordinates,
  keyboardCodes: {
    start: ["Space"],
    cancel: ["Escape"],
    end: ["Space", "Enter", "Tab"],
  },
};

const MOUSE_SENSOR_OPTIONS = {
  activationConstraint: { distance: 5 },
} as const;

/**
 * Touch drag (TASK-21.10): a long-press starts the drag, a finger moving
 * inside the delay window stays a scroll and cancels the pending drag.
 * A plain tap therefore never becomes a drag — the card still opens its
 * dialog on click. Both constraints are kept as stable module constants
 * (project rule §1.2): a fresh object here would re-create the descriptor
 * on every render, and dnd-kit's `DndContext` would re-render every
 * sortable consumer through its context.
 */
const TOUCH_SENSOR_OPTIONS = {
  activationConstraint: { delay: 220, tolerance: 8 },
} as const;

/**
 * Both hoisted out of the render (TASK-21.4.1): every prop of `DndContext`
 * lands in dnd-kit's context, so a fresh array/object here re-renders every
 * `useSortable`/`useDroppable` consumer — each column and card — on every
 * keystroke, `memo` or not. `sensors: []` disables dragging while a filter
 * is active; `WhileDragging` re-measures droppables only while a drag is in
 * progress (TASK-150, C6) — `Always` re-measured the whole board on every
 * action frame, which is the cost the load test saw on 2400 cards.
 */
const NO_SENSORS: ReturnType<typeof useSensors> = [];

interface DndBoardProps {
  backlog?: BacklogRows;
  epics?: ReadonlyMap<string, BacklogEpic>;
  epicCollapse?: EpicCollapse;
  /** Per-column card ids with a filter applied — overrides each column's
   *  stored order while the filter is active. */
  filteredCardIds?: Record<string, string[]>;
  /** True while a board filter is active (disables drag & drop). */
  isFiltering?: boolean;
  /** Server comment/attachment lookup still pending for the current query. */
  filterPending?: boolean;
  /** Filter/search query highlighted on the card fronts. */
  highlight?: string;
  /** TASK-200.9: ids the server filter matched in their description. */
  descriptionMatchIds?: ReadonlySet<string>;
  /** Fired on a card click (and the e/Enter hotkey) — the dialog itself
   *  lives in BoardSection so it works from every view. */
  onCardClick: (cardId: string) => void;
  /** Card density (TASK-142): compact faces and a shorter window row. */
  density?: BoardDensity;
  /** VIEWER mode (TASK-35): no drag, no composers, no add-column control. */
  readOnly?: boolean;
  /** E4: open/edit/complete/delete from a tile or the Epics chip. */
  onEpicAction?: EpicSurfaceHandler;
}

export function DndBoard({
  backlog,
  epics,
  epicCollapse,
  filteredCardIds,
  isFiltering = false,
  filterPending = false,
  highlight,
  descriptionMatchIds,
  onCardClick,
  density = "full",
  readOnly = false,
  onEpicAction,
}: DndBoardProps) {
  const { board, addColumn, moveCard, moveColumn } = useBoard();
  const { role } = useBoardAccess();
  // JC-025: the empty assignee avatar is an editing affordance. Unknown role
  // (still loading) stays non-interactive; MEMBER/ADMIN get it on editable
  // boards, VIEWER/archived/public boards never do.
  const canAssign = !readOnly && (role === "ADMIN" || role === "MEMBER");
  const selection = useCardSelection();
  const columnStyle = board?.columnStyle ?? DEFAULT_COLUMN_ACCENT_STYLE;
  const { tp, t } = useI18n();
  const toast = useToast();
  const resolveLabels = useCardLabels(board?.labels ?? NO_LABELS);
  const resolveCards = useCardList(board?.cards ?? NO_CARDS);
  const cardsById = board?.cards ?? NO_CARDS;
  const getCard = useCallback(
    (id: string) => cardById(cardsById, id),
    [cardsById],
  );
  const backlogColumn = board?.columns[0];
  const backlogColumnId = backlogColumn?.id;
  const epicDrops = useMemo(
    () =>
      new Map(
        [...(epics?.values() ?? [])]
          .filter(({ epic }) => epic.status === "active")
          .map((entry) => [entry.dropId, entry]),
      ),
    [epics],
  );
  // One link index per *link signature* (TASK-46): a title edit must not
  // swap the index object out from under the memoized columns, while a
  // link add/remove (or an archive of a blocker) must. The memo is keyed
  // by the signature — a cheap string over each card's link rows, archived
  // flag and the card id set — so its identity is stable across ordinary
  // edits; `cardsForLinks` is deliberately read through the closure since
  // any change it cares about moves the signature too.
  const cardsForLinks = board?.cards ?? NO_CARDS;
  const linkScope = board
    ? { columns: board.columns, workflow: board.workflow }
    : undefined;
  const linkSig = linkSignature(cardsForLinks, linkScope);
  const linkIndex = useMemo(
    () => cardLinkIndex(cardsForLinks, linkScope),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [linkSig],
  );
  // Localized screen-reader copy for drag & drop (TASK-152, C17): dnd-kit's
  // built-in announcements were English even in the Russian UI.
  const accessibility = useMemo(() => {
    const label = (type: unknown) =>
      type === "column" ? t("a11y.item.column") : t("a11y.item.card");
    return {
      screenReaderInstructions: { draggable: t("a11y.instructions") },
      announcements: {
        onDragStart: ({
          active,
        }: {
          active: { data: { current?: unknown } };
        }) =>
          t("a11y.dragStart", {
            item: label(
              (active.data.current as { type?: unknown } | null)?.type,
            ),
          }),
        onDragOver: () => t("a11y.dragOver"),
        onDragEnd: () => t("a11y.dragEnd"),
        onDragCancel: () => t("a11y.dragCancel"),
      },
    };
  }, [t]);

  const [draft, setDraftState] = useState<Draft | null>(null);
  // Last blocked destination announced to assistive tech while dragging.
  const [blockedNotice, setBlockedNotice] = useState<string | null>(null);
  // Ref mirror so event handlers always read the latest draft (state updates
  // are async across events).
  const draftRef = useRef<Draft | null>(null);
  const mouseFrame = useRef<CollisionFrame | null>(null);
  const mouseRelease = useRef<CollisionFrame["pointerCoordinates"]>(null);
  const updateDraft = useCallback((next: Draft | null) => {
    if (!next) {
      mouseFrame.current = null;
      mouseRelease.current = null;
    }
    draftRef.current = next;
    setDraftState(next);
  }, []);

  // The cursor follows an id across changes to the visible row order.
  const [cursor, setCursor] = useState<string | null>(null);
  const boardId = board?.id;
  useEffect(() => {
    setCursor(null);
  }, [boardId]);
  // Scroll the cursor's card into view as it moves.
  useEffect(() => {
    if (cursor === null) return;
    const el = document.querySelector('[data-card-cursor="true"]');
    // jsdom (tests) has no scrollIntoView.
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [cursor]);
  // Escape cancels the sensor while the pointer may still be down. After
  // auto-scroll the release can click a different, recycled row. Remember the
  // gesture until its click or the next pointerdown, regardless of its duration.
  const draggedPointer = useRef(false);

  // Collision-detection memory, following dnd-kit's canonical
  // MultipleContainers preset: remember the last matched droppable so a
  // layout-shift frame (over === null right after a cross-column move) never
  // makes the card "fall out" of the target column mid-drag.
  const lastOverIdRef = useRef<UniqueIdentifier | null>(null);
  const recentlyMovedRef = useRef(false);
  useEffect(() => {
    requestAnimationFrame(() => {
      recentlyMovedRef.current = false;
    });
  }, [draft]);

  /**
   * Collision detection optimized for kanban (columns of cards), following
   * the official dnd-kit "Multiple Containers" recipe:
   *
   * - Column drag: only column droppables are candidates (closestCenter).
   * - Card drag: prefer droppables under the POINTER (pointerWithin), fall
   *   back to rect intersection, and finally to the last matched target.
   *   A hit on an ordinary column body narrows to the closest card. A hit
   *   on the Backlog body outside an epic stays in the ungrouped Backlog.
   */
  const collisionDetectionStrategy = useCallback<CollisionDetection>(
    (args) => {
      const current = draftRef.current;
      const columnIds = board ? board.columns.map((col) => col.id) : [];

      if (current?.mode === "column") {
        return closestCenter({
          ...args,
          droppableContainers: args.droppableContainers.filter(
            (c) => typeof c.id === "string" && columnIds.includes(c.id),
          ),
        });
      }

      const pointer = args.pointerCoordinates;
      if (current?.mode === "card" && pointer) mouseFrame.current = args;
      const visiblePointerHits = pointerWithin(args).filter(({ id }) => {
        if (typeof id !== "number" || !pointer) return true;
        const data = args.droppableContainers.find((c) => c.id === id)?.data
          .current;
        const scrollViewport = data?.scrollViewport as
          RefObject<HTMLDivElement> | undefined;
        const rect = scrollViewport?.current?.getBoundingClientRect();
        // A long virtualized epic can extend beyond the visible scroller.
        return !rect || (pointer.y >= rect.top && pointer.y <= rect.bottom);
      });
      const pointerIntersections = visiblePointerHits.filter(
        ({ id }) => id !== BACKLOG_BODY_DROP_ID,
      );
      const intersections =
        pointerIntersections.length > 0
          ? pointerIntersections
          : rectIntersection(args).filter(
              ({ id }) =>
                id !== BACKLOG_BODY_DROP_ID &&
                (!pointer || typeof id === "string"),
            );
      const specialTarget = pointerIntersections.find(
        ({ id }) => typeof id === "number",
      );
      const pointerCard = pointerIntersections.find(
        ({ id }) =>
          typeof id === "string" &&
          id !== args.active.id &&
          !columnIds.includes(id),
      );
      const pointerInBacklog =
        backlog !== undefined &&
        pointerIntersections.some(({ id }) => id === backlogColumnId);
      let firstHit = getFirstCollision(intersections, "id");
      if (specialTarget?.id === OTHER_CARDS_DROP_ID) {
        firstHit = specialTarget.id;
      } else if (specialTarget || pointerInBacklog) {
        const activeHit = pointerIntersections.find(
          ({ id }) => id === args.active.id,
        );
        firstHit =
          pointerCard?.id ??
          specialTarget?.id ??
          activeHit?.id ??
          backlogColumnId ??
          firstHit;
      }

      // A gap in the virtualized Backlog has no card droppable. The column
      // itself sits outside the scroller, so use the list as the fallback
      // there to keep dnd-kit's scrollable ancestor during a held drag.
      if (
        firstHit === backlogColumnId &&
        visiblePointerHits.some(({ id }) => id === BACKLOG_BODY_DROP_ID)
      ) {
        firstHit = BACKLOG_BODY_DROP_ID;
      }

      if (firstHit != null) {
        const columnCards =
          !pointerInBacklog &&
          current?.mode === "card" &&
          typeof firstHit === "string" &&
          Object.hasOwn(current.columns, firstHit)
            ? current.columns[firstHit]
            : undefined;
        // A column body resolves to a mounted card when one is nearby.
        const overId = columnCards?.length
          ? (closestCenter({
              ...args,
              droppableContainers: args.droppableContainers.filter(
                (c) => typeof c.id === "string" && columnCards.includes(c.id),
              ),
            })[0]?.id ?? firstHit)
          : firstHit;
        lastOverIdRef.current = overId;
        return [{ id: overId }];
      }

      if (recentlyMovedRef.current && current?.mode === "card") {
        lastOverIdRef.current = current.activeCardId;
      }
      return lastOverIdRef.current === null
        ? []
        : [{ id: lastOverIdRef.current }];
    },
    [board, backlog, backlogColumnId],
  );

  // Mouse + Touch are mutually exclusive (dnd-kit's recommended pairing):
  // the PointerSensor handles both but lets a scroll gesture and a drag
  // fight over the same pointer on phones, which is what broke touch drag.
  const sensors = useSensors(
    useSensor(BoardMouseSensor, MOUSE_SENSOR_OPTIONS),
    useSensor(TouchSensor, TOUCH_SENSOR_OPTIONS),
    useSensor(KeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
  );

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      if (!board || isFiltering || readOnly) return;
      const id = event.active.id;
      if (typeof id !== "string") return;
      draggedPointer.current = !(event.activatorEvent instanceof KeyboardEvent);
      const type = event.active.data.current?.type;
      lastOverIdRef.current = null;
      recentlyMovedRef.current = false;
      setBlockedNotice(null);

      if (type === "column") {
        updateDraft({
          mode: "column",
          columnOrder: board.columns.map((col) => col.id),
          activeColumnId: id,
        });
        return;
      }

      updateDraft({
        mode: "card",
        columns: Object.fromEntries(
          board.columns.map((col) => [col.id, [...col.cardIds]]),
        ),
        activeCardId: id,
      });
    },
    [board, isFiltering, readOnly, updateDraft],
  );

  const handleDragOver = useCallback(
    (event: DragOverEvent) => {
      const { active, over } = event;
      if (!over) return;
      const activeId = active.id as string;
      const overId = over.id;
      // Epic groups and the Other cards separator are commit-only targets.
      // Reparenting into a collapsed group mid-drag would remove its node.
      if (typeof overId !== "string") {
        setBlockedNotice(null);
        return;
      }
      if (activeId === overId) return;

      const current = draftRef.current;
      if (!current) return;

      // ---- Column drag: reorder the column list ----
      if (current.mode === "column") {
        if (activeId !== current.activeColumnId) return;
        const order = current.columnOrder;
        const fromIndex = order.indexOf(activeId);
        if (fromIndex === -1) return;

        // Resolve the drop target to a column id (either the column itself
        // or the column that owns the hovered card).
        const toIndex = order.indexOf(overId);
        const toColId = board?.columns.find((col) =>
          col.cardIds.includes(overId),
        );
        const targetIndex =
          toIndex === -1 ? (toColId ? order.indexOf(toColId.id) : -1) : toIndex;
        if (targetIndex === -1 || targetIndex === fromIndex) return;

        updateDraft({
          ...current,
          columnOrder: arrayMove(order, fromIndex, targetIndex),
        });
        return;
      }

      // ---- Card drag ----
      if (current.activeCardId !== activeId) return;

      // Same-column hover: the sortable strategy animates the gap itself and
      // the final position is chosen on drop (arrayMove into the over card's
      // slot). Skipping the draft update here also keeps the droppable rects
      // accurate (no mid-drag DOM reordering of the column).
      const fromColId = Object.keys(current.columns).find((colId) =>
        current.columns[colId].includes(activeId),
      );
      if (!fromColId) return;
      const toColId = Object.hasOwn(current.columns, overId)
        ? overId
        : Object.keys(current.columns).find((colId) =>
            current.columns[colId].includes(overId),
          );
      if (!toColId || fromColId === toColId) return;

      // A workflow-forbidden column keeps the card visually in its source
      // column while the pointer passes over it; the drop itself is rejected
      // in `handleDragEnd` with the reason and the still-allowed targets.
      const targetColumn = board?.columns.find(
        (column) => column.id === toColId,
      );
      const dragCard = board?.cards[current.activeCardId];
      const fromTitle = board?.columns.find(
        (column) => column.id === fromColId,
      )?.title;
      if (board && targetColumn && dragCard && fromTitle !== undefined) {
        const reason = workflowBlockReason(
          {
            workflow: board.workflow,
            card: dragCard,
            fromColumnId: fromColId,
            fromTitle,
            target: targetColumn,
            role,
          },
          t,
        );
        if (reason !== null) {
          setBlockedNotice((previous) =>
            previous === reason ? previous : reason,
          );
          return;
        }
      }
      setBlockedNotice(null);
      // The grouped Backlog cannot preview a new card in the right row
      // until the drop determines its epic membership.
      if (backlog !== undefined && toColId === backlogColumnId) return;

      // Cross-column hover (or a column body): insert next to the hovered
      // card using dnd-kit's canonical MultipleContainers rule — the dragged
      // card's TOP vs the hovered card's BOTTOM decides before/after. This
      // matches Trello's slot behavior: hovering the upper part of a card
      // inserts before it, past its bottom edge inserts after it (dropping
      // below the last card therefore appends). Droppable rects are measured
      // while dragging (TASK-150), so they stay fresh on every hover move
      // without re-measuring the idle board.
      const translated = event.active.rect.current.translated;
      const insertAfter =
        translated != null && translated.top > over.rect.top + over.rect.height;

      const next = applyCardOver(
        current.columns,
        activeId,
        overId,
        insertAfter,
      );
      if (!next) return;
      recentlyMovedRef.current = true;
      updateDraft({ ...current, columns: next });
    },
    [board, backlog, backlogColumnId, updateDraft, role, t],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const current = draftRef.current;
      const release = mouseDrop(
        mouseFrame.current,
        mouseRelease.current,
        collisionDetectionStrategy,
      );
      updateDraft(null);
      if (!current || !board) return;

      const activeId = event.active.id as string;

      // ---- Commit column reorder ----
      if (current.mode === "column") {
        const fromIndex = board.columns.findIndex(
          (col) => col.id === current.activeColumnId,
        );
        const toIndex = current.columnOrder.indexOf(current.activeColumnId);
        if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return;
        moveColumn(current.activeColumnId, fromIndex, toIndex);
        return;
      }

      // ---- Commit card move ----
      // Canonical MultipleContainers semantics: the final slot is derived
      // from `over` at DROP time (arrayMove in the landed container), not
      // from the draft. During a long auto-scrolled drag onDragOver stops
      // firing while `over` stays the same card, so the draft alone can be
      // one slot stale — dragEnd's arrayMove fixes exactly that.
      const cols = current.columns;
      const targetId = release?.id ?? event.over?.id;
      const overId =
        targetId === BACKLOG_BODY_DROP_ID ? backlogColumnId : targetId;
      if (overId === undefined) return; // No valid target; discard the draft.
      const epicTarget =
        typeof overId === "number" ? epicDrops.get(overId) : undefined;
      const otherTarget =
        overId === OTHER_CARDS_DROP_ID && backlog !== undefined;

      const findCol = (id: string) =>
        Object.hasOwn(cols, id)
          ? id
          : Object.keys(cols).find((c) => cols[c].includes(id));
      const activeContainer = findCol(activeId);
      const overContainer =
        typeof overId === "string"
          ? findCol(overId)
          : epicTarget || otherTarget
            ? backlogColumnId
            : undefined;
      if (!activeContainer || !overContainer) return;

      const fromColumn = board.columns.find((col) =>
        col.cardIds.includes(activeId),
      );
      if (!fromColumn) return;

      // Recompute the workflow decision at drop time: another ADMIN may have
      // changed the config while this drag was in flight (realtime), and the
      // server would refuse a move the stale draft considered allowed.
      const dropColumn = board.columns.find((col) => col.id === overContainer);
      const dropCard = board.cards[activeId];
      if (
        dropColumn &&
        dropCard &&
        dropColumn.id !== fromColumn.id &&
        !readOnly
      ) {
        const reason = workflowBlockReason(
          {
            workflow: board.workflow,
            card: dropCard,
            fromColumnId: fromColumn.id,
            fromTitle: fromColumn.title,
            target: dropColumn,
            role,
          },
          t,
        );
        if (reason !== null) {
          setBlockedNotice(null);
          toast.error(blockedMoveMessage(board, activeId, dropColumn, role, t));
          return;
        }
      }
      setBlockedNotice(null);

      /**
       * TASK-13: a full destination refuses cards from other columns —
       * its own WIP limit or the hard cards-per-column cap (the same
       * condition the reducer's guard uses). The draft already shows the
       * card in the target column (drag-over commits visually) — on a
       * blocked drop the draft is discarded with it, so the card visually
       * snaps back to its source column.
       */
      const isWipBlocked = (targetColumnId: string) => {
        if (targetColumnId === fromColumn.id) return false;
        const target = board.columns.find((col) => col.id === targetColumnId);
        return target !== undefined && isColumnFull(target);
      };
      const notifyWipBlocked = (targetColumnId: string) => {
        const target = board.columns.find((col) => col.id === targetColumnId);
        if (!target) return;
        toast.error(
          target.wipLimit !== undefined
            ? t("toast.wipLimitBlocked", {
                title: target.title,
                limit: target.wipLimit,
              })
            : t("limits.maxItems", { limit: LIMITS.cardsPerColumn }),
        );
      };

      if (typeof overId === "number") {
        if (!dropColumn || !dropCard) return;
        if (isWipBlocked(overContainer)) {
          notifyWipBlocked(overContainer);
          return;
        }
        if (epicTarget) {
          if (
            fromColumn.id === dropColumn.id &&
            dropCard.epicId === epicTarget.epic.id
          )
            return;
          const remaining = dropColumn.cardIds.filter((id) => id !== activeId);
          let lastSibling = -1;
          remaining.forEach((id, index) => {
            if (getCard(id)?.epicId === epicTarget.epic.id) lastSibling = index;
          });
          moveCard(
            activeId,
            fromColumn.id,
            overContainer,
            lastSibling < 0 ? remaining.length : lastSibling + 1,
            epicTarget.epic.id,
          );
        } else if (otherTarget && dropCard.epicId !== undefined) {
          const remaining = dropColumn.cardIds.filter((id) => id !== activeId);
          const index = remaining.findIndex((id) => {
            const epicId = getCard(id)?.epicId;
            return (
              epicId === undefined ||
              epics?.get(epicId)?.epic.status !== "active"
            );
          });
          moveCard(
            activeId,
            fromColumn.id,
            overContainer,
            index < 0 ? remaining.length : index,
            null,
          );
        } else if (otherTarget && fromColumn.id !== overContainer) {
          moveCard(
            activeId,
            fromColumn.id,
            overContainer,
            dropColumn.cardIds.length,
          );
        }
        return;
      }

      let nextEpicId: string | null | undefined;
      if (
        epics &&
        dropCard &&
        overContainer === backlogColumnId &&
        overId !== activeId
      ) {
        const hoveredEpicId = Object.hasOwn(cols, overId)
          ? undefined
          : getCard(overId)?.epicId;
        const hoveredEpic =
          hoveredEpicId === undefined ? undefined : epics.get(hoveredEpicId);
        if (hoveredEpic?.epic.status === "active") {
          if (dropCard.epicId !== hoveredEpicId) nextEpicId = hoveredEpicId;
        } else if (dropCard.epicId !== undefined) {
          nextEpicId = null;
        }
      }

      if (activeContainer === overContainer) {
        // The card already sits in the landed column (same-column reorder —
        // the draft never touched it — or an earlier cross-column hover).
        // arrayMove into the hovered card's slot; `over` being the dragged
        // card itself means the pointer rests on it → keep the draft slot
        // (a plain click-style drop commits the cross-column entry slot).
        if (isWipBlocked(activeContainer)) {
          notifyWipBlocked(activeContainer);
          return;
        }
        const activeIndex = cols[activeContainer].indexOf(activeId);
        // `over` can be the column body itself (a rapid drop right after the
        // draft already moved the card in): `indexOf` would return -1 and the
        // move would be silently lost, so a column id means "append".
        const toIndex =
          overId === activeId
            ? activeIndex
            : Object.hasOwn(cols, overId)
              ? cols[overContainer].length
              : cols[overContainer].indexOf(overId);
        if (toIndex !== -1) {
          moveCard(
            activeId,
            fromColumn.id,
            activeContainer,
            toIndex,
            nextEpicId,
          );
        }
        return;
      }

      // The pointer crossed into another column without dragOver committing
      // it (very fast flick). Insert with the canonical below-modifier.
      const top = release?.top ?? event.active.rect.current.translated?.top;
      const overRect = release ? release.rect : event.over?.rect;
      const insertAfter =
        top != null && overRect != null && top > overRect.top + overRect.height;
      const overItems = cols[overContainer];
      const targetIndex = Object.hasOwn(cols, overId)
        ? overItems.length
        : Math.max(0, overItems.indexOf(overId)) + (insertAfter ? 1 : 0);
      if (isWipBlocked(overContainer)) {
        notifyWipBlocked(overContainer);
        return;
      }
      moveCard(
        activeId,
        fromColumn.id,
        overContainer,
        Math.min(targetIndex, overItems.length),
        nextEpicId,
      );
    },
    [
      board,
      moveCard,
      moveColumn,
      collisionDetectionStrategy,
      updateDraft,
      toast,
      t,
      role,
      readOnly,
      epicDrops,
      backlogColumnId,
      backlog,
      epics,
      getCard,
    ],
  );

  const handleDragCancel = useCallback(() => {
    setBlockedNotice(null);
    updateDraft(null);
  }, [updateDraft]);

  // Render columns in the live draft order while a column drag is active.
  // Both memoized because `columnOrder` feeds `SortableContext items`:
  // a fresh array there changes dnd-kit's sortable context on every render,
  // and that re-renders every `useSortable` consumer — every column and
  // every card — straight through their `memo` (TASK-21.4.1).
  const columnOrder = useMemo(
    () =>
      draft?.mode === "column"
        ? draft.columnOrder
        : (board?.columns ?? NO_COLUMNS).map((col) => col.id),
    [draft, board?.columns],
  );
  const columnsById = useMemo(
    () => new Map((board?.columns ?? NO_COLUMNS).map((col) => [col.id, col])),
    [board?.columns],
  );

  const flatCardIds = useMemo(
    () =>
      columnOrder.flatMap(
        (id) =>
          (id === backlogColumnId ? backlog?.cardIds : undefined) ??
          filteredCardIds?.[id] ??
          columnsById.get(id)?.cardIds ??
          [],
      ),
    [columnOrder, backlogColumnId, backlog, filteredCardIds, columnsById],
  );
  const cursorCardId =
    cursor !== null && flatCardIds.includes(cursor) ? cursor : undefined;
  const displayedBacklog = useMemo(() => {
    if (
      !backlog ||
      !epics ||
      !epicCollapse ||
      !backlogColumnId ||
      draft?.mode !== "card"
    )
      return backlog;
    return buildBacklogRows(
      epics,
      cardsById,
      draft.columns[backlogColumnId] ?? [],
      epicCollapse,
      density === "compact",
      undefined,
      readOnly,
    );
  }, [
    backlog,
    epics,
    epicCollapse,
    backlogColumnId,
    draft,
    cardsById,
    density,
    readOnly,
  ]);

  // j/k navigate the visible cards, e/Enter open the cursor's dialog,
  // n opens a composer (cursor's column, else the first), c opens the
  // column composer, Escape clears the cursor. The overlay itself lives in
  // ShortcutsDialog ("?").
  useEffect(() => {
    if (!board) return;
    const focusedCardId = cursorCardId;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing)
        return;
      if (event.defaultPrevented) return;
      if (isBoardShortcutBlocked(event.target)) return;
      const { key } = event;
      const code = event.shiftKey ? "" : shortcutLetterCode(event);
      if (code === "KeyJ" || code === "KeyK") {
        event.preventDefault();
        setCursor((prev) => {
          const total = flatCardIds.length;
          if (total === 0) return null;
          const index = prev === null ? -1 : flatCardIds.indexOf(prev);
          if (index === -1) return flatCardIds[code === "KeyJ" ? 0 : total - 1];
          return flatCardIds[
            Math.min(
              Math.max(code === "KeyJ" ? index + 1 : index - 1, 0),
              total - 1,
            )
          ];
        });
      } else if (
        (code === "KeyX" || shortcutLetterCode(event) === "KeyX") &&
        focusedCardId &&
        !readOnly
      ) {
        event.preventDefault();
        if (!selection.mode) selection.setMode(true);
        selection.toggle(focusedCardId, event.shiftKey);
      } else if ((code === "KeyE" || key === "Enter") && focusedCardId) {
        // Enter belongs to the focused control (a card's own keyboard
        // handler, a button, a menu item). Only an unhandled Enter falls
        // through to the cursor card.
        if (
          key === "Enter" &&
          event.target instanceof HTMLElement &&
          event.target.closest(
            'button, a, input, textarea, select, [role="button"], [role="menuitem"], [role="option"]',
          )
        ) {
          return;
        }
        event.preventDefault();
        onCardClick(focusedCardId);
      } else if (code === "KeyN" && !readOnly) {
        event.preventDefault();
        const columnId =
          (focusedCardId &&
            columnOrder.find((colId) =>
              (
                filteredCardIds?.[colId] ??
                columnsById.get(colId)?.cardIds ??
                []
              ).includes(focusedCardId),
            )) ||
          columnOrder[0];
        const trigger = document.querySelector<HTMLElement>(
          `[data-composer-trigger="${columnId}"]`,
        );
        if (backlog && columnId === backlogColumnId) {
          trigger?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        }
        trigger?.click();
      } else if (code === "KeyC" && !readOnly) {
        event.preventDefault();
        document
          .querySelector<HTMLElement>("[data-add-column-trigger]")
          ?.click();
      } else if (key === "Escape" && cursor !== null) {
        event.preventDefault();
        setCursor(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    board,
    draft,
    cursor,
    cursorCardId,
    flatCardIds,
    backlog,
    backlogColumnId,
    columnOrder,
    columnsById,
    filteredCardIds,
    onCardClick,
    readOnly,
    selection,
  ]);

  if (!board) return null;

  const draggedCard =
    draft?.mode === "card" ? board.cards[draft.activeCardId] : undefined;
  const draggedFrom = draggedCard
    ? board.columns.find((column) => column.cardIds.includes(draggedCard.id))
    : undefined;

  const activeCard =
    draft?.mode === "card" ? board.cards[draft.activeCardId] : undefined;
  const activeLabels = activeCard
    ? resolveLabels(activeCard.labelIds)
    : NO_LABELS;
  const activeColumn =
    draft?.mode === "column"
      ? board.columns.find((col) => col.id === draft.activeColumnId)
      : undefined;

  return (
    <DndContext
      sensors={isFiltering || readOnly ? NO_SENSORS : sensors}
      collisionDetection={collisionDetectionStrategy}
      accessibility={accessibility}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <div
        data-workspace-scroll="columns"
        onMouseUpCapture={(event) => {
          if (event.button === 0 && mouseFrame.current) {
            mouseRelease.current = { x: event.clientX, y: event.clientY };
          }
        }}
        onPointerDownCapture={() => {
          draggedPointer.current = false;
        }}
        onClickCapture={(event) => {
          // Keyboard and assistive activation have no click count.
          if (!draggedPointer.current || event.detail === 0) return;
          draggedPointer.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
        className="flex min-h-0 flex-1 items-stretch gap-3 overflow-x-auto pb-4"
        style={epics ? EPIC_THEME : undefined}
      >
        <p className="sr-only" role="status">
          {blockedNotice ?? ""}
        </p>
        <SortableContext
          items={columnOrder}
          strategy={horizontalListSortingStrategy}
        >
          {columnOrder.map((columnId) => {
            const column = columnsById.get(columnId);
            if (!column) return null;
            // A drag draft or an active filter overrides the column's own
            // order; otherwise the column renders its stored order.
            const override =
              draft?.mode === "card"
                ? draft.columns[column.id]
                : filteredCardIds?.[column.id];
            const workflowBlockedReason =
              draggedCard && draggedFrom && column.id !== draggedFrom.id
                ? (workflowBlockReason(
                    {
                      workflow: board.workflow,
                      card: draggedCard,
                      fromColumnId: draggedFrom.id,
                      fromTitle: draggedFrom.title,
                      target: column,
                      role,
                    },
                    t,
                  ) ?? undefined)
                : undefined;
            return (
              <ColumnView
                key={columnId}
                column={column}
                boardId={board.id}
                cards={resolveCards(column, override ?? column.cardIds)}
                labels={board.labels}
                backlog={
                  columnId === backlogColumnId ? displayedBacklog : undefined
                }
                epics={epics}
                isBacklog={columnId === backlogColumnId}
                epicCollapse={
                  columnId === backlogColumnId ? epicCollapse : undefined
                }
                getCard={
                  columnId === backlogColumnId && backlog ? getCard : undefined
                }
                onEpicAction={
                  columnId === backlogColumnId ? onEpicAction : undefined
                }
                linkIndex={linkIndex}
                overridden={override !== undefined}
                isFiltered={isFiltering}
                filterPending={filterPending}
                highlight={highlight}
                descriptionMatchIds={descriptionMatchIds}
                cursorCardId={cursorCardId}
                onCardClick={onCardClick}
                density={density}
                readOnly={readOnly}
                canAssign={canAssign}
                columnStyle={columnStyle}
                workflowBlockedReason={workflowBlockedReason}
                canDuplicateColumn={
                  board.columns.length < LIMITS.columnsPerBoard
                }
              />
            );
          })}
        </SortableContext>
        {readOnly ? null : (
          <AddColumnControl
            disabled={board.columns.length >= LIMITS.columnsPerBoard}
            disabledReason={t("limits.maxColumns", {
              limit: LIMITS.columnsPerBoard,
            })}
            onSubmit={addColumn}
          />
        )}
      </div>

      <DragOverlay className="pointer-events-none">
        {activeCard ? (
          <div
            data-testid="card-drag-overlay"
            className="rotate-3 cursor-grabbing"
          >
            <CardItem
              card={activeCard}
              labels={activeLabels}
              compact={density === "compact"}
            />
          </div>
        ) : activeColumn ? (
          <div
            data-column-accent={activeColumn.accent?.value ?? "none"}
            data-column-accent-type={activeColumn.accent?.type ?? "none"}
            data-column-accent-style={
              activeColumn.accent ? columnStyle : "none"
            }
            style={columnAccentVars(activeColumn.accent)}
            className={cn(
              "w-72 rotate-2 cursor-grabbing rounded-xl border border-primary/60 bg-card/95 p-3 shadow-xl backdrop-blur-sm",
              activeColumn.accent && "janosik-column-accent",
              activeColumn.accent && `janosik-column-accent-${columnStyle}`,
            )}
          >
            <div
              className={cn(
                "flex items-center justify-between gap-2",
                activeColumn.accent && "janosik-column-accent-head",
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden
                  className="janosik-column-accent-dotmark h-[7px] w-[7px] shrink-0 rounded-full"
                />
                <span className="janosik-column-accent-heading truncate text-ui-body font-semibold text-foreground">
                  {activeColumn.title}
                </span>
              </span>
              <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-hover px-1.5 text-ui-meta font-medium text-muted-foreground">
                {activeColumn.cardIds.length}
              </span>
            </div>
            <p className="mt-2 text-ui-meta text-muted-foreground">
              {tp("overlay.columnCardCount", activeColumn.cardIds.length)}
            </p>
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

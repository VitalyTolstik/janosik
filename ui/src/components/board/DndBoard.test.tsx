import { act, fireEvent, render, screen } from "@testing-library/react";
import { useMemo, type ComponentProps } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CollisionDetection,
  DragCancelEvent,
  DragEndEvent,
  DragOverEvent,
  DragStartEvent,
} from "@dnd-kit/core";
import { DndBoard } from "@/components/board/DndBoard";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { useEpicCollapse } from "@/hooks/use-epic-collapse";
import {
  BACKLOG_BODY_DROP_ID,
  buildBacklogRows,
  collectBacklogEpics,
  OTHER_CARDS_DROP_ID,
} from "@/utils/backlog-rows";
import { BoardProvider, useBoard } from "@/store/BoardContext";

/**
 * DndBoard orchestration (finding T-6): the real `handleDragStart/Over/End`
 * callbacks are captured off the rendered `DndContext` and driven directly —
 * `MouseSensor`/`TouchSensor`/`KeyboardSensor` still mount, but the pointer
 * geometry is supplied by the test. Covers cross-column drops (including an
 * EMPTY column, the B-6 regression) and column reordering.
 */

const dnd = vi.hoisted(() => ({
  handlers: {} as {
    collisionDetection?: CollisionDetection;
    onDragStart?: (event: DragStartEvent) => void;
    onDragOver?: (event: DragOverEvent) => void;
    onDragCancel?: (event: DragCancelEvent) => void;
    onDragEnd?: (event: DragEndEvent) => void;
  },
}));

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/core")>();
  return {
    ...actual,
    DndContext: (props: ComponentProps<typeof actual.DndContext>) => {
      dnd.handlers = {
        collisionDetection: props.collisionDetection,
        onDragStart: props.onDragStart,
        onDragOver: props.onDragOver,
        onDragCancel: props.onDragCancel,
        onDragEnd: props.onDragEnd,
      };
      return <actual.DndContext {...props} />;
    },
  };
});

function startDrag(id: string, type: "card" | "column") {
  act(() =>
    dnd.handlers.onDragStart?.({
      activatorEvent: new MouseEvent("mousedown"),
      active: { id, data: { current: { type } } },
    } as unknown as DragStartEvent),
  );
}

function dragOver(activeId: string, overId: string) {
  act(() =>
    dnd.handlers.onDragOver?.({
      active: { id: activeId, rect: { current: { translated: null } } },
      over: { id: overId, rect: { top: 0, height: 10 } },
    } as unknown as DragOverEvent),
  );
}

function drop(activeId: string, overId: string | number) {
  act(() =>
    dnd.handlers.onDragEnd?.({
      active: { id: activeId, rect: { current: { translated: null } } },
      over: { id: overId, rect: { top: 0, height: 10 } },
    } as unknown as DragEndEvent),
  );
}

function seedBoard(withEpic = false) {
  localStorage.setItem(
    "janosik-boards",
    JSON.stringify([
      {
        id: "b-1",
        title: "DnD",
        columns: [
          {
            id: "col-1",
            title: "To do",
            cardIds: ["card-1", "card-2"],
            createdAt: 1,
          },
          { id: "col-2", title: "Doing", cardIds: ["card-3"], createdAt: 2 },
          { id: "col-3", title: "Empty", cardIds: [], createdAt: 3 },
        ],
        ...(withEpic
          ? {
              epics: [
                {
                  id: "card-1",
                  title: "Epic",
                  position: 0,
                  status: "active",
                  color: "rose",
                  createdAt: 1,
                  updatedAt: 1,
                },
              ],
            }
          : {}),
        cards: Object.fromEntries(
          ["card-1", "card-2", "card-3"].map((id) => [
            id,
            {
              id,
              title: id,
              ...(withEpic && id === "card-2" ? { epicId: "card-1" } : {}),
              labelIds: [],
              createdAt: 1,
              updatedAt: 1,
            },
          ]),
        ),
        labels: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]),
  );
}

function BoardProbe() {
  const { board } = useBoard();
  const snapshot = board
    ? {
        columnOrder: board.columns.map((col) => col.id),
        membership: Object.fromEntries(
          Object.values(board.cards).map((card) => [card.id, card.epicId]),
        ),
        cardIds: Object.fromEntries(
          board.columns.map((col) => [col.id, col.cardIds]),
        ),
      }
    : null;
  return <pre data-testid="board-probe">{JSON.stringify(snapshot)}</pre>;
}

function EpicBoard() {
  const { board } = useBoard();
  const collapse = useEpicCollapse(board?.id, "local", board?.epics);
  const epics = useMemo(
    () => (board ? collectBacklogEpics(board) : undefined),
    [board],
  );
  const backlog =
    board && epics
      ? buildBacklogRows(
          epics,
          board.cards,
          board.columns[0].cardIds,
          collapse,
          false,
          undefined,
          false,
        )
      : undefined;
  return (
    <DndBoard
      onCardClick={() => {}}
      epics={epics}
      backlog={backlog}
      epicCollapse={collapse}
    />
  );
}

function renderBoard(
  withEpic = false,
  onCardClick: (id: string) => void = () => {},
) {
  render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/board/b-1"]}>
                <ToastProvider>
                  <BoardProvider>
                    {withEpic ? (
                      <EpicBoard />
                    ) : (
                      <DndBoard onCardClick={onCardClick} />
                    )}
                    <BoardProbe />
                  </BoardProvider>
                </ToastProvider>
              </MemoryRouter>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

function snapshot() {
  return JSON.parse(
    screen.getByTestId("board-probe").textContent ?? "null",
  ) as {
    columnOrder: string[];
    membership: Record<string, string>;
    cardIds: Record<string, string[]>;
  };
}

describe("DndBoard drag orchestration (T-6)", () => {
  beforeEach(() => {
    localStorage.clear();
    seedBoard();
    dnd.handlers = {};
  });

  it.each([
    ["card-1", "Empty", 465, "col-3", ["card-1"]],
    ["card-2", "Empty", 465, "col-3", ["card-1"]],
    ["card-1", "Doing", 265, "col-2", ["card-1", "card-3"]],
  ] as const)(
    "uses the final mouse position over %s → %s before the next frame",
    (stale, title, x, columnId, expected) => {
      renderBoard();
      startDrag("card-1", "card");
      const box = (left: number, top: number, height: number) => ({
        left,
        right: left + 180,
        width: 180,
        top,
        bottom: top + height,
        height,
      });
      const rectangles = new Map([
        ["col-1", box(0, 0, 400)],
        ["col-2", box(200, 0, 400)],
        ["col-3", box(400, 0, 400)],
        ["card-1", box(0, 20, 70)],
        ["card-2", box(0, 100, 70)],
        ["card-3", box(200, 20, 70)],
      ]);
      const rect = rectangles.get(stale)!;
      dnd.handlers.collisionDetection?.({
        active: { id: "card-1" },
        collisionRect: rect,
        droppableRects: rectangles,
        droppableContainers: [...rectangles.keys()].map((id) => ({ id })),
        pointerCoordinates: { x: 65, y: rect.top + 30 },
      } as unknown as Parameters<CollisionDetection>[0]);
      fireEvent.mouseUp(screen.getByText(title), { clientX: x, clientY: 50 });
      drop("card-1", stale);
      expect(snapshot().cardIds[columnId]).toEqual(expected);
      expect(snapshot().cardIds["col-1"]).toEqual(["card-2"]);
    },
  );

  it("ignores a release on another row after Escape but accepts new gestures", () => {
    const open = vi.fn();
    renderBoard(false, open);
    startDrag("card-1", "card");
    act(() => dnd.handlers.onDragCancel?.({} as DragCancelEvent));
    fireEvent.click(screen.getByText("card-2"), { detail: 1 });
    expect(open).not.toHaveBeenCalled();

    // The browser may omit the release click altogether.
    startDrag("card-1", "card");
    drop("card-1", "card-1");
    const target = screen.getByText("card-2");
    fireEvent.click(target, { detail: 0 });
    fireEvent.pointerDown(target);
    fireEvent.click(target, { detail: 1 });
    expect(open.mock.calls).toEqual([["card-2"], ["card-2"]]);
  });

  it("resolves a tile independently of card ids and detaches only on a Backlog drop", () => {
    seedBoard(true);
    renderBoard(true);
    startDrag("card-3", "card");
    drop("card-3", 1);
    expect(snapshot().cardIds["col-1"]).toEqual(["card-1", "card-2", "card-3"]);
    expect(snapshot().membership["card-3"]).toBe("card-1");

    startDrag("card-3", "card");
    drop("card-3", "card-2");
    expect(snapshot().membership["card-3"]).toBe("card-1");

    startDrag("card-3", "card");
    drop("card-3", "col-2");
    expect(snapshot().cardIds["col-2"]).toEqual(["card-3"]);
    expect(snapshot().membership["card-3"]).toBe("card-1");

    startDrag("card-2", "card");
    drop("card-2", "card-1");
    expect(snapshot().membership["card-2"]).toBeUndefined();
    expect(snapshot().membership["card-3"]).toBe("card-1");
  });

  it.each([OTHER_CARDS_DROP_ID, BACKLOG_BODY_DROP_ID, "card-1"])(
    "detaches a Doing child dropped on Backlog ordinary target %s",
    (target) => {
      seedBoard(true);
      renderBoard(true);
      startDrag("card-2", "card");
      drop("card-2", "col-2");
      expect(snapshot().membership["card-2"]).toBe("card-1");
      startDrag("card-2", "card");
      if (typeof target === "string") dragOver("card-2", target);
      drop("card-2", target);
      expect(snapshot().cardIds["col-1"]).toContain("card-2");
      expect(snapshot().membership["card-2"]).toBeUndefined();
    },
  );

  it("moves a card into another column", () => {
    renderBoard();
    startDrag("card-1", "card");
    dragOver("card-1", "card-3");
    drop("card-1", "card-3");

    const state = snapshot();
    expect(state.cardIds["col-1"]).toEqual(["card-2"]);
    expect(state.cardIds["col-2"]).toContain("card-1");
  });

  it("moves a card into an EMPTY column when dropping on the column body (B-6)", () => {
    renderBoard();
    startDrag("card-1", "card");
    // No dragOver geometry trickery: a fast drop reports the column itself.
    dragOver("card-1", "col-3");
    drop("card-1", "col-3");

    const state = snapshot();
    expect(state.cardIds["col-1"]).toEqual(["card-2"]);
    expect(state.cardIds["col-3"]).toEqual(["card-1"]);
  });

  it("reorders columns by dragging a column header", () => {
    renderBoard();
    startDrag("col-1", "column");
    dragOver("col-1", "col-2");
    drop("col-1", "col-2");

    expect(snapshot().columnOrder).toEqual(["col-2", "col-1", "col-3"]);
  });
});

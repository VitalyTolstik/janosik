import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import type { BoardView } from "@/components/board/ViewSwitcher";
import {
  useBoardDensity,
  type BoardDensityControls,
} from "@/hooks/use-board-density";

const VIEW_STORAGE_KEY = "janosik-board-view";

function readStoredView(): BoardView {
  try {
    const stored = localStorage.getItem(VIEW_STORAGE_KEY);
    if (stored === "calendar" || stored === "table" || stored === "watch") {
      return stored;
    }
  } catch {
    /* storage unavailable — the default view applies */
  }
  return "board";
}

const BoardViewContext = createContext<
  | (BoardDensityControls & {
      view: BoardView;
      setView: (view: BoardView) => void;
      openFiltersRef: RefObject<() => void>;
    })
  | null
>(null);

export function BoardViewProvider({
  children,
  boardId,
}: {
  children: ReactNode;
  boardId?: string;
}) {
  const [selection, setSelection] = useState(() => ({
    boardId,
    view: readStoredView(),
    views: new Map<string, BoardView>(),
  }));
  const view =
    (boardId ? selection.views.get(boardId) : undefined) ?? selection.view;
  if (boardId !== selection.boardId) {
    const views = new Map(selection.views);
    if (selection.boardId) views.set(selection.boardId, selection.view);
    setSelection({ boardId, view, views });
  }
  const setView = useCallback((next: BoardView) => {
    setSelection((previous) => {
      if (previous.view === next) return previous;
      const views = new Map(previous.views);
      if (previous.boardId) views.set(previous.boardId, next);
      return { ...previous, view: next, views };
    });
  }, []);
  const { density, setDensity, toggleDensity } = useBoardDensity();
  const openFiltersRef = useRef<() => void>(null);
  const controls = useMemo(
    () => ({
      view,
      setView,
      density,
      setDensity,
      toggleDensity,
      openFiltersRef,
    }),
    [view, setView, density, setDensity, toggleDensity],
  );

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, view);
    } catch {
      /* storage unavailable — the choice only lasts the session */
    }
  }, [view]);

  return (
    <BoardViewContext.Provider value={controls}>
      {children}
    </BoardViewContext.Provider>
  );
}

export function useBoardView() {
  const controls = useContext(BoardViewContext);
  if (controls === null) throw new Error("Missing BoardViewProvider");
  return controls;
}

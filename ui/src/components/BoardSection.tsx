import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { failureRequestId } from "@/utils/failure-diagnostics";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { FileQuestion, Layers } from "lucide-react";
import { epicOf, formatEpicIssueKey, type Epic } from "@janosik/shared";

import { api, ApiError, isApiEnabled } from "@/api/client";
import { FilterBar, FilterExtras } from "@/components/board/FilterBar";
import { DndBoard } from "@/components/board/DndBoard";
import { useEpicCollapse } from "@/hooks/use-epic-collapse";
import { useElementWidth } from "@/hooks/use-element-width";
import { buildBacklogRows, collectBacklogEpics } from "@/utils/backlog-rows";
// Calendar/table render only after a view switch — lazy chunks (TASK-34).
import {
  CalendarView,
  TableView,
  WatchView,
} from "@/components/board/views-lazy";
import {
  BulkActionBar,
  BoardSelectionToggle,
} from "@/components/board/BulkActionBar";
import { CardDialog } from "@/components/board/CardDialog";
import { AttachmentPanel } from "@/components/board/AttachmentPanel";
import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { EpicCreateDialog } from "@/components/board/EpicCreateDialog";
import {
  EpicDetailDialog,
  type EpicDetailPrompt,
} from "@/components/board/EpicDetailDialog";
import type { EpicFormValues } from "@/components/board/EpicForm";
import { EpicListWorkspacePanel } from "@/components/board/EpicListPopover";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { Button } from "@/components/ui/button";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { useBoardView } from "@/components/board/BoardViewProvider";
import { CommentHistoryDialog } from "@/components/board/CommentHistoryDialog";
import { useBoardSearch } from "@/components/workspace/use-board-search";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import {
  clearBoardScreen,
  clearCardScreen,
  COMMENT_HISTORY,
  readSearchUnderlay,
  readWorkspaceRoute,
} from "@/components/workspace/workspace-route";
import { ViewSwitcher } from "@/components/board/ViewSwitcher";
import { BoardAppearanceMenu } from "@/components/board/BoardAppearanceMenu";
import { BoardToolbarOverflow } from "@/components/board/BoardToolbarOverflow";
import { SavedViewsMenuBoundary } from "@/components/board/SavedViewsMenuBoundary";
import { loadSavedViewsMenu } from "@/components/board/saved-views-loader";
import { ArchivedBoardNotice } from "@/components/board/ArchivedBoardNotice";
import { useToast } from "@/components/Toast";
import { useBoardBackground } from "@/hooks/use-board-background";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  EPIC_CREATE_PARAM,
  EPIC_DETAIL_PARAM,
  EPIC_LIST_PARAM,
  routes,
} from "@/routes";
import { useAuth } from "@/auth/AuthContext";
import { useBoard } from "@/store/BoardContext";
import { useBoardMembersList } from "@/store/board-live";
import { unhydratedEpicProgress } from "@/store/read-model";
import { CardSelectionProvider } from "@/store/board-selection";
import { boardBackgroundById } from "@/types/board-background";
import { cardReferenceTitle, hasCard } from "@/utils/card-nav";
import type { EpicCopyAction, EpicSurfaceHandler } from "@/utils/epic-actions";
import { appShareUrl } from "@/utils/app-path";
import { copyText, privateMarkdownLink } from "@/utils/clipboard";
import { createId } from "@/utils/id";
import {
  filterCardIds,
  indexEpicTitlesByCard,
  isFilterActive,
  readFilterParams,
  resolveFilterChange,
  writeFilterParams,
  type FilterChange,
} from "@/utils/filter";
import { copySearchParamsWithoutLanguageHandoff } from "@/utils/search-params";

/**
 * Quiet period before the board filter asks the server about text the board
 * aggregate cannot see (comments, attachment names). The local narrowing is
 * instant; this only adds the extra hits.
 */
const SERVER_FILTER_DEBOUNCE_MS = 250;

/** Stable empty map so the epic list can open on a board without epics. */
const NO_EPICS = new Map<string, never>();

/**
 * The saved-views menu and its storage/sanitizer live in their own chunk: the
 * menu is secondary chrome, and its ~5 KB gzip was the last thing pushing the
 * initial critical path against its 300 KB budget. The fallback reserves the
 * exact 32/44 px trigger slot so the FilterBar never shifts when it arrives.
 */
const SavedViewsMenu = lazy(() =>
  loadSavedViewsMenu().then((module) => ({
    default: module.SavedViewsMenu,
  })),
);
const SAVED_VIEWS_FALLBACK = (
  <div
    aria-hidden
    data-testid="saved-views-menu-placeholder"
    className="size-11 shrink-0 lg:size-8"
  />
);
// Five 44px targets, a 52px view switcher and five 3px gaps.
const FULL_TOOLBAR_MIN_WIDTH = 287;

/**
 * BoardSection — renders the active board in the chosen view (kanban strip,
 * calendar by due dates, or flat table), wrapped with a filter toolbar.
 * The filter state lives here so the toolbar and every view see it; the
 * open-card dialog lives here too, so a card deep-link (?card=) opens it
 * from any view. The chosen board background fills the whole area behind
 * the view. The board title lives in the header (BoardTitle) — nothing is
 * duplicated here.
 */
export function BoardSection() {
  const {
    board,
    roleOf,
    loadCardDetail,
    readModelPartial,
    retryReadModel,
    dispatch,
    addCard,
  } = useBoard();
  const { user } = useAuth();
  // Undefined until the roster loads — never `[]` as "loaded": the saved-view
  // drift pass would otherwise treat every assignee as deleted.
  const members = useBoardMembersList(board?.id);
  const savedViewAssigneeIds = useMemo(
    () =>
      members.length > 0 ? members.map((member) => member.userId) : undefined,
    [members],
  );
  const savedViewsUserId = user?.id ?? "local";
  const { t, tp } = useI18n();
  const toast = useToast();
  const { background } = useBoardBackground();
  // The filter lives in the URL (TASK-162 review, F-02): a reload, a shared
  // link and browser Back/Forward all carry the same filtered view. Writes
  // use `replace` so typing a query does not fill the history with a step per
  // keystroke; the open-card param (`?card=`) is preserved by the serializer.
  const [searchParams, setSearchParams] = useBoardSearch(board?.id);
  const location = useLocation();
  const navigate = useNavigate();
  const workspace = useOptionalWorkspacePanel();
  const { state: locationState } = location;
  const screen = useMemo(() => readWorkspaceRoute(location).screen, [location]);
  const cardScreen = useMemo(
    () =>
      screen?.kind === "search" ? readSearchUnderlay(location)?.screen : screen,
    [location, screen],
  );
  const searchOpen = screen?.kind === "search";
  // A routed workspace panel is what makes the card a panel screen. A
  // standalone BoardSection (public view, tests) keeps the centered dialog.
  const routedWorkspace = workspace?.routed !== undefined;
  // The shell can route a new screen even when no panel is open yet: `+ Epic`
  // and the tile menu must enter the panel, not fall back to a centered dialog.
  const workspaceShell = workspace !== null;
  const historyId =
    routedWorkspace && cardScreen?.kind === "comment-history"
      ? cardScreen.id
      : null;
  const attachmentId =
    routedWorkspace && cardScreen?.kind === "attachment" ? cardScreen.id : null;
  const boardLoaded = board !== undefined;
  const boardEpics = board?.epics;
  const knownEpicIds = useMemo(
    () =>
      boardLoaded ? new Set((boardEpics ?? []).map(({ id }) => id)) : undefined,
    [boardLoaded, boardEpics],
  );
  const filter = useMemo(
    () => readFilterParams(searchParams, knownEpicIds),
    [searchParams, knownEpicIds],
  );
  // The URL is the source of truth, but the router applies it in a transition:
  // until that render lands, `filter` above is stale. Two quick facet picks
  // (or a facet pick followed by typing) would otherwise compute from the
  // same old prop and the later write would silently drop the earlier facet.
  // This ref holds the last filter written or observed, so every update
  // composes on top of it. A layout effect, not a passive one: the router
  // applies URL writes in a transition, and a delayed passive effect from an
  // older URL render would otherwise overwrite the optimistic ref, making the
  // next facet pick silently drop the newer facet.
  const filterRef = useRef(filter);
  useLayoutEffect(() => {
    filterRef.current = filter;
  }, [filter]);
  const setFilter = useCallback(
    (change: FilterChange) => {
      const next = resolveFilterChange(change, filterRef.current);
      filterRef.current = next;
      setSearchParams((current) => writeFilterParams(next, current), {
        replace: true,
      });
    },
    [setSearchParams],
  );
  const { view, setView, density, openFiltersRef } = useBoardView();
  // JC-130 follow-up: the toolbar's compact ladder keys off the row's own
  // width, not the viewport — the workspace side panel narrows this container
  // without changing the viewport, and a viewport-sized row would overflow
  // behind the panel (clipped by the workspace, controls unreachable).
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolbarWidth = useElementWidth(toolbarRef);
  const active = isFilterActive(filter);
  const serverMode = isApiEnabled();
  const query = filter.query.trim();
  // Comment/attachment ids matched by the server for exactly this query.
  // The query is stored with the ids so a pending response can never leak
  // into the next query: a mismatch shows nothing, not the previous hits.
  const [serverMatch, setServerMatch] = useState<{
    boardId: string;
    query: string;
    cardIds: ReadonlySet<string>;
    /** TASK-200.9: cards the server matched in their description body. */
    descriptionIds: ReadonlySet<string>;
    issueKeyCardId?: string;
  } | null>(null);

  const boardId = board?.id;
  useEffect(() => {
    if (!serverMode || boardId === undefined || query === "") return;
    let alive = true;
    const timer = setTimeout(() => {
      api
        .searchBoardCards(boardId, query, { includeMatches: true })
        .then((result) => {
          if (!alive) return;
          setServerMatch({
            boardId,
            query,
            cardIds: new Set(result.cardIds),
            issueKeyCardId: result.matches.find(
              (match) => match.matchIn === "issueKey",
            )?.cardId,
            // Summary cards have no body: only the server can say that the
            // text hit is in the description rather than a checklist item.
            descriptionIds: new Set(
              result.matches
                .filter((match) => match.matchIn === "description")
                .map((match) => match.cardId),
            ),
          });
        })
        .catch(() => {
          // Search is an enhancement: an old server without the route or a
          // transient failure keeps the local filter working (no toast).
          // Resolve the query with no extra ids so the UI leaves its pending
          // state and can show the truthful local-only result.
          if (alive) {
            setServerMatch({
              boardId,
              query,
              cardIds: new Set<string>(),
              descriptionIds: new Set<string>(),
            });
          }
        });
    }, SERVER_FILTER_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [serverMode, boardId, query]);

  const serverPending =
    serverMode &&
    boardId !== undefined &&
    query !== "" &&
    (serverMatch === null ||
      serverMatch.boardId !== boardId ||
      serverMatch.query !== query);
  const serverCardIds =
    serverMatch !== null &&
    serverMatch.boardId === board?.id &&
    serverMatch.query === query &&
    query !== ""
      ? serverMatch.cardIds
      : undefined;
  const serverDescriptionIds =
    serverMatch !== null &&
    serverMatch.boardId === board?.id &&
    serverMatch.query === query &&
    query !== ""
      ? serverMatch.descriptionIds
      : undefined;

  // A read-model board keeps only the summary pages it has streamed. An exact
  // key hit can point at a card outside those pages; load just that card so
  // the filter can render it instead of silently dropping the server hit.
  const exactKeyCardId =
    serverCardIds === undefined ? undefined : serverMatch?.issueKeyCardId;
  useEffect(() => {
    if (
      !boardId ||
      exactKeyCardId === undefined ||
      board?.cards[exactKeyCardId] !== undefined
    )
      return;
    void loadCardDetail(boardId, exactKeyCardId).catch(() => undefined);
  }, [boardId, board?.cards, exactKeyCardId, loadCardDetail]);

  const epicTitleByCard = useMemo(
    () => indexEpicTitlesByCard(board?.cards ?? {}, board?.epics ?? []),
    [board?.cards, board?.epics],
  );
  const filteredIds = useMemo(() => {
    if (!active || !board) return null;
    return filterCardIds(
      Object.fromEntries(board.columns.map((col) => [col.id, col.cardIds])),
      board.cards,
      filter,
      Date.now(),
      board.labels,
      serverCardIds,
      epicTitleByCard,
      board.workflow,
    );
  }, [active, board, filter, serverCardIds, epicTitleByCard]);

  const readOnly =
    board !== undefined &&
    (roleOf(board.id) === "VIEWER" || board.archivedAt !== undefined);
  const epicCollapse = useEpicCollapse(
    board?.id,
    savedViewsUserId,
    board?.epics,
  );
  const epics = useMemo(
    () =>
      board?.epics?.length
        ? collectBacklogEpics(board, unhydratedEpicProgress(board))
        : undefined,
    [board],
  );
  const backlogColumn = board?.columns[0];
  const filteredMatches = useMemo(
    () =>
      filteredIds ? new Set(Object.values(filteredIds).flat()) : undefined,
    [filteredIds],
  );
  const backlog = useMemo(
    () =>
      view === "board" && board && backlogColumn && epics
        ? buildBacklogRows(
            epics,
            board.cards,
            filteredIds?.[backlogColumn.id] ?? backlogColumn.cardIds,
            epicCollapse,
            density === "compact",
            filteredMatches,
            readOnly,
          )
        : undefined,
    [
      view,
      board,
      backlogColumn,
      epics,
      filteredIds,
      epicCollapse,
      density,
      filteredMatches,
      readOnly,
    ],
  );
  const [creatingEpic, setCreatingEpic] = useState(false);
  const [epicConfirm, setEpicConfirm] = useState<{
    kind: "complete" | "delete";
    epicId: string;
  } | null>(null);
  const [epicBusy, setEpicBusy] = useState(false);
  const [epicPrompt, setEpicPrompt] = useState<EpicDetailPrompt | null>(null);
  const epicPromptNonce = useRef(0);
  const previousEpicParam = useRef<string | null>(null);
  const epicFocus = useRef<HTMLElement | null>(null);
  const epicConfirmFocus = useRef<HTMLElement | null>(null);
  const epicDetailOpener = useRef<{
    epicId: string;
    target: HTMLElement;
  } | null>(null);
  const [epicChildOpeners, setEpicChildOpeners] = useState(
    () => new Map<string, string>(),
  );
  // Scopes the epic-list filter snapshot to this board mount, so a fresh page
  // load never inherits a filter from a previous mount; Back within the panel
  // keeps the same instance and history key.
  const epicPanelInstance = useId();
  // A card link takes precedence if an address explicitly contains both IDs.
  const epicParam = screen?.kind === "epic" ? screen.id : null;
  const detailEntry = epicParam === null ? undefined : epics?.get(epicParam);
  const epicCreateScreen = screen?.kind === "epic-create";
  const closeEpicDetail = useCallback(() => {
    setSearchParams(
      (current) => {
        const next = copySearchParamsWithoutLanguageHandoff(current);
        next.delete(EPIC_DETAIL_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);
  const openEpicList = useCallback(
    (newTab = false) => {
      if (!board) return;
      if (newTab) {
        window.open(
          appShareUrl(routes.epicList(board.id)),
          "_blank",
          "noopener,noreferrer",
        );
        return;
      }
      setSearchParams((current) => {
        const next = clearBoardScreen(
          copySearchParamsWithoutLanguageHandoff(current),
        );
        next.set(EPIC_LIST_PARAM, "1");
        return next;
      });
    },
    [board, setSearchParams],
  );
  const openEpicCreate = useCallback(() => {
    if (!board || readOnly) return;
    setSearchParams((current) => {
      const next = clearBoardScreen(
        copySearchParamsWithoutLanguageHandoff(current),
      );
      next.set(EPIC_LIST_PARAM, "1");
      next.set(EPIC_CREATE_PARAM, "1");
      return next;
    });
  }, [board, readOnly, setSearchParams]);
  const closeEpicCreate = useCallback(() => {
    setSearchParams(
      (current) => {
        const next = copySearchParamsWithoutLanguageHandoff(current);
        next.delete(EPIC_CREATE_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);

  const missingEpicRef = useRef<string | null>(null);
  useEffect(() => {
    if (epicParam === null || detailEntry) {
      missingEpicRef.current = null;
    } else if (
      !routedWorkspace &&
      boardLoaded &&
      missingEpicRef.current !== epicParam
    ) {
      missingEpicRef.current = epicParam;
      toast.error(t("epic.notFound"));
      closeEpicDetail();
    }
  }, [
    boardLoaded,
    closeEpicDetail,
    detailEntry,
    epicParam,
    routedWorkspace,
    t,
    toast,
  ]);

  /**
   * The tile (or its menu trigger) is unmounted when an epic moves to the
   * collapsed Completed fold or is deleted, so a plain focus restore lands on
   * `<body>`. Fall back to the surviving epic chrome nearest the change.
   */
  const restoreEpicFocus = useCallback(() => {
    const target = epicConfirmFocus.current;
    if (target?.isConnected) {
      target.focus({ preventScroll: true });
      return;
    }
    // A status change can replace the footer button that opened the confirm
    // while the detail modal is still open. Keep focus inside that modal.
    const detailDialog = document.querySelector<HTMLElement>(
      '[data-testid="epic-detail-dialog"][data-state="open"]',
    );
    const detailControl = detailDialog?.querySelector<HTMLElement>(
      '[data-testid="dialog-close"]',
    );
    if (detailControl !== null && detailControl !== undefined) {
      detailControl.focus({ preventScroll: true });
      return;
    }
    const fallback =
      document.querySelector<HTMLElement>(
        '[data-testid="epic-completed-fold"]',
      ) ??
      document.querySelector<HTMLElement>('[data-testid="epic-new-trigger"]') ??
      document.querySelector<HTMLElement>(
        '[data-testid="epic-list-trigger"]',
      ) ??
      document.querySelector<HTMLElement>('[data-testid="board-main"]');
    fallback?.focus({ preventScroll: true });
  }, []);

  /** Return focus to an epic tile that survived a status change. */
  const restoreEpicTileFocus = useCallback(
    (epicId: string) => {
      const tile = Array.from(
        document.querySelectorAll<HTMLElement>("[data-epic-id]"),
      ).find((element) => element.dataset.epicId === epicId);
      const control =
        tile?.querySelector<HTMLElement>('[data-testid="epic-tile-menu"]') ??
        tile?.querySelector<HTMLElement>("button[aria-expanded]");
      if (control !== null && control !== undefined) {
        control.focus({ preventScroll: true });
        // The tile can be restored above the backlog scrollport: preventScroll
        // keeps the old completed-fold offset, leaving the focused menu mostly
        // clipped. Reveal the whole tile, then keep the control focused.
        tile?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        return;
      }
      restoreEpicFocus();
    },
    [restoreEpicFocus],
  );

  // Closing a panel detail restores the focus origin captured by
  // useWorkspaceNavigation. A completed epic can move into the collapsed fold
  // (or be replaced by its reopened tile), so that DOM origin may be gone.
  // This second pass lands on the surviving tile/menu for the closed epic.
  useEffect(() => {
    const previous = previousEpicParam.current;
    previousEpicParam.current = epicParam;
    if (
      previous === null ||
      epicParam !== null ||
      screen !== null ||
      !workspaceShell
    )
      return;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        // useWorkspaceNavigation already restored a surviving opener (the
        // list chip, a tile menu, ...). Only replace its generic board-main
        // fallback when the epic's own tile survived elsewhere.
        const active = document.activeElement;
        if (
          active instanceof HTMLElement &&
          active !== document.body &&
          active.getAttribute("data-testid") !== "board-main"
        )
          return;
        restoreEpicTileFocus(previous);
      });
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [epicParam, restoreEpicTileFocus, screen, workspaceShell]);

  const requestEpicConfirm = useCallback(
    (
      kind: "complete" | "delete",
      epicId: string,
      focus?: HTMLElement | null,
    ) => {
      epicConfirmFocus.current =
        focus ??
        (document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
      setEpicConfirm({ kind, epicId });
    },
    [],
  );

  const createEpic = useCallback(
    async (values: EpicFormValues): Promise<string | null> => {
      if (!board || readOnly) return null;
      const at = Date.now();
      const epic: Epic = {
        id: createId(),
        title: values.title,
        color: "rose",
        status: "active",
        position: 0,
        createdAt: at,
        updatedAt: at,
        ...(values.description !== undefined
          ? { description: values.description }
          : {}),
        ...(values.ownerId !== undefined ? { ownerId: values.ownerId } : {}),
        ...(values.startDate !== undefined
          ? { startDate: values.startDate }
          : {}),
        ...(values.dueDate !== undefined ? { dueDate: values.dueDate } : {}),
      };
      setEpicBusy(true);
      try {
        const result = dispatch({
          type: "ADD_EPIC",
          boardId: board.id,
          epic,
          at,
        });
        const created = result === undefined ? true : await result;
        if (!created) return null;
        const firstColumn = board.columns[0];
        if (values.firstSubtask && firstColumn) {
          addCard(
            firstColumn.id,
            values.firstSubtask,
            undefined,
            undefined,
            epic.id,
          );
        }
        return epic.id;
      } catch {
        return null;
      } finally {
        setEpicBusy(false);
      }
    },
    [addCard, board, dispatch, readOnly],
  );

  const createEpicInPanel = useCallback(
    async (values: EpicFormValues) => {
      const epicId = await createEpic(values);
      if (epicId === null) return false;
      // Replace the create entry so Back from the new detail returns to the
      // list (or the board when create was opened from `+ Epic`).
      setEpicPrompt(null);
      setSearchParams(
        (current) => {
          const next = clearBoardScreen(
            copySearchParamsWithoutLanguageHandoff(current),
          );
          next.set(EPIC_DETAIL_PARAM, epicId);
          return next;
        },
        { replace: true },
      );
      return true;
    },
    [createEpic, setSearchParams],
  );

  const saveEpic = useCallback(
    async (epicId: string, values: EpicFormValues): Promise<boolean> => {
      if (!board || readOnly) return false;
      try {
        const result = dispatch({
          type: "UPDATE_EPIC",
          boardId: board.id,
          epicId,
          title: values.title,
          description: values.description ?? null,
          ownerId: values.ownerId ?? null,
          startDate: values.startDate ?? null,
          dueDate: values.dueDate ?? null,
          at: Date.now(),
        });
        return result === undefined ? true : await result;
      } catch {
        return false;
      }
    },
    [board, dispatch, readOnly],
  );

  const setEpicStatus = useCallback(
    (epicId: string, status: "active" | "completed") => {
      if (!board || readOnly) return;
      void dispatch({
        type: "SET_EPIC_STATUS",
        boardId: board.id,
        epicId,
        status,
        at: Date.now(),
      });
    },
    [board, dispatch, readOnly],
  );

  const deleteEpic = useCallback(
    (epicId: string) => {
      if (!board || readOnly) return;
      const wasOpen = epicParam === epicId;
      if (wasOpen) missingEpicRef.current = epicId;
      void dispatch({
        type: "DELETE_EPIC",
        boardId: board.id,
        epicId,
        at: Date.now(),
      });
      if (!wasOpen) return;
      setEpicPrompt(null);
      if (routedWorkspace) {
        // Do not leave a dangling `?epic=` on a deleted entity: settle on the
        // list so the result and undo remain in the same panel.
        setSearchParams(
          (current) => {
            const next = clearBoardScreen(
              copySearchParamsWithoutLanguageHandoff(current),
            );
            next.set(EPIC_LIST_PARAM, "1");
            return next;
          },
          { replace: true },
        );
      } else {
        closeEpicDetail();
      }
    },
    [
      board,
      closeEpicDetail,
      dispatch,
      epicParam,
      readOnly,
      routedWorkspace,
      setSearchParams,
    ],
  );

  const copyEpicLink = useCallback(
    async (epicId: string, action: EpicCopyAction = "copy-link") => {
      if (!board) return false;
      const epic = epicOf(board, epicId);
      const key =
        epic?.issueNumber === undefined
          ? undefined
          : formatEpicIssueKey(epic.issueNumber);
      const url = appShareUrl(routes.epic(board.id, epicId, epic?.issueNumber));
      const keyOnly = action === "copy-key";
      const value = keyOnly
        ? key
        : action === "copy-named-link" && epic
          ? privateMarkdownLink(
              [key, cardReferenceTitle(epic.title, key)]
                .filter(Boolean)
                .join(" · "),
              url,
            )
          : url;
      if (value === undefined) return false;
      const copied = await copyText(value);
      if (copied)
        toast.success(t(keyOnly ? "epic.keyCopied" : "epic.linkCopied"));
      else toast.error(t(keyOnly ? "epic.keyCopyError" : "epic.linkCopyError"));
      return copied;
    },
    [board, t, toast],
  );

  const handleEpicAction = useCallback<EpicSurfaceHandler>(
    (action, epicId, focus) => {
      if (action === "open-list" || action === "open-list-new-tab") {
        openEpicList(action === "open-list-new-tab");
        return;
      }
      if (action === "create") {
        if (readOnly) return;
        if (workspaceShell) {
          openEpicCreate();
        } else {
          epicFocus.current = focus;
          setCreatingEpic(true);
        }
        return;
      }
      if (boardId === undefined || epicId === null) return;
      if (
        action === "copy-link" ||
        action === "copy-key" ||
        action === "copy-named-link"
      ) {
        void copyEpicLink(epicId, action);
        return;
      }
      if (action === "open-new-tab") {
        const issueNumber = board
          ? epicOf(board, epicId)?.issueNumber
          : undefined;
        window.open(
          appShareUrl(routes.epic(boardId, epicId, issueNumber)),
          "_blank",
          "noopener,noreferrer",
        );
        return;
      }
      if (action === "open" || action === "edit") {
        epicDetailOpener.current = focus ? { epicId, target: focus } : null;
        setSearchParams(
          (current) => {
            const next = clearBoardScreen(
              copySearchParamsWithoutLanguageHandoff(current),
            );
            next.set(EPIC_DETAIL_PARAM, epicId);
            return next;
          },
          { state: action === "edit" ? { editEpic: epicId } : null },
        );
        return;
      }
      if (readOnly) return;
      if (action === "complete" || action === "delete") {
        if (workspaceShell) {
          // The tile menu asks the panel to show its inline confirmation. Open
          // the detail first when it is not already the active screen.
          epicPromptNonce.current += 1;
          setEpicPrompt({
            epicId,
            kind: action,
            nonce: epicPromptNonce.current,
          });
          if (epicParam !== epicId) {
            setSearchParams((current) => {
              const next = clearBoardScreen(
                copySearchParamsWithoutLanguageHandoff(current),
              );
              next.set(EPIC_DETAIL_PARAM, epicId);
              return next;
            });
          }
          return;
        }
        requestEpicConfirm(action, epicId, focus);
        return;
      }
      if (action === "reopen") setEpicStatus(epicId, "active");
    },
    [
      board,
      boardId,
      copyEpicLink,
      epicParam,
      openEpicCreate,
      openEpicList,
      readOnly,
      requestEpicConfirm,
      setEpicStatus,
      setSearchParams,
      workspaceShell,
    ],
  );

  const confirmEntry =
    epicConfirm === null ? undefined : epics?.get(epicConfirm.epicId);

  const matchCount = filteredIds
    ? Object.values(filteredIds).reduce((sum, ids) => sum + ids.length, 0)
    : 0; // Flat visual order of the cards the current projection shows, for
  // select-all and Shift ranges. Selection stays on the board/table; the
  // calendar and watch projections cannot host the bulk bar.
  const visibleCardIds = useMemo(
    () =>
      board === undefined
        ? []
        : board.columns.flatMap(
            (column, index) =>
              (index === 0 ? backlog?.cardIds : undefined) ??
              filteredIds?.[column.id] ??
              column.cardIds,
          ),
    [board, filteredIds, backlog],
  );
  // The table publishes its sorted/filtered row order; Shift ranges and
  // "select all visible" must use exactly that order. Keyed by board so a
  // stale table order never leaks into another board.
  const [tableOrder, setTableOrder] = useState<{
    boardId: string;
    ids: readonly string[];
  } | null>(null);
  const activeBoardId = board?.id;
  const handleTableOrder = useCallback(
    (ids: readonly string[]) => {
      if (activeBoardId === undefined) return;
      setTableOrder((previous) => {
        if (
          previous?.boardId === activeBoardId &&
          previous.ids.length === ids.length &&
          previous.ids.every((id, index) => id === ids[index])
        ) {
          return previous;
        }
        return { boardId: activeBoardId, ids };
      });
    },
    [activeBoardId],
  );
  const selectionOrder =
    view === "table" && tableOrder !== null && tableOrder.boardId === board?.id
      ? tableOrder.ids
      : visibleCardIds;

  // The URL is the only selection. Card detail resolves asynchronously
  // for partial server boards, and a response from a previous URL may not
  // overwrite the next screen.
  const cardParam =
    cardScreen?.kind === "card"
      ? cardScreen.id
      : cardScreen?.kind === "comment-history" ||
          cardScreen?.kind === "attachment"
        ? cardScreen.card
        : null;
  const openCardId =
    board &&
    cardParam &&
    Object.prototype.hasOwnProperty.call(board.cards, cardParam)
      ? cardParam
      : null;
  const knownCard = board && hasCard(board, cardParam);
  const closedCard = useRef<string | null>(null);
  const [nestedAttempt, setNestedAttempt] = useState(0);
  const [nestedError, setNestedError] = useState<{
    key: string;
    requestId?: string;
    missing: boolean;
  }>();
  const nestedFailure = !openCardId && nestedError?.key === location.key;
  // One nested screen owns the return focus. A single record (instead of one
  // state per screen) makes it impossible for a comment and an attachment
  // return target to race after Back.
  const [nestedReturn, setNestedReturn] = useState<{
    cardId: string;
    kind: "comment" | "attachment";
    id: string;
  }>();
  useEffect(() => {
    if (!cardParam) {
      closedCard.current = null;
      return;
    }
    if (
      !boardId ||
      (routedWorkspace && cardScreen?.kind === "card") ||
      searchOpen ||
      openCardId ||
      closedCard.current === cardParam ||
      (!serverMode && knownCard)
    )
      return;
    let cancelled = false;
    const reportMissing = () => {
      if (cancelled) return;
      if (!routedWorkspace) toast.error(t("card.notFound"));
      setSearchParams(
        (current) => {
          const next = clearBoardScreen(
            copySearchParamsWithoutLanguageHandoff(current),
          );
          if (routedWorkspace) next.set("card", cardParam);
          return next;
        },
        { replace: true },
      );
    };
    if (serverMode) {
      void loadCardDetail(boardId, cardParam, { reportNotFound: true })
        .then((card) => {
          if (card === null) reportMissing();
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          const requestId = failureRequestId(error);
          const missing =
            error instanceof ApiError &&
            (error.status === 403 ||
              error.status === 404 ||
              error.status === 410);
          if (routedWorkspace)
            setNestedError({ key: location.key, requestId, missing });
          else {
            const message = t(missing ? "card.notFound" : "sync.loadFailed");
            if (requestId) toast.error(message, { supportCode: requestId });
            else toast.error(message);
          }
        });
    } else {
      reportMissing();
    }
    return () => {
      cancelled = true;
    };
  }, [
    boardId,
    cardParam,
    cardScreen?.kind,
    knownCard,
    location.key,
    loadCardDetail,
    nestedAttempt,
    openCardId,
    routedWorkspace,
    searchOpen,
    serverMode,
    setSearchParams,
    t,
    toast,
  ]);

  const handleCardClick = useCallback(
    (cardId: string) => {
      if (screen?.kind === "card" && screen.id === cardId) return;
      closedCard.current = null;
      setNestedReturn(undefined);
      setSearchParams((current) => {
        const next = copySearchParamsWithoutLanguageHandoff(current);
        const overEpic =
          screen?.kind === "epic" ||
          (screen?.kind === "card" && next.has(EPIC_DETAIL_PARAM));
        if (overEpic) {
          // The child card is a nested screen of the epic: keep `?epic=` and
          // push so Back (and browser Back) returns to the same epic.
          clearCardScreen(next);
        } else {
          clearBoardScreen(next);
        }
        next.set("card", cardId);
        return next;
      });
    },
    [screen, setSearchParams],
  );

  const closeCard = () => {
    closedCard.current = cardParam;
    setNestedReturn(undefined);
    setSearchParams(
      (current) =>
        clearBoardScreen(copySearchParamsWithoutLanguageHandoff(current)),
      { replace: true },
    );
  };
  const openCommentHistory = (commentId: string) => {
    if (!cardParam) return;
    // Only one nested screen can own the return focus.
    setNestedReturn({ cardId: cardParam, kind: "comment", id: commentId });
    const next = copySearchParamsWithoutLanguageHandoff(searchParams);
    next.set(COMMENT_HISTORY, commentId);
    navigate({ pathname: location.pathname, search: next.toString() });
  };
  const openAttachment = (attachmentId: string) => {
    if (!cardParam) return;
    setNestedReturn({
      cardId: cardParam,
      kind: "attachment",
      id: attachmentId,
    });
    const next = copySearchParamsWithoutLanguageHandoff(searchParams);
    next.delete("comment");
    next.set("attachment", attachmentId);
    // A real history step: Back and the panel header return to this card.
    navigate({ pathname: location.pathname, search: next.toString() });
  };
  const closeAttachment = useCallback(() => {
    const next = copySearchParamsWithoutLanguageHandoff(searchParams);
    next.delete("attachment");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  const closeCommentHistory = useCallback(
    (open: boolean) => {
      if (open || !historyId) return;
      const next = copySearchParamsWithoutLanguageHandoff(searchParams);
      next.delete(COMMENT_HISTORY);
      setSearchParams(next, { replace: true });
    },
    [historyId, searchParams, setSearchParams],
  );

  if (!board) {
    return (
      <main className="flex flex-1 items-center justify-center p-6 text-muted-foreground">
        {t("board.noBoard")}
      </main>
    );
  }

  // A global-search hit can name the exact comment/attachment under the card
  // (TASK-177.13). The dialog scrolls to it and highlights it; an id that is
  // not in the loaded page/list is ignored, so the fallback is the card with
  // its dialog open at the top. The params never enable anything on their own.
  const returnCommentId =
    nestedReturn?.cardId === openCardId && nestedReturn.kind === "comment"
      ? nestedReturn.id
      : undefined;
  const focusCommentId =
    returnCommentId ?? searchParams.get("comment") ?? undefined;
  const returnAttachmentId =
    nestedReturn?.cardId === openCardId && nestedReturn.kind === "attachment"
      ? nestedReturn.id
      : undefined;
  const focusAttachmentId =
    returnAttachmentId ?? searchParams.get("attachment") ?? undefined;
  // Selection is a write affordance and only exists where cards are rows.
  const selectionEnabled = !readOnly && (view === "board" || view === "table");
  const showToolbarOverflow =
    toolbarWidth !== undefined && toolbarWidth < FULL_TOOLBAR_MIN_WIDTH;
  const savedViewsUnavailable = (
    <div role="status" data-testid="saved-views-menu-unavailable">
      {SAVED_VIEWS_FALLBACK}
      <span className="sr-only">{t("savedViews.unavailable")}</span>
    </div>
  );
  const savedViewsMenu = (
    <SavedViewsMenuBoundary
      fallback={savedViewsUnavailable}
      onFailure={(requestId) => {
        if (requestId)
          toast.error(t("savedViews.unavailable"), {
            key: "saved-views-chunk",
            supportCode: requestId,
          });
      }}
    >
      <Suspense fallback={SAVED_VIEWS_FALLBACK}>
        <SavedViewsMenu
          userId={savedViewsUserId}
          boardId={board.id}
          filter={filter}
          view={view}
          labels={board.labels}
          assigneeIds={savedViewAssigneeIds}
          epicIds={knownEpicIds}
          showLabel={showToolbarOverflow}
          onApply={(nextFilter, nextView) => {
            setFilter(nextFilter);
            if (nextView) setView(nextView);
          }}
        />
      </Suspense>
    </SavedViewsMenuBoundary>
  );

  return (
    <CardSelectionProvider
      boardId={board.id}
      order={selectionOrder}
      enabled={selectionEnabled}
    >
      <main
        data-testid="board-main"
        tabIndex={-1}
        className={cn(
          // Keep the board controls inside the narrowest phone viewport.
          "flex min-h-0 w-full min-w-0 flex-1 flex-col px-3 pt-4 pb-4 outline-none sm:px-6 @container",
          boardBackgroundById(background).className,
        )}
      >
        {/* An archived board is a read-only view: say why before the filter
          toolbar, and offer the restore action to an ADMIN. */}
        {board.archivedAt !== undefined ? (
          <ArchivedBoardNotice boardId={board.id} className="mb-3" />
        ) : null}
        {/* The watch view reads the whole board feed; the card filter would
          contradict it, so search/Filters/saved views are hidden there. The
          view switcher always stays mounted — it is the only way back. */}
        {/* Move secondary controls into a popover when the board is too
            narrow for all six touch targets on one row. */}
        <div
          ref={toolbarRef}
          data-testid="board-toolbar"
          className="relative mb-3 flex min-w-0 flex-nowrap items-center gap-1 @max-[193px]:overflow-x-auto @max-[300px]:gap-[3px] @min-[360px]:gap-1.5 @min-[640px]:gap-2"
        >
          {view !== "watch" ? (
            <>
              <div data-testid="filter-search-region" className="contents">
                <FilterBar
                  filter={filter}
                  labels={board.labels}
                  epics={board.epics}
                  boardId={board.id}
                  onChange={setFilter}
                  openFacetsRef={openFiltersRef}
                  containerWidth={toolbarWidth}
                />
              </div>
              {showToolbarOverflow ? null : savedViewsMenu}
            </>
          ) : null}
          <ViewSwitcher
            value={view}
            onChange={setView}
            containerWidth={toolbarWidth}
          />
          {view === "watch" ? null : showToolbarOverflow ? (
            <BoardToolbarOverflow savedViews={savedViewsMenu} />
          ) : (
            <>
              <BoardSelectionToggle />
              <BoardAppearanceMenu />
            </>
          )}
        </div>
        {view !== "watch" ? (
          <FilterExtras
            filter={filter}
            labels={board.labels}
            boardId={board.id}
            matchCount={matchCount}
            matchPending={serverPending}
            onChange={setFilter}
          />
        ) : null}
        {serverPending ? (
          <p
            role="status"
            aria-live="polite"
            data-testid="filter-server-pending"
            className="mb-3 text-ui-label text-muted-foreground"
          >
            {t("filter.searchingServer")}
          </p>
        ) : null}
        {readModelPartial ? (
          <p
            role="status"
            aria-live="polite"
            data-testid="read-model-partial"
            className="mb-3 text-ui-label text-muted-foreground"
          >
            {t("board.partialRead")}{" "}
            <button
              type="button"
              className="underline underline-offset-2 hover:text-foreground"
              data-testid="read-model-retry"
              onClick={retryReadModel}
            >
              {t("board.retryRead")}
            </button>
          </p>
        ) : null}
        {view === "board" ? (
          <DndBoard
            backlog={backlog}
            epics={epics}
            epicCollapse={epicCollapse}
            filteredCardIds={filteredIds ?? undefined}
            isFiltering={active}
            filterPending={serverPending}
            highlight={filter.query}
            descriptionMatchIds={serverDescriptionIds}
            onCardClick={handleCardClick}
            density={density}
            readOnly={readOnly}
            onEpicAction={handleEpicAction}
          />
        ) : view === "watch" ? (
          <ErrorBoundary
            compact
            resetKey={view}
            onReset={() => setView("board")}
          >
            <WatchView boardId={board.id} />
          </ErrorBoundary>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ErrorBoundary
              compact
              resetKey={view}
              onReset={() => setView("board")}
            >
              {view === "calendar" ? (
                <CalendarView
                  filteredCardIds={filteredIds ?? undefined}
                  isFiltering={active}
                  onCardClick={handleCardClick}
                  readOnly={readOnly}
                />
              ) : (
                <TableView
                  filteredCardIds={filteredIds ?? undefined}
                  isFiltering={active}
                  filterPending={serverPending}
                  highlight={filter.query}
                  onCardClick={handleCardClick}
                  readOnly={readOnly}
                  onVisibleOrderChange={handleTableOrder}
                />
              )}
            </ErrorBoundary>
          </div>
        )}

        <BulkActionBar />

        {/* A crash inside the dialog is contained here (TASK-151, C11) and resets
          for the next card (TASK-156) instead of pinning the fallback. The
          fallback's Close clears the crash: the card closes (and its deep
          link with it) so the remount starts from a closed dialog, not from
          the same crash (TASK-156 review). */}
        <ErrorBoundary
          compact
          resetKey={cardParam ? `card:${cardParam}` : "closed"}
          onReset={closeCard}
          onError={(failure) => {
            // The compact fallback renders in the board page; on mobile that
            // page is inert behind the panel, so close the route instead of
            // leaving an empty outlet with no way out. Defer past the error
            // commit so the close navigation is not swallowed by recovery.
            if (cardParam) {
              toast.error(t("card.loadError"), {
                supportCode: failure?.requestId,
              });
              window.setTimeout(closeCard, 0);
            }
          }}
        >
          <CardDialog
            cardId={cardParam}
            open={
              cardParam !== null && historyId === null && attachmentId === null
            }
            surface={routedWorkspace ? "panel" : "dialog"}
            readOnly={readOnly}
            focusCommentId={historyId === null ? focusCommentId : undefined}
            focusAttachmentId={
              historyId === null && attachmentId === null
                ? focusAttachmentId
                : undefined
            }
            onOpenCommentHistory={workspace ? openCommentHistory : undefined}
            onOpenAttachment={
              routedWorkspace
                ? (attachment) => openAttachment(attachment.id)
                : undefined
            }
            returnCommentId={historyId === null ? returnCommentId : undefined}
            onOpenChange={(open) => {
              if (!open) closeCard();
            }}
          />
        </ErrorBoundary>

        {openCardId === null &&
        (historyId !== null || attachmentId !== null) ? (
          <WorkspacePanel
            id={historyId !== null ? "comment-history" : "attachment"}
            title={
              historyId !== null
                ? t("comment.history.title")
                : t("card.attachments.previewLabel")
            }
            icon={FileQuestion}
            closeLabel={t("common.close")}
            testId="nested-link-recovery"
          >
            {nestedFailure ? (
              <RecoveryNotice
                kind={nestedError?.missing ? "missing" : "connection"}
                title={t(
                  nestedError?.missing ? "card.notFound" : "card.loadError",
                )}
                detail={
                  nestedError?.missing
                    ? t("recovery.missingItemHint")
                    : undefined
                }
                actions={
                  nestedError?.missing ? undefined : (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setNestedError(undefined);
                        setNestedAttempt((value) => value + 1);
                      }}
                    >
                      {t("sync.retry")}
                    </Button>
                  )
                }
              >
                <SupportCode requestId={nestedError?.requestId} />
              </RecoveryNotice>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">
                {t("card.loading")}
              </p>
            )}
          </WorkspacePanel>
        ) : null}

        {historyId !== null && openCardId !== null ? (
          <CommentHistoryDialog
            key={historyId}
            embedded
            open
            boardId={board.id}
            cardId={openCardId}
            commentId={historyId}
            issueKey={board.cards[openCardId]?.issueKey}
            onOpenChange={closeCommentHistory}
          />
        ) : null}

        {attachmentId !== null && openCardId !== null ? (
          <ErrorBoundary
            compact
            resetKey={`attachment:${attachmentId}`}
            onReset={closeAttachment}
            onError={(failure) => {
              toast.error(t("card.loadError"), {
                supportCode: failure?.requestId,
              });
              window.setTimeout(closeAttachment, 0);
            }}
          >
            <AttachmentPanel
              key={`${openCardId}:${attachmentId}`}
              cardId={openCardId}
              attachmentId={attachmentId}
              issueKey={board.cards[openCardId]?.issueKey}
            />
          </ErrorBoundary>
        ) : null}

        {routedWorkspace &&
        (screen?.kind === "epic-list" || (epicCreateScreen && readOnly)) ? (
          <EpicListWorkspacePanel
            board={board}
            entries={epics ?? NO_EPICS}
            readOnly={readOnly}
            stateKey={`${epicPanelInstance}:${location.key}`}
            onOpenEpic={(epicId) => handleEpicAction("open", epicId, null)}
            onOpenEpicNewTab={(epicId) =>
              handleEpicAction("open-new-tab", epicId, null)
            }
            onCreate={openEpicCreate}
          />
        ) : null}

        {routedWorkspace && epicCreateScreen && !readOnly ? (
          <EpicCreateDialog
            surface="panel"
            open
            boardTitle={board.title}
            members={members}
            busy={epicBusy}
            returnFocus={epicFocus}
            onOpenChange={() => undefined}
            onCancel={closeEpicCreate}
            onCreate={createEpicInPanel}
          />
        ) : null}

        {routedWorkspace &&
        epicParam !== null &&
        boardLoaded &&
        !detailEntry ? (
          <WorkspacePanel
            id="epics"
            title={t("epic.field")}
            subtitle={board.title}
            icon={Layers}
            role="dialog"
            ariaLabel={t("epic.notFound")}
            testId="epic-unavailable"
            closeLabel={t("common.close")}
          >
            <RecoveryNotice
              kind="missing"
              title={t("epic.notFound")}
              detail={t("recovery.missingItemHint")}
              actions={
                <Button
                  type="button"
                  variant="outline"
                  onClick={closeEpicDetail}
                >
                  {t("recovery.backToBoard")}
                </Button>
              }
            />
          </WorkspacePanel>
        ) : null}

        {detailEntry ? (
          <EpicDetailDialog
            key={detailEntry.epic.id}
            board={board}
            entry={detailEntry}
            members={members}
            open
            readOnly={readOnly}
            surface={routedWorkspace ? "panel" : "dialog"}
            initialEditing={locationState?.editEpic === detailEntry.epic.id}
            prompt={
              routedWorkspace && epicPrompt?.epicId === detailEntry.epic.id
                ? epicPrompt
                : null
            }
            onPromptHandled={() => setEpicPrompt(null)}
            onReturnFocus={() => {
              const opener = epicDetailOpener.current;
              if (
                opener?.epicId === detailEntry.epic.id &&
                opener.target.isConnected
              ) {
                opener.target.focus({ preventScroll: true });
              } else {
                restoreEpicTileFocus(detailEntry.epic.id);
              }
            }}
            onOpenChange={(open) => {
              if (!open) closeEpicDetail();
            }}
            onCopyLink={copyEpicLink}
            historyKey={`${epicPanelInstance}:${location.key}`}
            returnCardId={epicChildOpeners.get(location.key)}
            onCardOpen={(cardId) => {
              setEpicChildOpeners((current) => {
                const next = new Map(current);
                next.delete(location.key);
                next.set(location.key, cardId);
                if (next.size > 48) {
                  const oldest = next.keys().next();
                  if (!oldest.done) next.delete(oldest.value);
                }
                return next;
              });
              handleCardClick(cardId);
            }}
            onAddSubtask={(epicId, title) => {
              const firstColumn = board.columns[0];
              if (firstColumn)
                addCard(firstColumn.id, title, undefined, undefined, epicId);
            }}
            onRequestComplete={(epicId) =>
              requestEpicConfirm("complete", epicId)
            }
            onRequestReopen={(epicId) => setEpicStatus(epicId, "active")}
            onRequestDelete={(epicId) => requestEpicConfirm("delete", epicId)}
            onConfirmComplete={(epicId) => {
              setEpicPrompt(null);
              setEpicStatus(epicId, "completed");
            }}
            onConfirmDelete={deleteEpic}
            onSave={saveEpic}
          />
        ) : null}

        {!routedWorkspace ? (
          <EpicCreateDialog
            open={creatingEpic}
            members={members}
            busy={epicBusy}
            returnFocus={epicFocus}
            onOpenChange={setCreatingEpic}
            onCreate={async (values) => (await createEpic(values)) !== null}
          />
        ) : null}

        {!routedWorkspace &&
        confirmEntry !== undefined &&
        epicConfirm !== null ? (
          <ConfirmDialog
            open
            title={
              epicConfirm.kind === "delete"
                ? t("epic.deleteTitle", { title: confirmEntry.epic.title })
                : t("epic.completeTitle", { title: confirmEntry.epic.title })
            }
            description={
              epicConfirm.kind === "delete"
                ? `${tp("epic.deleteBody", confirmEntry.total)}${confirmEntry.total > confirmEntry.done ? ` ${tp("epic.deleteOpen", confirmEntry.total - confirmEntry.done)}` : ""}`
                : confirmEntry.total > confirmEntry.done
                  ? tp(
                      "epic.completeOpen",
                      confirmEntry.total - confirmEntry.done,
                      {
                        open: confirmEntry.total - confirmEntry.done,
                        total: confirmEntry.total,
                      },
                    )
                  : t("epic.completeAll")
            }
            confirmLabel={
              epicConfirm.kind === "delete"
                ? t("epic.deleteConfirm")
                : t("epic.completeConfirm")
            }
            destructive={epicConfirm.kind === "delete"}
            onOpenChange={(open) => {
              if (!open) setEpicConfirm(null);
            }}
            onConfirm={() => {
              if (epicConfirm.kind === "delete") deleteEpic(epicConfirm.epicId);
              else setEpicStatus(epicConfirm.epicId, "completed");
              window.setTimeout(restoreEpicFocus, 0);
            }}
            onClosed={restoreEpicFocus}
          />
        ) : null}
      </main>
    </CardSelectionProvider>
  );
}

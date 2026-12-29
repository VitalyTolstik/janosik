import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
} from "react-router-dom";

import { EPIC_CREATE_PARAM, EPIC_DETAIL_PARAM, routes } from "@/routes";

import {
  ACCOUNT_QUERY_PARAM,
  ACCOUNT_TOKEN_PARAM,
  ACCOUNT_VIEW_PARAM,
} from "@/utils/account-nav";
import { copySearchParamsWithoutLanguageHandoff } from "@/utils/search-params";

import {
  ATTACHMENT_PREVIEW,
  boardWorkspaceParams,
  BOARD_SETTINGS,
  canRouteBack,
  COMMENT_HISTORY,
  readSearchUnderlay,
  readWorkspaceRoute,
  WORKSPACE_BOARD,
  WORKSPACE_SEARCH,
  workspaceScreenKey,
} from "./workspace-route";
import {
  findWorkspaceFocusTarget,
  type WorkspaceRoutePanel,
} from "./workspace-panel";

interface Entry {
  location: Location;
  predecessor: Location | undefined;
}

interface Trail {
  current: Entry;
  from: Location | undefined;
  entries: Map<string, Entry>;
}

const SEARCH_TRIGGER = '[data-testid="global-search-trigger"]';
const BOARD_MENU = '[data-testid="board-menu-trigger"]';
const BRAND_HOME = '[data-testid="brand-home"]';
const SEARCH_FOCUS = [SEARCH_TRIGGER, BOARD_MENU, BRAND_HOME] as const;
const MENU_FOCUS = [BOARD_MENU, SEARCH_TRIGGER, BRAND_HOME] as const;

function searchOpenerSelectors(value: unknown) {
  if (value === "global-search-trigger") return SEARCH_FOCUS;
  if (value === "board-menu-trigger") return MENU_FOCUS;
}

export function useWorkspaceNavigation(
  board?: {
    id: string;
    archivedAt?: number;
  },
  boardPanelKey?: string,
) {
  const location = useLocation();
  const navigate = useNavigate();
  const action = useNavigationType();
  const address = useMemo(
    () => readWorkspaceRoute(location, boardPanelKey),
    [location, boardPanelKey],
  );
  const { screen, params } = address;
  const searchUnderlay = useMemo(
    () => readSearchUnderlay(location, boardPanelKey),
    [location, boardPanelKey],
  );
  const global = address.global !== null;
  const workspaceBoardId = params.get(WORKSPACE_BOARD);
  // `/agents` already names its board in `?board=`; do not append a duplicate
  // context key and keep that legacy deep link byte-for-byte stable.
  const boardInUrl = board !== undefined && params.get("board") === board.id;

  const [trail, setTrail] = useState<Trail>(() => ({
    current: { location, predecessor: undefined },
    from: undefined,
    entries: new Map(),
  }));
  const [searchReturnFocus, setSearchReturnFocus] = useState<{
    key: string;
    selectors: readonly string[];
  } | null>(null);
  if (trail.current.location.key !== location.key) {
    const previous = trail.current;
    const entries = new Map(trail.entries);
    if (action !== "REPLACE") entries.set(previous.location.key, previous);
    const predecessor =
      action === "PUSH"
        ? previous.location
        : action === "REPLACE"
          ? previous.predecessor
          : entries.get(location.key)?.predecessor;
    if (entries.size > 80) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
    setTrail({
      current: { location, predecessor },
      from: previous.location,
      entries,
    });
  }

  const from = trail.from;
  const previousScope = from ? readWorkspaceRoute(from, boardPanelKey) : null;
  const fromBoard =
    previousScope?.boardId ?? previousScope?.params.get(WORKSPACE_BOARD);
  const inheritSearch =
    board !== undefined &&
    fromBoard === board.id &&
    ((global && !workspaceBoardId) ||
      (!global && screen && previousScope?.global));
  const workspaceSearch =
    inheritSearch && from ? boardWorkspaceParams(from.search).toString() : "";

  // Global URLs retain their public paths. Workspace context is independent
  // of the board filter in Agents, and survives a hard reload.
  useEffect(() => {
    if (
      !board ||
      (global
        ? (workspaceBoardId === board.id ||
            (boardInUrl && board.archivedAt === undefined)) &&
          !workspaceSearch
        : !workspaceSearch)
    )
      return;
    const next = new URLSearchParams(location.search);
    if (global) {
      if (!boardInUrl) next.set(WORKSPACE_BOARD, board.id);
      if (board.archivedAt !== undefined) next.set("archived", "1");
      else next.delete("archived");
    }
    for (const [key, value] of new URLSearchParams(workspaceSearch)) {
      if (!next.has(key)) next.append(key, value);
    }
    if (next.toString() === new URLSearchParams(location.search).toString())
      return;
    navigate(
      {
        pathname: location.pathname,
        search: next.toString(),
        hash: location.hash,
      },
      { replace: true, state: location.state },
    );
  }, [
    board,
    boardInUrl,
    global,
    location,
    navigate,
    workspaceBoardId,
    workspaceSearch,
  ]);

  const restoreFocus = useRef(true);
  const origin = useRef<HTMLElement | null>(null);
  const previousKind = previousScope?.screen?.kind;
  // Escape in search followed immediately by Back may skip rendering the
  // underlying panel. Its opener still owns focus when both layers close.
  const restoreBoardAction =
    previousKind === "board-extension" ||
    (previousKind === "search" &&
      from !== undefined &&
      fromBoard === board?.id &&
      readSearchUnderlay(from, boardPanelKey)?.panelId === "board-extension");
  useLayoutEffect(() => {
    if (screen) {
      if (!previousKind && document.activeElement instanceof HTMLElement) {
        origin.current = document.activeElement;
      }
      return;
    }
    if (!previousKind) return;
    if (!restoreFocus.current) {
      restoreFocus.current = true;
      return;
    }
    const focus = window.requestAnimationFrame(() => {
      const current = document.activeElement;
      if (
        current instanceof HTMLElement &&
        current !== document.body &&
        !current.closest('[inert], [hidden], [aria-hidden="true"]')
      )
        return;
      const source = restoreBoardAction
        ? findWorkspaceFocusTarget([
            '[data-testid="board-extension-action"]',
            BOARD_MENU,
          ])
        : origin.current;
      const target =
        source?.isConnected &&
        source !== document.body &&
        !source.closest("[inert], [data-workspace-panel]")
          ? source
          : document.querySelector<HTMLElement>(
              previousKind === "inbox"
                ? '[data-testid="notifications-bell"]'
                : '[data-testid="board-main"]',
            );
      target?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(focus);
  }, [previousKind, location.key, screen, restoreBoardAction]);

  const background = boardWorkspaceParams(params);
  const cleanPath = board ? routes.board(board.id) : routes.home;
  if (board?.archivedAt !== undefined) background.set("archived", "1");
  const clean = { pathname: cleanPath, search: background.toString() };
  const predecessor = trail.current.predecessor;
  const close = (shouldRestore: boolean) => {
    restoreFocus.current = shouldRestore;
    if (screen?.kind === "search") {
      // Remove the palette synchronously so the next key reaches the
      // underlying screen, even if a browser POP would arrive after it.
      const next = copySearchParamsWithoutLanguageHandoff(params);
      next.delete(WORKSPACE_SEARCH);
      const opener = shouldRestore ? location.state?.searchOpener : undefined;
      const selectors = searchOpenerSelectors(opener);
      if (
        searchUnderlay?.panelId !== undefined &&
        predecessor?.pathname === location.pathname &&
        new URLSearchParams(predecessor.search).toString() ===
          next.toString() &&
        predecessor.hash === location.hash
      ) {
        setSearchReturnFocus(
          selectors ? { key: predecessor.key, selectors } : null,
        );
        navigate(-1);
        return;
      }
      navigate(
        {
          pathname: location.pathname,
          search: next.toString(),
          hash: location.hash,
        },
        {
          replace: true,
          flushSync: true,
          state: selectors ? { restoreSearchOpener: opener } : null,
        },
      );
      if (selectors) {
        window.requestAnimationFrame(() =>
          findWorkspaceFocusTarget(selectors)?.focus({ preventScroll: true }),
        );
      }
      return;
    }
    const before = predecessor
      ? readWorkspaceRoute(predecessor, boardPanelKey)
      : null;
    if (screen?.kind === "account" && screen.view === null) {
      // The account overlay retains the underlying route, including an open approval.
      const next = copySearchParamsWithoutLanguageHandoff(params);
      next.delete(ACCOUNT_QUERY_PARAM);
      const underlying = {
        pathname: location.pathname,
        search: next.toString(),
        hash: location.hash,
      };
      const underlyingScreen = readWorkspaceRoute(
        underlying,
        boardPanelKey,
      ).screen;
      if (
        next.has("approval") &&
        (underlyingScreen?.kind === "agents" ||
          underlyingScreen?.kind === "board-agents")
      ) {
        const underlyingKey = workspaceScreenKey(underlying, boardPanelKey);
        if (
          predecessor?.pathname === location.pathname &&
          workspaceScreenKey(predecessor, boardPanelKey) === underlyingKey
        ) {
          navigate(-1);
        } else {
          navigate(underlying, { replace: true });
        }
        return;
      }
    }
    if (
      predecessor &&
      predecessor.pathname === cleanPath &&
      !before?.screen &&
      // A stale `?lng=` handoff on the predecessor is not the clean board:
      // popping to it would re-pin the language on the next reload, and the
      // handoff is consumed by later URL writes anyway.
      !new URLSearchParams(predecessor.search).has("lng") &&
      boardWorkspaceParams(predecessor.search).toString() ===
        background.toString()
    ) {
      navigate(-1);
    } else {
      navigate(clean, { replace: true });
    }
  };

  let fallback: { pathname: string; search: string } | undefined;
  if (screen?.kind === "comment-history") {
    const next = new URLSearchParams(params);
    next.delete(COMMENT_HISTORY);
    next.set("comment", screen.id);
    fallback = { pathname: location.pathname, search: next.toString() };
  } else if (screen?.kind === "attachment") {
    // The attachment is a nested view of the card: Back (and Escape) returns
    // to the card, never straight to the board.
    const next = new URLSearchParams(params);
    next.delete(ATTACHMENT_PREVIEW);
    fallback = { pathname: location.pathname, search: next.toString() };
  } else if (screen?.kind === "agents" && screen.detail) {
    const next = new URLSearchParams(params);
    next.delete(screen.detail.param);
    if (screen.detail.param !== "session" && next.get("scope") === "all") {
      next.delete("scope");
      next.delete("board");
    }
    fallback = { pathname: routes.agents, search: next.toString() };
  } else if (screen?.kind === "agent") {
    fallback = { pathname: routes.agents, search: params.toString() };
  } else if (screen?.kind === "epic-create" && board) {
    // The create view is nested inside the epic list: Back and Escape land
    // on the list even when create was opened straight from the board.
    const next = new URLSearchParams(params);
    next.delete(EPIC_CREATE_PARAM);
    fallback = { pathname: location.pathname, search: next.toString() };
  } else if (screen?.kind === "card" && params.has(EPIC_DETAIL_PARAM)) {
    const next = new URLSearchParams(params);
    next.delete("card");
    next.delete("comment");
    fallback = { pathname: location.pathname, search: next.toString() };
  } else if (screen?.kind === "board-settings" && params.has("agents")) {
    const next = new URLSearchParams(params);
    next.delete(BOARD_SETTINGS);
    fallback = { pathname: location.pathname, search: next.toString() };
  } else if (screen?.kind === "account" && screen.view !== null) {
    // RP-08: a nested account form sits inside its section — Back lands on
    // the section, not out of the panel.
    const next = new URLSearchParams(params);
    next.delete(ACCOUNT_VIEW_PARAM);
    next.delete(ACCOUNT_TOKEN_PARAM);
    fallback = { pathname: location.pathname, search: next.toString() };
  }
  const back =
    predecessor && canRouteBack(predecessor, location, boardPanelKey)
      ? () => navigate(-1)
      : fallback
        ? () => navigate(fallback, { replace: true })
        : undefined;

  // Card screens live in the same right panel. The card sheet itself closes
  // to the board; its nested history/preview screens close to the card.
  const nestedCardScreen =
    screen?.kind === "comment-history" || screen?.kind === "attachment";
  const boardAgentsScreen = screen?.kind === "board-agents";
  // The destination may mount after the header has already regained focus.
  // Its initial focus must respect an explicit dismissal of the palette.
  const initialFocusSelectors =
    action === "REPLACE"
      ? searchOpenerSelectors(location.state?.restoreSearchOpener)
      : previousKind === "search" && searchReturnFocus?.key === location.key
        ? searchReturnFocus.selectors
        : undefined;
  const routePanel: WorkspaceRoutePanel | undefined =
    screen &&
    [
      "inbox",
      "agents",
      "agent",
      "comment-history",
      "attachment",
      "card",
      "board-agents",
      "board-settings",
      "board-extension",
      "search",
      "epic",
      "epic-list",
      "epic-create",
      "account",
    ].includes(screen.kind)
      ? {
          // List, create and detail are one panel family: the panel stays open
          // while the nested screen changes.
          id:
            screen.kind === "epic" ||
            screen.kind === "epic-list" ||
            screen.kind === "epic-create"
              ? "epics"
              : screen.kind,
          close:
            nestedCardScreen && back
              ? (focus) => (focus ? back() : close(false))
              : close,
          initialFocusSelectors,
          // Board agents owns its detail Back (list -> detail -> list) inside
          // the panel; Browser Back still closes the whole routed panel.
          ...(boardAgentsScreen ? {} : { back }),
        }
      : undefined;

  return { address, routePanel, back, workspaceSearch, searchUnderlay };
}

import { matchPath, type Location } from "react-router-dom";

import {
  EPIC_CREATE_PARAM,
  EPIC_DETAIL_PARAM,
  EPIC_KEY_PARAM,
  EPIC_LIST_PARAM,
  routes,
} from "@/routes";
import {
  ACCOUNT_QUERY_PARAM,
  ACCOUNT_TOKEN_PARAM,
  ACCOUNT_VIEW_PARAM,
  isAccountSection,
  isAccountView,
} from "@/utils/account-nav";

import { CARD_KEY_PARAM } from "@/utils/card-nav";
import { WORKSPACE_SEARCH } from "@/utils/search-params";

export { WORKSPACE_SEARCH };
export const BOARD_SETTINGS = "settings";
export const BOARD_PANEL = "panel";
export const WORKSPACE_BOARD = "workspaceBoard";
export const COMMENT_HISTORY = "commentHistory";
export const ATTACHMENT_PREVIEW = "attachment";

export function readWorkspaceRoute(
  { pathname, search }: Pick<Location, "pathname" | "search">,
  boardPanelKey?: string,
) {
  const params = new URLSearchParams(search);
  const boardId = matchPath(routes.boardPattern, pathname)?.params.boardId;
  const agentId = matchPath(routes.agentPattern, pathname)?.params.tokenId;
  const section = params.get("section");
  const detail =
    section === "runs"
      ? "run"
      : section !== "sessions" && params.has("approval")
        ? "approval"
        : "session";
  const detailId = params.get(detail);
  const global = agentId
    ? { kind: "agent" as const, id: decodeRouteId(agentId) }
    : matchPath(routes.agents, pathname)
      ? {
          kind: "agents" as const,
          detail: detailId ? { param: detail, id: detailId } : null,
        }
      : matchPath(routes.inbox, pathname)
        ? { kind: "inbox" as const }
        : null;

  const account = params.get(ACCOUNT_QUERY_PARAM);
  const accountView = params.get(ACCOUNT_VIEW_PARAM);
  const card = boardId && params.get("card");
  const epic = boardId && params.get(EPIC_DETAIL_PARAM);
  const epicList = boardId && params.get(EPIC_LIST_PARAM);
  const settings = boardId && params.get(BOARD_SETTINGS);
  const agents = boardId && params.get("agents");
  const history = params.get(COMMENT_HISTORY);
  const attachment = card && params.get(ATTACHMENT_PREVIEW);
  // `?account=` is a full takeover of the workspace panel: it wins over any
  // board screen behind it (card, epic, epic list, board agents), so opening
  // the account from the header never loses to a stale deep link — the screen
  // behind it comes back through Back.
  const screen =
    params.get(WORKSPACE_SEARCH) === "1"
      ? { kind: "search" as const }
      : isAccountSection(account) && (global || boardId || pathname === "/")
        ? {
            kind: "account" as const,
            section: account,
            // RP-08: a nested form replaces the section inside the panel;
            // the view travels in the URL so Back lands on the section.
            view: isAccountView(accountView) ? accountView : null,
            tokenId: params.get(ACCOUNT_TOKEN_PARAM),
          }
        : settings === "workflow" ||
            settings === "keys" ||
            settings === "agents"
          ? {
              kind: "board-settings" as const,
              section: settings as "workflow" | "keys" | "agents",
            }
          : agents
            ? { kind: "board-agents" as const, tab: agents }
            : card
              ? history
                ? { kind: "comment-history" as const, id: history, card }
                : attachment
                  ? { kind: "attachment" as const, id: attachment, card }
                  : { kind: "card" as const, id: card }
              : epic
                ? { kind: "epic" as const, id: epic }
                : epicList
                  ? params.get(EPIC_CREATE_PARAM)
                    ? { kind: "epic-create" as const }
                    : { kind: "epic-list" as const }
                  : boardId &&
                      boardPanelKey &&
                      params.get(BOARD_PANEL) === boardPanelKey
                    ? { kind: "board-extension" as const }
                    : global;

  return { boardId, global, screen, params };
}

function decodeRouteId(id: string) {
  // matchPath (unlike useParams inside Routes) returns the raw segment.
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

export function workspaceScreenKey(
  location: Pick<Location, "pathname" | "search">,
  boardPanelKey?: string,
) {
  const { screen } = readWorkspaceRoute(location, boardPanelKey);
  if (screen?.kind === "board-agents" || screen?.kind === "board-settings") {
    // The tab is reflected in the URL, but switching tabs must not reset the
    // shared panel's route state (or animate it as a new screen). The tab is
    // handled inside BoardAgentsPanel.
    return JSON.stringify({ kind: screen.kind });
  }
  return screen ? JSON.stringify(screen) : "";
}

export function readSearchUnderlay(
  { pathname, search }: Pick<Location, "pathname" | "search">,
  boardPanelKey?: string,
) {
  const params = new URLSearchParams(search);
  if (params.get(WORKSPACE_SEARCH) !== "1") return null;
  params.delete(WORKSPACE_SEARCH);
  const address = readWorkspaceRoute(
    { pathname, search: params.toString() },
    boardPanelKey,
  );
  const kind = address.screen?.kind;
  const panelId =
    kind === "account" ||
    kind === "board-extension" ||
    kind === "card" ||
    kind === "attachment" ||
    kind === "comment-history"
      ? kind
      : undefined;
  return { ...address, panelId };
}

export function boardWorkspaceParams(search: string | URLSearchParams) {
  return new URLSearchParams(
    [...new URLSearchParams(search)].filter(
      ([key]) => key.startsWith("f.") || key === "archived",
    ),
  );
}

export function clearBoardScreen(params: URLSearchParams) {
  for (const key of [
    "card",
    CARD_KEY_PARAM,
    "comment",
    ATTACHMENT_PREVIEW,
    COMMENT_HISTORY,
    EPIC_DETAIL_PARAM,
    EPIC_KEY_PARAM,
    EPIC_LIST_PARAM,
    EPIC_CREATE_PARAM,
    "agents",
    BOARD_SETTINGS,
    BOARD_PANEL,
    WORKSPACE_SEARCH,
    "approval",
    ACCOUNT_QUERY_PARAM,
    ACCOUNT_VIEW_PARAM,
    ACCOUNT_TOKEN_PARAM,
  ])
    params.delete(key);
  return params;
}

/**
 * Remove the card layers while retaining the surrounding epic for Back.
 */
export function clearCardScreen(params: URLSearchParams) {
  for (const key of [
    "card",
    CARD_KEY_PARAM,
    "comment",
    ATTACHMENT_PREVIEW,
    COMMENT_HISTORY,
  ])
    params.delete(key);
  return params;
}

export function canRouteBack(
  from: Pick<Location, "pathname" | "search">,
  current: Pick<Location, "pathname" | "search">,
  boardPanelKey?: string,
) {
  const before = workspaceScreenKey(from, boardPanelKey);
  const crossBoard = from.pathname !== current.pathname;
  // A screen can Back to the previous screen. A clean board location also
  // counts when it belongs to a different board: a search hit or a card link
  // from another board must be able to restore the board it came from.
  return (
    (before !== "" || crossBoard) &&
    (before !== workspaceScreenKey(current, boardPanelKey) || crossBoard)
  );
}

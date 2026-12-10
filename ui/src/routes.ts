/**
 * Single source of truth for every route in the app (the classic routes
 * singleton): pattern constants for `<Route path>` / `matchPath` and
 * builder functions for `navigate` / `<Link to>`. The coupling between a
 * pattern and its builder (same `:boardId` param) lives here and nowhere
 * else — components reference route abstractions, never raw path strings.
 */
import { formatEpicIssueKey } from "@janosik/shared";

export const EPIC_DETAIL_PARAM = "epic";
export const EPIC_KEY_PARAM = "epicKey";
/** The epic list is a separate panel screen; detail keeps `?epic=`. */
export const EPIC_LIST_PARAM = "epics";
/** Nested create view inside the epic list: `?epics=1&create=1`. */
export const EPIC_CREATE_PARAM = "create";

export const routes = {
  /** Home — always redirects to the first board. */
  home: "/",
  /** Canonical board address. */
  boardPattern: "/board/:boardId",
  board: (boardId: string) => `/board/${boardId}`,
  /** Board-member link to the epic detail. */
  epic: (boardId: string, epicId: string, issueNumber?: number) => {
    const path = `/board/${encodeURIComponent(boardId)}`;
    return issueNumber === undefined
      ? `${path}?${EPIC_DETAIL_PARAM}=${encodeURIComponent(epicId)}`
      : `${path}?${EPIC_KEY_PARAM}=${formatEpicIssueKey(issueNumber)}`;
  },
  /** The epic list panel screen (`?epics=1`), a sibling of the detail link. */
  epicList: (boardId: string) =>
    `/board/${encodeURIComponent(boardId)}?${EPIC_LIST_PARAM}=1`,
  /** The create view nested inside the epic list panel. */
  epicCreate: (boardId: string) =>
    `/board/${encodeURIComponent(boardId)}?${EPIC_LIST_PARAM}=1&${EPIC_CREATE_PARAM}=1`,
  /**
   * Support "view as" entry point (TASK-59, U-8): the only route that
   * accepts an `#impersonate=` token; it then lands on the home redirect.
   */
  impersonate: "/impersonate",
  /** Agents console (TASK-166.13) — sessions across the caller's boards. */
  agents: "/agents",
  /** Personal inbox page (INBOX-04) — bell preview plus read history. */
  inbox: "/inbox",
  /** Deep link to the inbox's invitation decisions (INBOX-05). */
  inboxInvitations: "/inbox?tab=invitations",
  /** Detail of one agent token and its sessions. */
  agentPattern: "/agents/:tokenId",
  agent: (tokenId: string) => `/agents/${encodeURIComponent(tokenId)}`,
  /**
   * Board route with the board-scoped Agent control dialog opened on a tab.
   * `Open board` on the agent surfaces must land on the control plane, never
   * on the card board (TASK-179 pixel parity).
   */
  agentControl: (boardId: string, tab: "inbox" | "live" | "runs" = "inbox") =>
    `/board/${encodeURIComponent(boardId)}?agents=${tab}`,
  /** Master panel (TASK-36) — lazy-loaded, never linked from user UI. */
  admin: "/admin",
  adminPattern: "/admin/*",
  /** Content editor of one board inside the master panel (TASK-43). */
  adminBoardContent: (boardId: string) => `/admin/boards/${boardId}/content`,
  /** Detail page of one board in the master panel. */
  adminBoardDetail: (boardId: string) => `/admin/boards/${boardId}`,
  /** Workflow editor of one board, acting for its owner. */
  adminBoardWorkflow: (boardId: string) => `/admin/boards/${boardId}/workflow`,
  /**
   * Public read-only board share (TASK-58, §7.9) — outside the auth shell
   * entirely, opened by token without a login. `?embed=1` drops the chrome
   * for an iframe.
   */
  sharePattern: "/s/:token",
  share: (token: string) => `/s/${token}`,
} as const;

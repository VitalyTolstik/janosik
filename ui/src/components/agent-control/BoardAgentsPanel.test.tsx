import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSessionDto,
  ApprovalRequestDto,
  Board,
  UserTokenDto,
} from "@janosik/shared";

import { api } from "@/api/client";
import { BoardAgentsPanel } from "@/components/agent-control/BoardAgentsPanel";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { effectiveApprovalStatus } from "@/utils/approval";
import { overviewItem, overviewResponse } from "@/test/agents-overview";
import {
  BoardLiveProvider,
  createBoardLive,
  type BoardLive,
} from "@/store/board-live";

const mocks = vi.hoisted(() => ({
  role: "ADMIN" as "ADMIN" | "MEMBER" | "VIEWER",
}));

const BOARD: Board = {
  id: "board-1",
  title: "Launch board",
  columns: [{ id: "col-1", title: "Todo", cardIds: ["card-1"], createdAt: 1 }],
  cards: {
    "card-1": {
      id: "card-1",
      title: "Remove stale card",
      description: "",
      labelIds: [],
      checklists: [],
      createdAt: 1,
      updatedAt: 1,
    },
  },
  labels: [],
  createdAt: 1,
  updatedAt: 1,
};

vi.mock("@/store/BoardContext", () => ({
  useBoardState: () => ({ board: BOARD }),
  useBoardActions: () => ({ refreshBoards: vi.fn() }),
  useBoardAccess: () => ({ role: mocks.role }),
}));

function approval(): ApprovalRequestDto {
  return {
    id: "approval-1",
    boardId: "board-1",
    cardId: "card-1",
    requestedBy: "user-1",
    requestedByTokenId: "token-1",
    agentSessionId: "session-1",
    kind: "destructive",
    actionType: "DELETE_CARD",
    summary: "Delete card “Remove stale card”",
    risk: "high",
    planHash: "a".repeat(64),
    status: "pending",
    expiresAt: Date.now() + 30 * 60_000,
    decidedBy: null,
    decidedAt: null,
    decisionComment: null,
    runId: null,
    consumedAt: null,
    createdAt: Date.now() - 60_000,
    plan: {
      schemaVersion: 1,
      boardId: "board-1",
      commands: [
        {
          commandId: "cmd-1",
          action: { type: "DELETE_CARD", cardId: "card-1" },
        },
      ],
    },
  };
}

function session(): AgentSessionDto {
  return {
    id: "session-1",
    userId: "user-1",
    apiTokenId: "token-1",
    boardId: "board-1",
    name: "Release bot",
    clientName: "MCP",
    model: "gpt",
    status: "active",
    currentCardId: "card-1",
    currentRunId: null,
    startedAt: Date.now() - 10 * 60_000,
    lastHeartbeatAt: Date.now() - 30_000,
    stale: false,
    paused: false,
    pausedAt: null,
    pausedBy: null,
    pausedReason: null,
    pauseScope: null,
    endedAt: null,
    endReason: null,
    summary: null,
  };
}

function token(): UserTokenDto {
  return {
    id: "token-1",
    name: "QA agent",
    createdAt: 1,
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
    boardId: null,
    readOnly: false,
    rateLimitPerMinute: null,
    scopePreset: "worker",
    trustedCi: false,
    individualPausedAt: null,
    individualPausedBy: null,
    individualPausedReason: null,
    stopAllPausedAt: null,
    stopAllPausedBy: null,
    paused: false,
    effectiveTokenScope: "worker",
  };
}

function RouteProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

let live: BoardLive;

function renderPanel(path = "/board/board-1?agents=inbox") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <I18nProvider>
        <ToastProvider>
          <TooltipProvider>
            <BoardLiveProvider live={live}>
              <BoardWorkspace
                routePanel={{ id: "board-agents", close: vi.fn() }}
                routeKey={path}
                chrome={null}
              >
                <BoardAgentsPanel scroll={new Map()} scrollKey={path} />
              </BoardWorkspace>
              <RouteProbe />
            </BoardLiveProvider>
          </TooltipProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe("BoardAgentsPanel (RP-05)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    vi.restoreAllMocks();
    mocks.role = "ADMIN";
    live = createBoardLive();
    vi.spyOn(api, "listTokens").mockResolvedValue([token()]);
    vi.spyOn(api, "listAgentSessions").mockResolvedValue([session()]);
    vi.spyOn(api, "listRuns").mockResolvedValue([]);
    vi.spyOn(api, "agentsOverview").mockResolvedValue(
      overviewResponse([], { boardId: "board-1" }),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("renders the board tabs, status and footer in the shared panel", async () => {
    renderPanel();
    const panel = await screen.findByTestId("agent-control-dialog");
    expect(panel).toHaveTextContent("Board agents");
    expect(panel).toHaveTextContent("Launch board");
    expect(await screen.findByTestId("agent-approvals-tab")).toBeVisible();
    expect(screen.getByTestId("agent-pause-tab")).toBeVisible();
    expect(screen.getByTestId("agent-runs-tab")).toBeVisible();
    expect(screen.getByTestId("board-agents-status")).toHaveTextContent(
      "Running",
    );
    expect(screen.getByTestId("board-agents-policy")).toBeVisible();
    expect(screen.getByTestId("board-agents-all")).toBeVisible();
  });

  it("keeps the compact Live tab free of the desktop pause explainer", async () => {
    renderPanel("/board/board-1?agents=live");
    expect(await screen.findByText("Release bot")).toBeVisible();
    expect(
      screen.queryByText(
        "Pause is a board-wide safety switch, not a policy change. In-flight finishes; claims stay.",
      ),
    ).toBeNull();
    expect(screen.queryByTestId("pause-footer-note")).toBeNull();
    expect(screen.queryByTestId("pause-semantics")).toBeNull();
  });

  it("ignores a detail id that belongs to another tab", async () => {
    renderPanel("/board/board-1?agents=inbox&run=run-from-another-tab");
    await screen.findByTestId("agent-control-dialog");
    expect(
      screen.getByRole("heading", { name: "Board agents" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("agent-run-detail")).toBeNull();
    expect(screen.getByTestId("agent-approvals-tab")).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("switches tabs through the URL and opens the global console", async () => {
    renderPanel();
    await screen.findByTestId("agent-control-dialog");
    await userEvent.click(screen.getByTestId("agent-runs-tab"));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("agents=runs"),
    );
    await userEvent.click(screen.getByTestId("board-agents-all"));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/agents?board=board-1",
      ),
    );
  });

  it("opens an approval detail and returns to the list with the panel Back", async () => {
    const row = approval();
    vi.spyOn(api, "agentsOverview").mockResolvedValue(
      overviewResponse(
        [
          overviewItem({
            ...row,
            status: effectiveApprovalStatus(
              row.status,
              row.expiresAt,
              Date.now(),
            ),
          }),
        ],
        { boardId: "board-1" },
      ),
    );
    vi.spyOn(api, "getApproval").mockResolvedValue(row);
    renderPanel();
    await userEvent.click(await screen.findByTestId(`approval-row-${row.id}`));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "approval=approval-1",
      ),
    );
    expect(
      await screen.findByRole("heading", { name: "Approval" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Back" })[0]!);
    await waitFor(() =>
      expect(screen.getByTestId("location")).not.toHaveTextContent("approval="),
    );
    expect(
      await screen.findByRole("heading", { name: "Board agents" }),
    ).toBeInTheDocument();
  });

  it("opens the board policy section from the footer without losing the panel", async () => {
    const opened = vi.fn();
    window.addEventListener("janosik:open-board-settings", opened);
    try {
      renderPanel();
      await screen.findByTestId("agent-control-dialog");
      await userEvent.click(screen.getByTestId("board-agents-policy"));
      expect(opened).toHaveBeenCalledTimes(1);
      const event = opened.mock.calls[0]![0] as CustomEvent;
      expect(event.detail).toEqual({ boardId: "board-1", section: "agents" });
      expect(screen.getByTestId("agent-control-dialog")).toBeVisible();
    } finally {
      window.removeEventListener("janosik:open-board-settings", opened);
    }
  });

  it("keeps the approval confirmation inline in the panel", async () => {
    const row = approval();
    vi.spyOn(api, "agentsOverview").mockResolvedValue(
      overviewResponse(
        [
          overviewItem({
            ...row,
            status: effectiveApprovalStatus(
              row.status,
              row.expiresAt,
              Date.now(),
            ),
          }),
        ],
        { boardId: "board-1" },
      ),
    );
    vi.spyOn(api, "getApproval").mockResolvedValue(row);
    renderPanel();
    await userEvent.click(await screen.findByTestId(`approval-row-${row.id}`));
    await screen.findByTestId("agents-approval-detail");
    await userEvent.click(await screen.findByTestId("approval-approve"));
    expect(screen.getByTestId("approval-approve-dialog")).toHaveAttribute(
      "data-inline",
      "true",
    );
    expect(screen.getByTestId("approval-confirm")).toBeVisible();
    expect(screen.queryByTestId("approval-approve")).toBeNull();
  });

  it("normalises a member inbox link to the read-only Live tab", async () => {
    mocks.role = "MEMBER";
    renderPanel("/board/board-1?agents=inbox");
    await screen.findByTestId("agent-control-dialog");
    expect(screen.queryByTestId("agent-approvals-tab")).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("agents=live"),
    );
    expect(screen.getByTestId("agent-pause-tab")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByTestId("board-agents-policy")).toBeNull();
    expect(screen.getByTestId("board-agents-all")).toBeVisible();
  });

  it("lets the Live panel open an inline board pause confirmation", async () => {
    renderPanel("/board/board-1?agents=live");
    await screen.findByTestId("agent-control-dialog");
    await userEvent.click(await screen.findByTestId("live-status-pause"));
    expect(screen.getByTestId("board-pause-dialog")).toHaveAttribute(
      "data-inline",
      "true",
    );
    expect(screen.getByTestId("board-pause-reason")).toBeVisible();
    expect(screen.getByTestId("board-pause-confirm")).toBeVisible();
  });

  it("focuses the paired board action and a neighboring session after confirmation", async () => {
    const user = userEvent.setup();
    const other = { ...session(), id: "session-2", name: "Other session" };
    vi.spyOn(api, "listAgentSessions").mockResolvedValue([session(), other]);
    vi.spyOn(api, "pauseBoardAgents").mockResolvedValue({
      scope: "board",
      boardId: "board-1",
      paused: true,
      pausedAt: Date.now(),
      pausedBy: "user-1",
      reason: null,
    });
    vi.spyOn(api, "resumeBoardAgents").mockResolvedValue({
      scope: "board",
      boardId: "board-1",
      paused: false,
      pausedAt: null,
      pausedBy: null,
      reason: null,
    });
    vi.spyOn(api, "endAgentSession").mockResolvedValue({
      ...session(),
      status: "completed",
    });
    renderPanel("/board/board-1?agents=live");

    await user.click(await screen.findByTestId("live-status-pause"));
    await user.click(screen.getByTestId("board-pause-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("live-status-resume")).toHaveFocus(),
    );

    await user.click(screen.getByTestId("live-status-resume"));
    await user.click(screen.getByTestId("board-resume-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("live-status-pause")).toHaveFocus(),
    );

    const rows = screen.getAllByTestId("agent-session-end");
    await user.click(rows[0]);
    await user.click(screen.getByTestId("agent-action-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("agent-session-row-session-2")).toHaveFocus(),
    );
  });
});

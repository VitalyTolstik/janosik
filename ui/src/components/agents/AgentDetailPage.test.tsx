import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionDto, BoardSummary } from "@janosik/shared";

import { I18nProvider } from "@/i18n";
import { SessionDetail } from "./session-ui";
import { defaultI18n, ensureLocale } from "@/i18n/i18n";
import { ToastProvider } from "@/components/Toast";

const hoisted = vi.hoisted(() => ({
  listBoards: vi.fn(),
  listTokens: vi.fn(),
  me: vi.fn(),
  listAgentSessions: vi.fn(),
  pauseAgentSession: vi.fn(),
  resumeAgentSession: vi.fn(),
  endAgentSession: vi.fn(),
  pauseToken: vi.fn(),
  resumeToken: vi.fn(),
  agentRuns: vi.fn(),
}));

vi.mock("@/api/client", () => ({
  isApiEnabled: () => true,
  api: {
    listBoards: hoisted.listBoards,
    listTokens: hoisted.listTokens,
    me: hoisted.me,
    listAgentSessions: hoisted.listAgentSessions,
    pauseAgentSession: hoisted.pauseAgentSession,
    resumeAgentSession: hoisted.resumeAgentSession,
    endAgentSession: hoisted.endAgentSession,
    pauseToken: hoisted.pauseToken,
    resumeToken: hoisted.resumeToken,
  },
}));

vi.mock("@/components/agents/use-agent-runs", () => ({
  useAgentRuns: hoisted.agentRuns,
}));

vi.mock("@/store/BoardContext", () => ({
  useBoard: () => ({ boards: [] }),
}));

vi.mock("@/components/agents/use-agent-events", () => ({
  useAgentSessionEvents: () => {},
}));

import { AgentDetailPage } from "@/components/agents/AgentDetailPage";

const BOARDS: BoardSummary[] = [
  {
    id: "board-1",
    title: "Launch",
    counters: { cards: 0, columns: 0 },
    role: "ADMIN",
  },
  {
    id: "board-2",
    title: "Docs",
    counters: { cards: 0, columns: 0 },
    role: "MEMBER",
  },
];

function session(overrides: Partial<AgentSessionDto> = {}): AgentSessionDto {
  return {
    id: "session-1",
    userId: "user-1",
    apiTokenId: "token-1",
    boardId: "board-1",
    name: "Nightly triage",
    clientName: "mcp",
    model: "gpt-5",
    status: "active",
    currentCardId: "card-1",
    currentRunId: "run-1",
    startedAt: Date.now() - 60_000,
    lastHeartbeatAt: Date.now() - 5_000,
    stale: false,
    paused: false,
    pausedAt: null,
    pausedBy: null,
    pausedReason: null,
    pauseScope: null,
    endedAt: null,
    endReason: null,
    summary: null,
    ...overrides,
  };
}

function renderDetail(tokenId = "token-1") {
  return render(
    <I18nProvider>
      <ToastProvider>
        <MemoryRouter initialEntries={[`/agents/${tokenId}`]}>
          <Routes>
            <Route path="/agents/:tokenId" element={<AgentDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </I18nProvider>,
  );
}

function renderEmbedded(tokenId = "token-1") {
  return render(
    <I18nProvider>
      <ToastProvider>
        <MemoryRouter initialEntries={[`/agents/${tokenId}`]}>
          <AgentDetailPage embedded workspaceTokenId={tokenId} />
        </MemoryRouter>
      </ToastProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.listBoards.mockResolvedValue(BOARDS);
  hoisted.listTokens.mockResolvedValue([
    { id: "token-1", name: "QA agent", paused: false },
  ]);
  hoisted.agentRuns.mockReturnValue({
    rows: [],
    loading: false,
    loadingMore: false,
    error: false,
    errorBoardIds: [],
    revokedBoardIds: [],
    staleBoardIds: [],
    hasMore: false,
    total: 0,
    lastLoadedAt: null,
    revision: 0,
    reload: vi.fn(),
    loadMore: vi.fn(),
  });
  hoisted.pauseToken.mockResolvedValue({ id: "token-1", paused: true });
  hoisted.resumeToken.mockResolvedValue({ id: "token-1", paused: false });
  hoisted.me.mockResolvedValue({ id: "user-1", token: null });
  hoisted.listAgentSessions.mockImplementation((boardId: string) =>
    Promise.resolve(
      boardId === "board-1"
        ? [session()]
        : [
            session({
              id: "session-2",
              boardId: "board-2",
              apiTokenId: "token-2",
            }),
          ],
    ),
  );
  hoisted.pauseAgentSession.mockResolvedValue(
    session({
      paused: true,
      pausedAt: Date.now(),
      pausedBy: "user-1",
      pausedReason: "Stop the loop",
      pauseScope: "session",
    }),
  );
  hoisted.resumeAgentSession.mockResolvedValue(session());
  hoisted.endAgentSession.mockResolvedValue(
    session({
      status: "completed",
      endedAt: Date.now(),
      endReason: "completed",
    }),
  );
});

it("keeps focus in the session details when refreshed controls are removed", () => {
  const active = {
    ...session(),
    boardTitle: "Launch",
    boardRole: "ADMIN" as const,
    cardTitle: null,
    tokenName: "QA agent",
    isOwnToken: true,
  };
  const display = (row: typeof active) => (
    <I18nProvider>
      <MemoryRouter>
        <SessionDetail
          row={row}
          missingId={null}
          now={Date.now()}
          isAgentToken={false}
          staleBoardIds={[]}
          onClose={() => {}}
          onSaved={() => {}}
          onOpenTokens={() => {}}
        />
      </MemoryRouter>
    </I18nProvider>
  );
  const { rerender } = render(display(active));
  screen.getByTestId("agents-session-pause").focus();
  rerender(
    display({
      ...active,
      paused: true,
      pauseScope: "session",
      pausedAt: Date.now(),
    }),
  );
  expect(screen.getByTestId("agents-session-resume")).toHaveFocus();
  rerender(display(active));
  expect(screen.getByTestId("agents-session-pause")).toHaveFocus();
  rerender(display({ ...active, status: "completed" }));
  expect(screen.getByRole("heading", { name: "QA agent" })).toHaveFocus();
});

describe("AgentDetailPage", () => {
  it("renders the agent identity and every session with its heartbeat", async () => {
    renderDetail();

    expect(await screen.findByTestId("agent-detail-name")).toHaveTextContent(
      "QA agent",
    );
    const sessions = screen.getAllByTestId("agent-session");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toHaveTextContent("Launch");
    expect(sessions[0]).toHaveTextContent("Nightly triage");
    expect(sessions[0]).toHaveTextContent("gpt-5");
    expect(sessions[0]).toHaveTextContent("run-1");
    expect(within(sessions[0]).getAllByTestId("agent-last-seen").length).toBe(
      1,
    );
    expect(screen.getByTestId("agent-detail-stat-sessions")).toHaveTextContent(
      "1",
    );
  });

  it("shows the lifecycle and one stale signal on a stale session card", async () => {
    hoisted.listAgentSessions.mockImplementation((boardId: string) =>
      Promise.resolve(
        boardId === "board-1"
          ? [
              session({
                status: "idle",
                stale: true,
                lastHeartbeatAt: Date.now() - 360_000,
              }),
            ]
          : [],
      ),
    );
    renderDetail();
    const card = await screen.findByTestId("agent-session");
    expect(within(card).getByTestId("agent-status-idle")).toHaveTextContent(
      "Idle",
    );
    expect(within(card).getAllByTestId("agent-stale-badge")).toHaveLength(1);
    expect(document.title).toBe("Agents — Janosik");
  });

  it("pauses a session with a reason and updates the row without a reload", async () => {
    renderDetail();
    await screen.findByTestId("agent-session-list");

    await userEvent.click(screen.getByTestId("agent-session-pause"));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(
      within(dialog).getByTestId("agent-action-reason"),
      "Stop the loop",
    );
    await userEvent.click(within(dialog).getByTestId("agent-action-confirm"));

    await waitFor(() =>
      expect(hoisted.pauseAgentSession).toHaveBeenCalledWith(
        "board-1",
        "session-1",
        "Stop the loop",
      ),
    );
    expect(await screen.findByTestId("agent-status-paused")).toHaveTextContent(
      "Paused",
    );
    expect(screen.queryByTestId("agent-pause-badge-session")).toBeNull();
    expect(screen.getByTestId("agent-session-resume")).toBeInTheDocument();
  });

  it("ends a session from the mocked confirmation and hides the controls", async () => {
    renderDetail();
    await screen.findByTestId("agent-session-list");

    await userEvent.click(screen.getByTestId("agent-session-end"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByTestId("agent-end-target")).toBeVisible();
    await userEvent.click(within(dialog).getByTestId("agent-action-confirm"));

    await waitFor(() =>
      expect(hoisted.endAgentSession).toHaveBeenCalledWith(
        "board-1",
        "session-1",
        { status: "completed" },
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("agent-session-end")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("agent-status-completed")).toBeVisible();
  });

  it("renders a MEMBER's session read-only", async () => {
    hoisted.listBoards.mockResolvedValue([{ ...BOARDS[0], role: "MEMBER" }]);
    renderDetail();

    await screen.findByTestId("agent-session-list");
    expect(screen.getByTestId("agent-read-only-notice")).toBeVisible();
    expect(screen.queryByTestId("agent-session-pause")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-session-end")).not.toBeInTheDocument();
  });

  it("shows a not-found state for a token with no visible sessions", async () => {
    renderDetail("token-missing");

    expect(await screen.findByTestId("agent-not-found")).toBeVisible();
  });

  it("renders the compact panel agent card with token info and recent runs", async () => {
    hoisted.agentRuns.mockReturnValue({
      ...hoisted.agentRuns(),
      rows: [
        {
          id: "run-1",
          boardId: "board-1",
          boardTitle: "Launch",
          boardRole: "ADMIN",
          apiTokenId: "token-1",
          agentSessionId: "session-1",
          actorId: "user-1",
          kind: "batch",
          status: "applied",
          clientRunId: null,
          planHash: null,
          approvalId: null,
          commandCount: 2,
          firstSeq: 1,
          lastSeq: 2,
          revertsRunId: null,
          createdAt: Date.now() - 60_000,
          appliedAt: Date.now() - 60_000,
          revertedAt: null,
          commandSummary: { actionTypes: ["ADD_CARD"], title: null },
        },
      ],
    });

    renderEmbedded();

    const info = await screen.findByTestId("agent-detail-info");
    expect(info).toHaveTextContent("QA agent");
    expect(info).toHaveTextContent("Launch");
    expect(info).toHaveTextContent("Sessions");
    expect(
      await screen.findByTestId("agent-detail-run-run-1"),
    ).toHaveTextContent("added 2 cards");
    expect(screen.queryByTestId("agent-detail-runs-empty")).toBeNull();
  });

  it("pauses an owned token from the panel footer", async () => {
    renderEmbedded();

    await screen.findByTestId("agent-detail-info");
    await userEvent.click(screen.getByTestId("agent-detail-pause"));
    const dialog = screen.getByTestId("agent-detail-pause-dialog");
    expect(dialog).toBeVisible();
    expect(dialog).toHaveTextContent(
      "Agents using this key cannot make new changes while paused.",
    );
    expect(dialog).not.toHaveTextContent(/403|agent_paused/);
    await userEvent.click(screen.getByTestId("agent-detail-pause-confirm"));

    await waitFor(() =>
      expect(hoisted.pauseToken).toHaveBeenCalledWith("token-1"),
    );
  });

  it("reports a refused pause as a key action while retaining the sessions", async () => {
    hoisted.pauseToken.mockRejectedValue(new Error("Service unavailable"));
    renderEmbedded();
    await screen.findByTestId("agent-detail-info");
    await userEvent.click(screen.getByTestId("agent-detail-pause"));
    await userEvent.click(screen.getByTestId("agent-detail-pause-confirm"));
    expect(
      await screen.findByText("Could not pause the agent key."),
    ).toBeVisible();
    expect(screen.getByTestId("agent-detail-info")).toBeInTheDocument();
  });

  it("uses Russian board count forms in the agent profile", async () => {
    await ensureLocale("ru");
    await defaultI18n.changeLanguage("ru");
    try {
      hoisted.listAgentSessions.mockImplementation(async (boardId: string) => [
        session({ id: "session-" + boardId, boardId }),
      ]);
      renderEmbedded();
      expect(await screen.findByText("2 доски")).toBeVisible();
      expect(screen.queryByText("2 boards")).not.toBeInTheDocument();
    } finally {
      await defaultI18n.changeLanguage("en");
    }
  });

  it("keeps another user's token read-only in the panel", async () => {
    hoisted.listTokens.mockResolvedValue([]);
    renderEmbedded();

    await screen.findByTestId("agent-detail-info");
    expect(screen.getByTestId("agent-detail-readonly")).toBeVisible();
    expect(screen.queryByTestId("agent-detail-pause")).toBeNull();
  });

  it("keeps a partial board failure visible in the panel card", async () => {
    hoisted.listAgentSessions.mockImplementation((boardId: string) =>
      boardId === "board-1"
        ? Promise.resolve([session()])
        : Promise.reject(new Error("board unavailable")),
    );
    renderEmbedded();

    expect(
      await screen.findByTestId("agent-detail-partial-error"),
    ).toBeVisible();
    expect(screen.getByTestId("agent-detail-info")).toBeVisible();
  });

  it("does not turn a failed recent-runs fetch into an empty state", async () => {
    hoisted.agentRuns.mockReturnValue({
      ...hoisted.agentRuns(),
      error: true,
    });
    renderEmbedded();

    await screen.findByTestId("agent-detail-info");
    expect(screen.getByTestId("agent-detail-runs-error")).toBeVisible();
    expect(screen.queryByTestId("agent-detail-runs-empty")).toBeNull();
  });

  it("does not offer a no-op resume for a stop-all-only pause", async () => {
    hoisted.listTokens.mockResolvedValue([
      {
        id: "token-1",
        name: "QA agent",
        paused: true,
        individualPausedAt: null,
        stopAllPausedAt: Date.now(),
      },
    ]);
    renderEmbedded();

    await screen.findByTestId("agent-detail-info");
    expect(screen.getByTestId("agent-detail-stop-all")).toBeVisible();
    expect(screen.queryByTestId("agent-detail-pause")).toBeNull();
  });
});

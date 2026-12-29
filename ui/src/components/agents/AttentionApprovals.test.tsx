import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSessionDto,
  ApprovalRequestDto,
  Board,
} from "@janosik/shared";

import { I18nProvider } from "@/i18n";
import { overviewItem } from "@/test/agents-overview";
import { useAgentSessionEvents } from "@/components/agents/use-agent-events";
import { BoardLiveProvider, createBoardLive } from "@/store/board-live";
import { AgentControlFooterContext } from "@/components/agents/agent-control-footer-context";

const hoisted = vi.hoisted(() => ({
  getApproval: vi.fn(),
  getBoard: vi.fn(),
  listMembers: vi.fn(),
  listAgentSessions: vi.fn(),
  listTokens: vi.fn(),
  decideApproval: vi.fn(),
  cancelApproval: vi.fn(),
}));

vi.mock("@/api/client", () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly body: unknown,
      message?: string,
    ) {
      super(message ?? `HTTP ${status}`);
      this.name = "ApiError";
    }
    get offline(): boolean {
      return this.status === 0;
    }
  }
  return {
    ApiError,
    isApiEnabled: () => true,
    apiBaseUrl: () => "http://api.test/api/v1",
    api: {
      getAccessToken: () => null,
      getApproval: hoisted.getApproval,
      getBoard: hoisted.getBoard,
      listMembers: hoisted.listMembers,
      listAgentSessions: hoisted.listAgentSessions,
      listTokens: hoisted.listTokens,
      decideApproval: hoisted.decideApproval,
      cancelApproval: hoisted.cancelApproval,
    },
  };
});

import {
  AttentionApprovalDetail,
  AttentionApprovalList,
  type AttentionApprovalRow,
} from "@/components/agents/AttentionApprovals";

const CARD_TITLE = "Card claim visibility";
const AGENT = "Claude Code — audit";

const BOARD: Board = {
  id: "board-1",
  title: "Launch",
  columns: [],
  cards: {
    "card-1": {
      id: "card-1",
      title: CARD_TITLE,
      labelIds: [],
      createdAt: 0,
      updatedAt: 0,
    },
  },
  labels: [],
  createdAt: 0,
  updatedAt: 0,
};

function approval(
  overrides: Partial<ApprovalRequestDto> = {},
): ApprovalRequestDto {
  const now = Date.now();
  return {
    id: "approval-1",
    boardId: "board-1",
    cardId: "card-1",
    requestedBy: "user-1",
    requestedByTokenId: "token-1",
    agentSessionId: null,
    kind: "destructive",
    actionType: "DELETE_CARD",
    // Legacy seed: straight single quotes and no `Apply ` prefix.
    summary: "Delete card 'Card claim visibility'",
    risk: "medium",
    planHash: "a".repeat(64),
    status: "pending",
    expiresAt: now + 30 * 60_000,
    decidedBy: null,
    decidedAt: null,
    decisionComment: null,
    runId: null,
    consumedAt: null,
    createdAt: now - 60_000,
    impact: { comments: 3, attachments: 2 },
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
    ...overrides,
  };
}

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
    currentCardId: null,
    currentRunId: null,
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

function renderList(overrides: Partial<AttentionApprovalRow> = {}) {
  const row: AttentionApprovalRow = {
    ...overviewItem({
      summary: "Delete card 'Card claim visibility'",
      impact: { comments: 3, attachments: 2 },
      ...overrides,
    }),
    agentName: AGENT,
    ...overrides,
  };
  return render(
    <I18nProvider>
      <AttentionApprovalList
        rows={[row]}
        filter="needs"
        onFilterChange={() => {}}
        selectedId={null}
        onSelect={() => {}}
        onReject={() => {}}
        now={Date.now()}
      />
    </I18nProvider>,
  );
}

function renderDetail(
  detail: ApprovalRequestDto = approval(),
  fallbackAgentName: string | null = AGENT,
  variant: "global" | "board" = "global",
  onBack?: () => void,
  footerHost: HTMLElement | null = null,
) {
  hoisted.getApproval.mockResolvedValue(detail);
  return render(
    <MemoryRouter>
      <I18nProvider>
        <AgentControlFooterContext.Provider value={footerHost}>
          <AttentionApprovalDetail
            boardId="board-1"
            approvalId={detail.id}
            boardTitle="Launch"
            fallbackAgentName={fallbackAgentName ?? undefined}
            variant={variant}
            onBack={onBack}
            onChanged={() => {}}
          />
        </AgentControlFooterContext.Provider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe("AttentionApprovals", () => {
  it("offers the full hash for manual copying when both clipboard paths refuse", async () => {
    const user = userEvent.setup();
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new Error("Denied"));
    const execCommand = vi.fn().mockReturnValue(false);
    const previous = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });
    try {
      const request = approval();
      renderDetail(request);
      const copy = await screen.findByTestId("approval-copy-hash");
      await user.click(copy);
      expect(
        await screen.findByRole("textbox", { name: "Copy manually" }),
      ).toHaveValue(request.planHash);
      expect(copy.querySelector(".lucide-check")).toBeNull();
      expect(write).toHaveBeenCalledWith(request.planHash);
      expect(execCommand).toHaveBeenCalledWith("copy");

      execCommand.mockReturnValue(true);
      await user.click(copy);
      await waitFor(() =>
        expect(copy.querySelector(".lucide-check")).toBeInTheDocument(),
      );
      expect(
        screen.queryByRole("textbox", { name: "Copy manually" }),
      ).toBeNull();
    } finally {
      write.mockRestore();
      if (previous) Object.defineProperty(document, "execCommand", previous);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("uses the mockup board-detail header spacing", async () => {
    renderDetail(approval(), AGENT, "board");
    const header = (
      await screen.findByTestId("agents-approval-detail")
    ).querySelector("header");
    expect(header?.className).toContain("pt-3.5");
    expect(header?.className).toContain("pb-2.5");
    const subRow = header?.querySelector("div[class*='mt-1.5']");
    expect(subRow?.className).toContain("mb-2.5");
  });
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.getBoard.mockResolvedValue(BOARD);
    hoisted.listMembers.mockResolvedValue([]);
    hoisted.listAgentSessions.mockResolvedValue([]);
    hoisted.listTokens.mockResolvedValue([{ id: "token-1", name: AGENT }]);
    hoisted.decideApproval.mockImplementation((async (
      _boardId: string,
      _approvalId: string,
      body: { decision: "approve" | "reject" },
    ) => ({
      ...approval(),
      status: body.decision === "approve" ? "approved" : "rejected",
      decidedBy: "user-1",
      decidedAt: Date.now(),
    })) as never);
  });

  it("rewrites a legacy DELETE_CARD summary with curly quotes", () => {
    const { container } = renderList();
    expect(container).toHaveTextContent("Delete card “Card claim visibility”");
    expect(container).not.toHaveTextContent(
      "Delete card 'Card claim visibility'",
    );
  });

  it("uses the mockup impact sentence with real comment and attachment counts", () => {
    const { container } = renderList();
    expect(container).toHaveTextContent(
      "Claude Code — audit asks to run DELETE_CARD. This removes 1 card — “Card claim visibility” and its 3 comments, 2 attachments and history will be deleted.",
    );
  });

  it("omits a zero-count clause", () => {
    const { container } = renderList({
      impact: { comments: 0, attachments: 1 },
    });
    expect(container).toHaveTextContent(
      "This removes 1 card — “Card claim visibility” and its 1 attachment and history will be deleted.",
    );
    expect(container).not.toHaveTextContent("0 comments");
  });

  it("falls back to history when both counts are zero", () => {
    const { container } = renderList({
      impact: { comments: 0, attachments: 0 },
    });
    expect(container).toHaveTextContent(
      "This removes 1 card — “Card claim visibility” and its history will be deleted.",
    );
  });

  it("names the categories without numbers when impact is not loaded", () => {
    const { container } = renderList({ impact: undefined });
    expect(container).toHaveTextContent(
      "This removes 1 card — “Card claim visibility” and its comments, attachments and history will be deleted.",
    );
  });

  it("uses the mockup warning tone for the eyebrow, risk chip and pending card", () => {
    const { container } = renderList();
    expect(screen.getByText("Approval · needs decision")).toHaveClass(
      "text-[color:var(--warning)]",
    );
    expect(screen.getByTestId("approval-risk")).toHaveClass(
      "border-[color-mix(in_oklab,var(--warning)_36%,var(--border))]",
      "bg-[color-mix(in_oklab,var(--warning)_7%,transparent)]",
      "text-[color:var(--warning)]",
    );
    expect(container.querySelector("article")).toHaveClass(
      "bg-[color-mix(in_oklab,var(--warning)_4%,var(--surface))]",
    );
  });

  it("shows the exact plan and the decision dialog impact", async () => {
    const user = userEvent.setup();
    renderDetail();

    expect(
      await screen.findByRole("heading", {
        name: "Delete card “Card claim visibility”",
      }),
    ).toBeInTheDocument();
    expect(await screen.findByTestId("approval-plan")).toHaveTextContent(
      "DELETE_CARD",
    );
    expect(screen.queryByTestId("agents-approval-impact")).toBeNull();

    await user.click(screen.getByTestId("approval-approve"));
    const dialog = await screen.findByTestId("approval-approve-dialog");
    expect(dialog).toHaveTextContent(
      "1 command. Delete card 'Card claim visibility'. Target: card Card claim visibility.",
    );
  });

  it("expires an open confirmation at the deadline and blocks stale submission", async () => {
    vi.useFakeTimers();
    try {
      const expiresAt = Date.now() + 1_000;
      await act(async () => {
        renderDetail(approval({ expiresAt }));
      });
      fireEvent.click(screen.getByTestId("approval-approve"));
      const confirm = screen.getByTestId("approval-confirm");
      // A suspended tab can receive input before its queued timer runs.
      vi.setSystemTime(expiresAt);
      fireEvent.click(confirm);
      expect(hoisted.decideApproval).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(screen.queryByTestId("approval-approve")).not.toBeInTheDocument();
      expect(screen.getByTestId("approval-status")).toHaveAttribute(
        "data-status",
        "expired",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the actual destination in a completion approval and its confirmation", async () => {
    hoisted.getBoard.mockResolvedValue({
      ...BOARD,
      columns: [{ id: "complete", title: "Complete", cardIds: [] }],
    });
    renderDetail(
      approval({
        kind: "done",
        actionType: "MOVE_CARD",
        summary: "Apply MOVE_CARD (1 command)",
        plan: {
          schemaVersion: 1,
          boardId: BOARD.id,
          commands: [
            {
              commandId: "move",
              action: {
                type: "MOVE_CARD",
                cardId: "card-1",
                toColumnId: "complete",
              },
            },
          ],
        },
      }),
    );
    expect(await screen.findByText("to Complete")).toBeVisible();
    await userEvent.click(screen.getByTestId("approval-approve"));
    expect(screen.getByTestId("approval-approve-dialog")).toHaveTextContent(
      "Moves to “Complete”.",
    );
  });

  it("uses the resolved token name and opens Account → API keys from the token dialog", async () => {
    const user = userEvent.setup();
    const openApiKeys = vi.fn();
    window.addEventListener("janosik:open-api-keys", openApiKeys);
    renderDetail();

    const trigger = await screen.findByTestId("approval-token-link");
    await user.click(trigger);
    const dialog = await screen.findByTestId("approval-token-dialog");
    expect(
      within(dialog).getByRole("heading", {
        name: `Your token · ${AGENT}`,
      }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByTestId("approval-token-impact"),
    ).toHaveTextContent(
      "This link is shown only for your own token. Other members' tokens stay read-only and expose no settings action.",
    );
    expect(within(dialog).queryByText("token-1")).toBeNull();

    await user.click(within(dialog).getByTestId("approval-token-open-account"));
    expect(openApiKeys).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByTestId("approval-token-dialog")).toBeNull(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
    window.removeEventListener("janosik:open-api-keys", openApiKeys);
  });

  it("keeps another member's token read-only with no settings action", async () => {
    const user = userEvent.setup();
    hoisted.listTokens.mockResolvedValue([
      { id: "token-own", name: "My token" },
    ]);
    renderDetail(approval({ requestedByTokenId: "token-other" }));

    const staticToken = await screen.findByTestId("approval-token-static");
    expect(staticToken).toHaveAttribute("data-ownership", "other");
    expect(staticToken).toHaveTextContent(`Token: ${AGENT} (other member)`);
    expect(screen.queryByTestId("approval-token-link")).toBeNull();
    expect(screen.queryByTestId("approval-token-open-account")).toBeNull();

    await user.click(staticToken);
    expect(screen.queryByTestId("approval-token-dialog")).toBeNull();
  });

  it("attributes the approval to the token, not the session name", async () => {
    hoisted.listTokens.mockResolvedValue([
      { id: "token-own", name: "My token" },
    ]);
    hoisted.listAgentSessions.mockResolvedValue([
      session({
        id: "session-other",
        apiTokenId: "token-other",
        name: "Docs build",
        tokenName: "Docs agent",
        status: "waiting_approval",
      }),
    ]);
    // A stale parent fallback must not win over the session's token name.
    renderDetail(
      approval({
        requestedByTokenId: "token-other",
        agentSessionId: "session-other",
      }),
      "Docs build",
    );

    const detail = await screen.findByTestId("agents-approval-detail");
    expect(detail).toHaveTextContent("Docs agent asks to run DELETE_CARD");
    expect(detail).not.toHaveTextContent("Docs build asks");
    expect(within(detail).getAllByText("Docs agent").length).toBeGreaterThan(1);
    expect(within(detail).getByText("Session")).toBeInTheDocument();
    expect(within(detail).getByText("Docs build")).toBeInTheDocument();
  });

  it("shortens a fallback token id in the board attribution and related link", async () => {
    const longToken = "px-token-release-archive";
    renderDetail(
      approval({
        requestedByTokenId: longToken,
        agentSessionId: null,
      }),
      null,
      "board",
    );

    const detail = await screen.findByTestId("agents-approval-detail");
    expect(detail).toHaveTextContent("px-token…rchive");
    expect(detail).not.toHaveTextContent(longToken);
    const staticToken = await screen.findByTestId("approval-token-static");
    expect(staticToken).toHaveTextContent("Token: px-token…rchive");
    expect(staticToken).not.toHaveTextContent("px-token-rele…");
  });

  it("keeps typed text and focus during the 30-second detail refresh", async () => {
    vi.useFakeTimers();
    try {
      const detail = approval();
      renderDetail(detail);
      await act(async () => {});
      fireEvent.click(screen.getByTestId("approval-reject"));
      const reason = screen.getByRole("textbox");
      reason.focus();
      fireEvent.change(reason, { target: { value: "Preserve evidence" } });
      let finish!: (value: ApprovalRequestDto) => void;
      hoisted.getApproval.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );

      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(hoisted.getApproval).toHaveBeenCalledTimes(2);
      expect(
        screen.getByRole("status", { name: "Refreshing approval" }),
      ).toBeVisible();
      expect(screen.getByTestId("approval-plan")).toBeVisible();
      expect(reason).toHaveValue("Preserve evidence");
      expect(reason).toHaveFocus();

      await act(async () => finish(detail));
      expect(screen.getByRole("textbox")).toBe(reason);
      expect(reason).toHaveValue("Preserve evidence");
      expect(reason).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it("announces an external decision from the global stream's SSE parser", async () => {
    const pending = approval();
    hoisted.getApproval.mockResolvedValue(pending);
    const live = createBoardLive();
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        writer = controller;
      },
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(stream));
    function GlobalDetail() {
      useAgentSessionEvents(["board-1"], undefined);
      return (
        <AttentionApprovalDetail
          boardId="board-1"
          approvalId={pending.id}
          boardTitle="Launch"
          onChanged={() => {}}
        />
      );
    }
    const { unmount } = render(
      <MemoryRouter>
        <I18nProvider>
          <BoardLiveProvider live={live}>
            <GlobalDetail />
          </BoardLiveProvider>
        </I18nProvider>
      </MemoryRouter>,
    );
    try {
      expect(await screen.findByTestId("approval-approve")).toBeVisible();
      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith(
          expect.stringContaining("/boards/board-1/events?presence=0"),
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        ),
      );
      hoisted.getApproval.mockResolvedValue(
        approval({ status: "rejected", decisionComment: "External decision" }),
      );
      const encoder = new TextEncoder();
      await act(async () => {
        writer.enqueue(
          encoder.encode('data: {"type":"approval","approvalId":'),
        );
        writer.enqueue(
          encoder.encode(
            JSON.stringify(pending.id) + ',"status":"rejected","at":1}\r\n\r\n',
          ),
        );
      });
      await waitFor(() =>
        expect(screen.getByTestId("approval-status")).toHaveAttribute(
          "data-status",
          "rejected",
        ),
      );
      expect(screen.getByTestId("approval-status")).toHaveAttribute(
        "role",
        "status",
      );
      expect(screen.queryByTestId("approval-approve")).toBeNull();
    } finally {
      unmount();
      writer.close();
      fetchSpy.mockRestore();
    }
  });

  it("keeps the global decided footer Close detail at 32 px", async () => {
    renderDetail(
      approval({
        status: "approved",
        decidedBy: "user-1",
        decidedAt: Date.now(),
      }),
      AGENT,
      "global",
      () => {},
    );

    const close = await screen.findByRole("button", { name: "Close detail" });
    expect(close.className).toContain("h-8");
    expect(close.className).toContain("px-[11px]");
    expect(close.className).toContain("text-ui-label");
    expect(close.className).not.toContain("h-7");
  });

  it("keeps the board decided footer Close at 28 px", async () => {
    const host = document.createElement("div");
    renderDetail(
      approval({
        status: "approved",
        decidedBy: "user-1",
        decidedAt: Date.now(),
      }),
      AGENT,
      "board",
      () => {},
      host,
    );

    await screen.findByTestId("agents-approval-detail");
    await waitFor(() => expect(host.textContent).toContain("Close"));
    const close = [...host.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Close",
    );
    expect(close).toBeDefined();
    expect(close?.className).toContain("h-7");
    expect(close?.className).toContain("px-[9px]");
    expect(close?.className).toContain("text-ui-label");
    expect(close?.className).not.toContain("h-8");
  });
});

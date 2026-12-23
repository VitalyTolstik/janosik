import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Bot } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/Toast";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { I18nProvider } from "@/i18n";
import { AgentActivity } from "./AgentActivity";

const updatePolicy = vi.hoisted(() => vi.fn());
const decideApproval = vi.hoisted(() => vi.fn());

vi.mock("@/api/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/api/client")>();
  const approval = {
    id: "request",
    actionType: "DELETE_CARD",
    status: "pending",
    risk: "medium",
    planHash: "exact-plan",
    plan: { commands: [{ action: { type: "DELETE_CARD", cardId: "card" } }] },
  };
  const run = { id: "run", kind: "batch", status: "applied", createdAt: 1 };
  return {
    ...original,
    api: {
      listApprovals: async () => [approval],
      getApproval: async () => approval,
      decideApproval,
      listAgentSessions: async () => [
        {
          id: "session",
          boardId: "board",
          name: "Reviewer",
          status: "active",
          pausedAt: null,
          endedAt: null,
        },
      ],
      listRuns: async () => [run],
      previewRunRevert: async () => ({ run, canRevert: true, diff: ["UNDO"] }),
      updateBoardAgentPolicy: updatePolicy,
      getBoardAgentPolicy: async () => ({
        version: 3,
        effective: { requireApprovalFor: [] },
      }),
    },
  };
});

function start() {
  render(
    <MemoryRouter>
      <I18nProvider>
        <ToastProvider>
          <BoardWorkspace
            chrome={null}
            routePanel={{ id: "agents", close: vi.fn() }}
          >
            <WorkspacePanel
              id="agents"
              icon={Bot}
              title="Agents"
              testId="parent"
              preserveWhenNested
              flush
              fill
            >
              <AgentActivity boardId="board" />
            </WorkspacePanel>
          </BoardWorkspace>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return userEvent.setup();
}

it("switches the Done approval policy without a duplicate panel heading", async () => {
  const user = start();
  const control = await screen.findByRole("switch", {
    name: "Require my approval before agents move cards to Done",
  });
  expect(screen.queryByRole("heading", { name: "Agent activity" })).toBeNull();
  expect(control).toHaveAttribute("aria-checked", "false");
  updatePolicy.mockResolvedValueOnce({
    effective: { requireApprovalFor: ["move_to_done"] },
  });
  await user.click(control);
  expect(updatePolicy).toHaveBeenCalledWith("board", {
    version: 3,
    policy: { requireApprovalFor: ["move_to_done"] },
  });
});

it.each([
  ["Pause session", "agent-action-confirm"],
  ["Review rollback", "UNDO"],
  ["Review plan", "DELETE_CARD"],
])(
  "opens %s inside the agents outlet and restores the list on Back",
  async (name, detail) => {
    const user = start();
    const opener = await screen.findByRole("button", { name });
    await user.click(opener);
    const review = await screen.findByRole("dialog");
    expect(review).toHaveAttribute("aria-modal", "false");
    expect(review).toHaveAttribute("data-workspace-panel");
    expect(screen.getByTestId("parent")).toHaveAttribute("hidden");
    if (name === "Pause session") {
      expect(within(review).getByTestId(detail)).toBeEnabled();
      expect(within(review).getByTestId("agent-action-reason")).toHaveFocus();
    } else {
      expect(review).toHaveTextContent(detail);
    }
    await user.click(within(review).getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  },
);

it("leaves the plan open until the exact approval is acknowledged", async () => {
  const user = start();
  let resolve!: () => void;
  decideApproval.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  await user.click(await screen.findByRole("button", { name: "Review plan" }));
  const review = await screen.findByRole("dialog");
  await user.click(within(review).getByRole("button", { name: "Approve" }));
  await user.keyboard("{Escape}");
  expect(review).toBeInTheDocument();
  expect(decideApproval).toHaveBeenCalledWith("board", "request", {
    decision: "approve",
    planHash: "exact-plan",
  });
  resolve();
  await screen.findByRole("button", { name: "Review plan" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

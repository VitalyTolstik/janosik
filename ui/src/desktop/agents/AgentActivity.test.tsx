import type { Board } from "@janosik/shared";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Bot } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/Toast";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { I18nProvider } from "@/i18n";
import { defaultI18n, ensureLocale } from "@/i18n/i18n";
import { AgentActivity } from "./AgentActivity";
import { api, ApiError } from "@/api/client";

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

afterEach(() => {
  vi.restoreAllMocks();
  updatePolicy.mockReset();
  decideApproval.mockReset();
});

const boardColumns = [
  { id: "draft", title: "Draft", cardIds: ["card"], createdAt: 1 },
  { id: "complete", title: "Complete", cardIds: [], createdAt: 1 },
  { id: "delivered", title: "Delivered", cardIds: [], createdAt: 1 },
  { id: "parked", title: "Parked", cardIds: [], createdAt: 1 },
];

function start(
  board: Pick<Board, "columns" | "workflow"> = {
    columns: boardColumns.slice(0, 2),
  },
) {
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
              <AgentActivity boardId="board" board={board} />
            </WorkspacePanel>
          </BoardWorkspace>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return userEvent.setup();
}

it("uses the last column for the completion policy when no workflow is configured", async () => {
  const user = start();
  const control = await screen.findByRole("switch", {
    name: "Require my approval before agents move cards to Complete",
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
  {
    lang: "en" as const,
    policy:
      "Require my approval before agents move cards to Complete or Delivered",
    inspect: "Review plan",
    destination: "Moves to “Delivered”.",
  },
  {
    lang: "ru" as const,
    policy: "Запрашивать моё согласие на переход в «Complete» или «Delivered»",
    inspect: "Проверить план",
    destination: "Перемещение в колонку «Delivered».",
  },
])(
  "names the configured columns and the exact move destination in $lang",
  async ({ lang, policy, inspect, destination }) => {
    const oldLanguage = defaultI18n.language;
    await ensureLocale(lang);
    await defaultI18n.changeLanguage(lang);
    try {
      const plan = {
        schemaVersion: 1 as const,
        boardId: "board",
        commands: [
          {
            commandId: "move-known",
            action: {
              type: "MOVE_CARD",
              cardId: "card",
              fromColumnId: "draft",
              toColumnId: "delivered",
              fromIndex: 0,
              toIndex: 0,
            },
          },
          {
            commandId: "move-unknown",
            action: {
              type: "MOVE_CARD",
              cardId: "other-card",
              fromColumnId: "draft",
              toColumnId: "removed",
              fromIndex: 0,
              toIndex: 0,
            },
          },
        ],
      };
      const approval = await api.getApproval("board", "request");
      vi.spyOn(api, "getApproval").mockResolvedValue({
        ...approval,
        actionType: "MOVE_CARD",
        plan,
      });
      const user = start({
        columns: boardColumns,
        workflow: {
          schemaVersion: 1,
          enabled: false,
          doneColumnIds: ["complete", "delivered"],
          transitions: [],
        },
      });
      expect
        .soft(await screen.findByRole("switch"))
        .toHaveAccessibleName(policy);
      await user.click(await screen.findByRole("button", { name: inspect }));
      const review = await screen.findByRole("dialog");
      expect(within(review).getByRole("listitem")).toHaveTextContent(
        destination,
      );
      expect(review.querySelector("pre")?.textContent).toBe(
        JSON.stringify(plan, null, 2),
      );
    } finally {
      cleanup();
      await defaultI18n.changeLanguage(oldLanguage);
    }
  },
);

it("uses a generic rule label when there is no completion column to name", async () => {
  start({ columns: [] });
  expect(
    await screen.findByRole("switch", {
      name: "Require my approval before agents move cards to a completion column",
    }),
  ).toBeVisible();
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

it("keeps a failed details read visible through a successful list refresh until retry", async () => {
  const list = vi.spyOn(api, "listApprovals");
  vi.spyOn(api, "getApproval").mockRejectedValueOnce(new ApiError(0, null));
  const user = start();
  const review = await screen.findByRole("button", { name: "Review plan" });
  await user.click(review);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Could not open the details",
  );
  expect(screen.queryByRole("dialog")).toBeNull();

  await user.click(review);
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["Review plan", "Review rollback"])(
  "restores %s after Escape even if focus leaves the opener while the request is pending",
  async (name) => {
    let finish!: () => void;
    if (name === "Review plan") {
      const approval = await api.getApproval("board", "request");
      vi.spyOn(api, "getApproval").mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(approval);
          }),
      );
    } else {
      const preview = await api.previewRunRevert("board", "run");
      vi.spyOn(api, "previewRunRevert").mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(preview);
          }),
      );
    }
    const user = start();
    const opener = await screen.findByRole("button", { name });
    await user.click(opener);
    expect(opener).toBeDisabled();
    opener.blur();
    await act(async () => finish());
    expect(await screen.findByRole("dialog")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(opener).toHaveFocus();
  },
);

it("shows the stale status until a refresh sees the renewed heartbeat", async () => {
  const [session] = await api.listAgentSessions("board");
  vi.spyOn(api, "listAgentSessions").mockResolvedValueOnce([
    { ...session, stale: true },
  ]);
  const user = start();
  expect(await screen.findByText("Stale")).toBeVisible();
  expect(screen.queryByTestId("agent-status-active")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByTestId("agent-status-active")).toBeVisible();
  expect(screen.queryByText("Stale")).toBeNull();
});

it("keeps an approval conflict and current status visible after refreshing the list", async () => {
  const list = vi.spyOn(api, "listApprovals");
  const detail = vi.spyOn(api, "getApproval");
  decideApproval.mockRejectedValueOnce(
    new ApiError(409, { code: "approval_conflict" }),
  );
  const user = start();
  await user.click(await screen.findByRole("button", { name: "Review plan" }));
  const review = await screen.findByRole("dialog");
  await user.click(within(review).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
  expect(detail).toHaveBeenCalledTimes(2);
  expect(within(review).getByRole("alert")).toHaveTextContent(
    "The decision was not saved",
  );
  expect(within(review).getByText("Pending")).toBeVisible();
});

it("keeps a rule save failure visible after refresh and clears it after a successful retry", async () => {
  const read = vi.spyOn(api, "getBoardAgentPolicy");
  const user = start();
  const control = await screen.findByRole("switch");
  const current = await api.getBoardAgentPolicy("board");
  updatePolicy.mockRejectedValueOnce(
    new ApiError(409, { code: "version_conflict" }),
  );
  read.mockResolvedValueOnce({ ...current, version: 4 });
  await user.click(control);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "The approval rule was not saved",
  );
  expect(control).not.toBeChecked();

  read.mockResolvedValue({
    ...current,
    version: 5,
    effective: { ...current.effective, requireApprovalFor: ["move_to_done"] },
  });
  updatePolicy.mockImplementationOnce(() => api.getBoardAgentPolicy("board"));
  await user.click(control);
  await waitFor(() => expect(control).toBeChecked());
  expect(updatePolicy).toHaveBeenLastCalledWith(
    "board",
    expect.objectContaining({ version: 4 }),
  );
  expect(screen.queryByRole("alert")).toBeNull();
});

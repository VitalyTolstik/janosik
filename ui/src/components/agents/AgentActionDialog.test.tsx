import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

import { ApiError, api } from "@/api/client";
import { AgentActionDialog } from "@/components/agents/AgentActionDialog";
import { ToastProvider } from "@/components/Toast";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { prepareSlots, SlotsContext } from "@/extensions/slots";
import { I18nProvider } from "@/i18n";

function SessionHarness() {
  const [open, setOpen] = useState(false);
  return (
    <BoardWorkspace
      routeKey="/agents"
      chrome={
        <button type="button" onClick={() => setOpen(true)}>
          Open resume
        </button>
      }
    >
      {open && (
        <AgentActionDialog
          action="resume"
          row={{
            id: "session",
            apiTokenId: "token",
            boardId: "board",
            boardTitle: "Release",
            name: "Review agent",
            tokenName: null,
          }}
          onClose={() => setOpen(false)}
          onSaved={() => {}}
        />
      )}
    </BoardWorkspace>
  );
}

afterEach(() => vi.restoreAllMocks());

it("keeps a Cloud session refusal in the non-modal panel with an explicit retry", async () => {
  const resume = vi.spyOn(api, "resumeAgentSession").mockRejectedValue(
    new ApiError(409, {
      details: {
        quota: {
          version: 1,
          metric: "sessions",
          scope: "account",
          unit: "sessions/account",
          used: 1,
          limit: 1,
        },
      },
    }),
  );
  const slots = prepareSlots({
    formatQuotaError: (quota) =>
      `Agent sessions (${quota.used} / ${quota.limit})`,
  });
  render(
    <SlotsContext.Provider value={slots}>
      <I18nProvider>
        <ToastProvider>
          <MemoryRouter>
            <SessionHarness />
          </MemoryRouter>
        </ToastProvider>
      </I18nProvider>
    </SlotsContext.Provider>,
  );

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open resume" }));
  const panel = await screen.findByTestId("agent-action-dialog");
  expect(panel).toHaveAttribute("aria-modal", "false");
  const reason = within(panel).getByTestId("agent-action-reason");
  expect(reason).toHaveFocus();
  await user.type(reason, "Continue the review");
  const confirm = within(panel).getByTestId("agent-action-confirm");
  await user.click(confirm);
  expect(await within(panel).findByRole("alert")).toHaveTextContent(
    "Agent sessions (1 / 1)",
  );
  expect(reason).toHaveValue("Continue the review");
  expect(resume).toHaveBeenCalledTimes(1);
  await user.click(confirm);
  expect(resume).toHaveBeenCalledTimes(2);
  expect(resume).toHaveBeenLastCalledWith(
    "board",
    "session",
    "Continue the review",
  );
  await user.keyboard("{Escape}");
  expect(screen.queryByTestId("agent-action-dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Open resume" })).toHaveFocus();
});

import { useState, type ReactNode } from "react";
import { Keyboard } from "lucide-react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  createMemoryRouter,
  Link,
  RouterProvider,
  useLocation,
} from "react-router-dom";
import { expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";

import { I18nProvider } from "@/i18n";

import { BoardWorkspace } from "./BoardWorkspace";
import { WorkspacePanel } from "./WorkspacePanel";
import { useWorkspacePanel, type PanelLeaveDecision } from "./workspace-panel";
import { WorkspaceRouteGuard } from "./WorkspaceRouteGuard";
import { useWorkspaceNavigation } from "./use-workspace-navigation";
import { ToastProvider, useToast } from "@/components/Toast";

function PanelHarness() {
  const { openPanel } = useWorkspacePanel();

  return (
    <>
      <button onClick={(event) => openPanel("first", event.currentTarget)}>
        First panel
      </button>
      <button onClick={(event) => openPanel("second", event.currentTarget)}>
        Second panel
      </button>
      <WorkspacePanel id="first" title="First" icon={Keyboard}>
        <input aria-label="Draft" defaultValue="" />
      </WorkspacePanel>
      <WorkspacePanel id="second" title="Second" icon={Keyboard}>
        <p>Second view</p>
      </WorkspacePanel>
    </>
  );
}

function ToastHarness() {
  const toast = useToast();
  const { openPanel } = useWorkspacePanel();
  return (
    <>
      <button onClick={() => openPanel("agents")}>Open agents</button>
      <WorkspacePanel id="agents" title="Agents" icon={Keyboard}>
        <button onClick={() => toast.success("Hash copied")}>Copy hash</button>
      </WorkspacePanel>
    </>
  );
}

function ApprovalRouteHarness() {
  const { routePanel } = useWorkspaceNavigation();
  return (
    <BoardWorkspace routePanel={routePanel} chrome={null}>
      <WorkspacePanel id="agents" title="Agents" icon={Keyboard}>
        <Link to="?section=attention&board=fixture&approval=approval-1&account=tokens">
          Open key settings
        </Link>
      </WorkspacePanel>
      <WorkspacePanel id="account" title="Key settings" icon={Keyboard}>
        <p>API keys</p>
      </WorkspacePanel>
      <BoardLocation />
    </BoardWorkspace>
  );
}

function BackHarness({ onBack }: { onBack: () => void }) {
  const { openPanel } = useWorkspacePanel();

  return (
    <>
      <button onClick={(event) => openPanel("back", event.currentTarget)}>
        Open back panel
      </button>
      <WorkspacePanel
        id="back"
        title="Back panel"
        icon={Keyboard}
        onBack={onBack}
      >
        <input aria-label="Draft" />
      </WorkspacePanel>
    </>
  );
}

function ConfirmationHarness() {
  const { openPanel } = useWorkspacePanel();
  const [confirm, setConfirm] = useState(false);

  return (
    <>
      <button onClick={(event) => openPanel("form", event.currentTarget)}>
        Open form
      </button>
      <WorkspacePanel
        id="form"
        title="Form"
        icon={Keyboard}
        onEscape={() => {
          if (!confirm) return false;
          setConfirm(false);
          return true;
        }}
      >
        <button onClick={() => setConfirm(true)}>Delete</button>
        {confirm ? <p role="status">Confirm in the panel</p> : null}
      </WorkspacePanel>
    </>
  );
}

function GuardHarness() {
  const { openPanel } = useWorkspacePanel();
  const [draft, setDraft] = useState("");
  const [confirm, setConfirm] = useState<PanelLeaveDecision | null>(null);

  return (
    <>
      <button onClick={(event) => openPanel("form", event.currentTarget)}>
        Open form
      </button>
      <button onClick={(event) => openPanel("other", event.currentTarget)}>
        Open another panel
      </button>
      <WorkspacePanel
        id="form"
        title="Form"
        icon={Keyboard}
        onBeforeLeave={(decision) => {
          if (draft) setConfirm(decision);
          else decision.proceed();
        }}
      >
        <label>
          Draft
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        {confirm ? (
          <section aria-label="Unsaved changes">
            <button
              onClick={() => {
                setConfirm(null);
                confirm.cancel();
              }}
            >
              Keep editing
            </button>
            <button
              onClick={() => {
                setConfirm(null);
                setDraft("");
                confirm.proceed();
              }}
            >
              Discard
            </button>
          </section>
        ) : null}
      </WorkspacePanel>
      <WorkspacePanel id="other" title="Other" icon={Keyboard}>
        <p>Other panel</p>
      </WorkspacePanel>
    </>
  );
}

function BoardLocation() {
  const { pathname } = useLocation();

  return (
    <main>
      <div data-testid="board-content">Mounted board</div>
      <p>{pathname}</p>
    </main>
  );
}

function renderWorkspace(chrome: ReactNode) {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <BoardWorkspace
            chrome={
              <>
                {chrome}
                <Link to="/board/second">Switch board</Link>
                <WorkspaceRouteGuard />
              </>
            }
          >
            <BoardLocation />
          </BoardWorkspace>
        ),
      },
    ],
    { initialEntries: ["/board/first"] },
  );

  render(
    <I18nProvider>
      <RouterProvider router={router} />
    </I18nProvider>,
  );
}

it("dismisses a toast without closing the agent panel", async () => {
  const user = userEvent.setup();
  renderWorkspace(
    <ToastProvider>
      <ToastHarness />
    </ToastProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Open agents" }));
  await user.click(screen.getByRole("button", { name: "Copy hash" }));
  await user.click(
    await screen.findByRole("button", { name: "Dismiss notification" }),
  );
  expect(screen.queryByText("Hash copied")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy hash" })).toBeVisible();
});

it("returns from the key settings to the same approval URL on Escape", async () => {
  const user = userEvent.setup();
  const approvalUrl =
    "/agents?section=attention&board=fixture&approval=approval-1";
  const router = createMemoryRouter(
    [{ path: "*", element: <ApprovalRouteHarness /> }],
    {
      initialEntries: [approvalUrl],
    },
  );
  render(
    <I18nProvider>
      <RouterProvider router={router} />
    </I18nProvider>,
  );
  await user.click(
    await screen.findByRole("link", { name: "Open key settings" }),
  );
  const title = await screen.findByRole("heading", { name: "Key settings" });
  title.focus();
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(router.state.location.pathname + router.state.location.search).toBe(
      approvalUrl,
    ),
  );
  expect(
    await screen.findByRole("link", { name: "Open key settings" }),
  ).toBeVisible();
});

it("replaces a panel in the same outlet and resets a draft on reopening", async () => {
  renderWorkspace(<PanelHarness />);
  const mountedBoard = screen.getByTestId("board-content");
  const first = screen.getByRole("button", { name: "First panel" });

  fireEvent.click(first);
  const draft = screen.getByRole("textbox", { name: "Draft" });
  fireEvent.change(draft, { target: { value: "Unsubmitted draft" } });

  fireEvent.click(
    within(screen.getByRole("complementary")).getByRole("button", {
      name: "Close panel",
    }),
  );
  expect(first).toHaveFocus();
  fireEvent.click(first);
  expect(screen.getByRole("textbox", { name: "Draft" })).toHaveValue("");

  fireEvent.click(screen.getByRole("button", { name: "Second panel" }));
  expect(screen.getByRole("complementary", { name: "Second" })).toBeVisible();
  expect(screen.getAllByRole("complementary")).toHaveLength(1);
  expect(screen.getByTestId("board-content")).toBe(mountedBoard);
  await waitFor(() =>
    expect(screen.getByRole("heading", { name: "Second" })).toHaveFocus(),
  );
});

it("gives an inline prompt the first Escape", () => {
  renderWorkspace(<ConfirmationHarness />);
  const opener = screen.getByRole("button", { name: "Open form" });

  fireEvent.click(opener);
  const panel = screen.getByRole("complementary", { name: "Form" });
  fireEvent.click(within(panel).getByRole("button", { name: "Delete" }));

  fireEvent.keyDown(panel, { key: "Escape" });
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(panel).toBeVisible();

  fireEvent.keyDown(panel, { key: "Escape" });
  expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  expect(opener).toHaveFocus();
});

it("asks before replacing a panel with an unfinished form", () => {
  renderWorkspace(<GuardHarness />);
  fireEvent.click(screen.getByRole("button", { name: "Open form" }));
  const draft = screen.getByRole("textbox", { name: "Draft" });
  fireEvent.change(draft, { target: { value: "Keep my text" } });
  const switcher = screen.getByRole("button", { name: "Open another panel" });

  fireEvent.click(switcher);
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(draft).toHaveValue("Keep my text");
  expect(screen.queryByRole("complementary", { name: "Other" })).toBeNull();

  fireEvent.click(switcher);
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  const other = screen.getByRole("complementary", { name: "Other" });
  expect(other).toBeVisible();
  fireEvent.click(within(other).getByRole("button", { name: "Close panel" }));
  expect(switcher).toHaveFocus();
});

it("lets the same inline confirmation cancel or resume a board switch", async () => {
  renderWorkspace(<GuardHarness />);
  fireEvent.click(screen.getByRole("button", { name: "Open form" }));
  const draft = screen.getByRole("textbox", { name: "Draft" });
  fireEvent.change(draft, { target: { value: "Keep on this board" } });
  const switchBoard = screen.getByRole("link", { name: "Switch board" });

  fireEvent.click(switchBoard);
  await screen.findByRole("region", { name: "Unsaved changes" });
  expect(screen.getByText("/board/first")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(draft).toHaveValue("Keep on this board");
  expect(screen.getByText("/board/first")).toBeVisible();

  fireEvent.click(switchBoard);
  fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
  expect(await screen.findByText("/board/second")).toBeVisible();
  expect(screen.queryByRole("complementary")).toBeNull();
});

it("leaves Alt+Left to text editing instead of panel Back", () => {
  const onBack = vi.fn();
  renderWorkspace(<BackHarness onBack={onBack} />);
  fireEvent.click(screen.getByRole("button", { name: "Open back panel" }));

  const draft = screen.getByRole("textbox", { name: "Draft" });
  draft.focus();
  fireEvent.keyDown(draft, { key: "ArrowLeft", altKey: true });
  expect(onBack).not.toHaveBeenCalled();

  // Outside an editable field the shortcut still owns panel Back.
  fireEvent.keyDown(screen.getByRole("heading", { name: "Back panel" }), {
    key: "ArrowLeft",
    altKey: true,
  });
  expect(onBack).toHaveBeenCalledTimes(1);
});

it("keeps the draft when the user cancels an outside dismissal", async () => {
  const user = userEvent.setup();
  renderWorkspace(<GuardHarness />);
  await user.click(screen.getByRole("button", { name: "Open form" }));
  await waitFor(() =>
    expect(screen.getByRole("heading", { name: "Form" })).toHaveFocus(),
  );
  const draft = screen.getByRole("textbox", { name: "Draft" });
  await user.type(draft, "Keep on this board");

  const board = screen.getByTestId("board-content");
  await user.click(board);
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(draft).toHaveValue("Keep on this board");

  await user.click(board);
  await user.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("complementary")).toBeNull();
});

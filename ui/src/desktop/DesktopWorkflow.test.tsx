import {
  WORKFLOW_SCHEMA_VERSION,
  type BoardRole,
  type BoardWorkflow,
} from "@janosik/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";

import { api } from "@/api/client";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { emptyBoard, FakeServer } from "@/test/fake-server";
import { desktopPanel } from "./card-test-fixture";
import DesktopWorkspace from "./DesktopWorkspace";
import { bindSession } from "./transport";

vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
});
vi.mock("@/utils/client-transport", () => import("./transport"));
vi.mock("@/utils/browser-diagnostics", () => import("./local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("./local-errors"));
vi.mock("@/pwa/register-sw", () => import("./local-errors"));
vi.mock("./keys/DesktopKeys", () => ({
  DesktopKeys: () => <div>Agent list</div>,
}));

afterAll(() => {
  vi.unstubAllEnvs();
});

afterEach(() => {
  api.clearAccessToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openDesktop(
  role: BoardRole = "ADMIN",
  workflow?: BoardWorkflow,
) {
  const board = emptyBoard("b-1", "Board");
  if (workflow) board.workflow = workflow;
  board.columns.push(
    { id: "backlog", title: "Backlog", cardIds: [], createdAt: 1 },
    { id: "doing", title: "Doing", cardIds: [], createdAt: 2 },
  );
  const server = new FakeServer([board]);
  server.role = role;
  vi.stubGlobal("fetch", server.handle);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const session = { port: 3848, accessToken: "a".repeat(43) } as const;
  onTestFinished(bindSession(session));
  api.setAccessToken(session.accessToken);
  const owner = await api.me();
  render(
    <I18nProvider>
      <ThemeProvider>
        <DesktopWorkspace owner={owner} />
      </ThemeProvider>
    </I18nProvider>,
  );
  await screen.findByText("Backlog");
  return server;
}

function editWorkflow() {
  fireEvent.click(screen.getByRole("button", { name: "Workflow" }));
  fireEvent.click(screen.getByTestId("workflow-enabled"));
  fireEvent.click(screen.getByTestId("workflow-allow-doing"));
}

it("keeps the matrix scrollable independently of the save bar", async () => {
  await openDesktop();
  fireEvent.click(screen.getByTestId("board-settings-trigger"));
  fireEvent.click(screen.getByTestId("workflow-tab-matrix"));
  const body = screen.getByTestId("workflow-body");
  expect(body).toHaveClass("overflow-y-auto");
  expect(body).toContainElement(screen.getByTestId("workflow-matrix-grid"));
  expect(body).not.toContainElement(screen.getByTestId("workflow-save"));
});

it("saves through the desktop command route and waits for acknowledgement", async () => {
  const server = await openDesktop();
  const before = server.requests.length;
  editWorkflow();
  expect(screen.queryByTestId("board-settings-agents")).toBeNull();
  expect(screen.queryByTestId("board-settings-keys")).toBeNull();
  const release = server.holdNextCommand();
  try {
    fireEvent.click(screen.getByTestId("workflow-save"));
    await waitFor(() => expect(server.seqOf("b-1")).toBe(1));
    expect(server.requests.slice(before)).toMatchObject([
      {
        method: "POST",
        path: "/api/v1/boards/b-1/commands",
        body: {
          action: {
            type: "SET_BOARD_WORKFLOW",
            boardId: "b-1",
            workflow: {
              enabled: true,
              transitions: [{ fromColumnId: "backlog", toColumnId: "doing" }],
            },
          },
        },
      },
    ]);
    fireEvent.keyDown(await desktopPanel("desktop-workflow-panel"), {
      key: "Escape",
    });
    expect(screen.getByTestId("workflow-save")).toBeDisabled();
    expect(screen.queryByText("Workflow saved")).toBeNull();
  } finally {
    release();
  }
  expect(await screen.findByText("Workflow saved")).toBeVisible();
  expect(screen.queryByTestId("workflow-editor")).toBeNull();
  expect(screen.getByTestId("board-settings-trigger")).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Workflow" }));
  expect(screen.getByTestId("workflow-enabled")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  expect(screen.getByTestId("workflow-save")).toBeDisabled();
});

it("keeps a rejected draft editable and retries it", async () => {
  const server = await openDesktop();
  server.failNextCommand(400, {
    code: "validation_failed",
    field: "action.workflow.transitions",
  });
  editWorkflow();
  fireEvent.click(screen.getByTestId("workflow-save"));
  expect(await screen.findByTestId("workflow-save-error")).toBeVisible();
  expect(screen.getByTestId("workflow-save")).toBeEnabled();
  expect(server.boards.get("b-1")?.workflow).toBeUndefined();
  fireEvent.click(screen.getByTestId("workflow-retry"));
  expect(await screen.findByText("Workflow saved")).toBeVisible();
  expect(server.boards.get("b-1")?.workflow?.enabled).toBe(true);
});

it.each([false, true])(
  "retries the confirmed reset after rejection (unsaved draft: %s)",
  async (dirty) => {
    const server = await openDesktop("ADMIN", {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      enabled: true,
      doneColumnIds: [],
      transitions: [
        { id: "tr-1", fromColumnId: "backlog", toColumnId: "doing" },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Workflow" }));
    expect(screen.getByTestId("workflow-enabled")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    if (dirty) fireEvent.click(screen.getByTestId("workflow-enabled"));
    server.failNextCommand(400, {
      code: "validation_failed",
      field: "action.workflow",
    });
    fireEvent.pointerDown(screen.getByTestId("workflow-more"), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(screen.getByTestId("workflow-reset"));
    const reset = screen.getByRole("button", { name: "Reset workflow" });
    expect(server.seqOf("b-1")).toBe(0);
    fireEvent.click(reset);
    expect(await screen.findByTestId("workflow-save-error")).toBeVisible();
    expect(server.boards.get("b-1")?.workflow?.enabled).toBe(true);
    expect(screen.getByTestId("workflow-enabled")).toHaveAttribute(
      "aria-checked",
      String(!dirty),
    );
    fireEvent.click(screen.getByTestId("workflow-retry"));
    expect(await screen.findByText("Workflow saved")).toBeVisible();
    const posts = server.requests.filter(({ method }) => method === "POST");
    expect(posts).toHaveLength(2);
    for (const { path, body } of posts) {
      expect(path).toBe("/api/v1/boards/b-1/commands");
      expect(body).toMatchObject({
        action: { type: "SET_BOARD_WORKFLOW", boardId: "b-1" },
      });
      expect(body).not.toHaveProperty("action.workflow");
    }
    expect(server.seqOf("b-1")).toBe(1);
    expect(server.boards.get("b-1")?.workflow).toBeUndefined();
  },
);

it("guards unsaved changes on Escape and discards only after confirmation", async () => {
  const server = await openDesktop();
  const before = server.requests.length;
  editWorkflow();
  fireEvent.keyDown(await desktopPanel("desktop-workflow-panel"), {
    key: "Escape",
  });
  expect(screen.getByTestId("workflow-save")).toBeDisabled();
  const resume = screen.getByRole("button", { name: "Keep editing" });
  expect(resume).toHaveFocus();
  const animate = vi.fn(() => ({ cancel: vi.fn() }));
  const notice = screen.getByTestId("workflow-leave-notice");
  Object.defineProperty(notice, "animate", { value: animate });
  fireEvent.pointerDown(screen.getByTestId("workflow-body"));
  expect(animate).toHaveBeenCalledOnce();
  fireEvent.click(resume);
  expect(screen.getByTestId("workflow-save")).toBeEnabled();
  fireEvent.click(screen.getByTestId("workflow-close"));
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(screen.queryByTestId("workflow-editor")).toBeNull();
  expect(screen.getByTestId("board-settings-trigger")).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Workflow" }));
  expect(screen.getByTestId("workflow-enabled")).toHaveAttribute(
    "aria-checked",
    "false",
  );
  expect(screen.getByTestId("workflow-save")).toBeDisabled();
  expect(server.requests.slice(before)).toEqual([]);
});

it.each(["VIEWER", "MEMBER"] as const)(
  "hides workflow settings for %s",
  async (role) => {
    await openDesktop(role);
    expect(screen.queryByTestId("board-settings-trigger")).toBeNull();
  },
);

it("can open workflow settings over the agents panel", async () => {
  await openDesktop();
  expect(screen.getByRole("button", { name: "Workflow" })).toBeVisible();
  fireEvent.click(screen.getByRole("link", { name: "Agents" }));
  await screen.findByText("Agent list");
  fireEvent.click(screen.getByTestId("board-settings-trigger"));
  await desktopPanel("desktop-workflow-panel");
  fireEvent.click(screen.getByTestId("workflow-close"));
  expect(screen.getByText("Agent list")).toBeVisible();
});

it("keeps conditions but never offers team roles for new Lite rules", async () => {
  await openDesktop();
  editWorkflow();
  expect(screen.queryByTestId("workflow-role-MEMBER")).toBeNull();
  expect(
    screen.getByTestId("workflow-condition-requireAssignee"),
  ).toBeEnabled();
});

it.each(["allow", "disable"] as const)(
  "requires a deliberate choice for a legacy members-only transition (%s)",
  async (choice) => {
    const server = await openDesktop("ADMIN", {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      enabled: true,
      doneColumnIds: [],
      transitions: [
        {
          id: "old",
          fromColumnId: "backlog",
          toColumnId: "doing",
          allowedRoles: ["MEMBER"],
          conditions: ["requireAssignee"],
        },
        { id: "back", fromColumnId: "doing", toColumnId: "backlog" },
      ],
    });
    fireEvent.click(screen.getByTestId("board-settings-trigger"));
    expect(screen.getByTestId("workflow-save")).toBeDisabled();
    expect(screen.queryByTestId("workflow-role-ADMIN")).toBeNull();
    fireEvent.click(screen.getByTestId("workflow-legacy-" + choice));
    fireEvent.click(screen.getByTestId("workflow-save"));
    await waitFor(() => expect(server.seqOf("b-1")).toBe(1));
    const saved = server.boards.get("b-1")!.workflow!.transitions[0];
    expect(saved.conditions).toEqual(["requireAssignee"]);
    expect(saved.allowedRoles).toEqual(
      choice === "allow" ? ["ADMIN"] : ["MEMBER"],
    );
    expect(saved.enabled !== false).toBe(choice === "allow");
  },
);

it("keeps enforcement on when a user disables the last restricted rule", async () => {
  const server = await openDesktop("ADMIN", {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    enabled: true,
    doneColumnIds: [],
    transitions: [
      {
        id: "old",
        fromColumnId: "backlog",
        toColumnId: "doing",
        allowedRoles: ["MEMBER"],
      },
    ],
  });
  fireEvent.click(screen.getByTestId("board-settings-trigger"));
  fireEvent.click(screen.getByTestId("workflow-legacy-disable"));
  expect(screen.getByTestId("workflow-save")).toBeDisabled();
  expect(screen.getByTestId("workflow-enabled")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  expect(server.seqOf("b-1")).toBe(0);
  fireEvent.click(screen.getByTestId("workflow-enabled"));
  expect(screen.getByTestId("workflow-save")).toBeEnabled();
});

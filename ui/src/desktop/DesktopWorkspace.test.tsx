import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { readStoredColumns } from "@/components/board/table-parts";
import { defaultI18n } from "@/i18n/i18n";
import { desktopPanel, fixture, openDesktop } from "./card-test-fixture";

vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
});
vi.mock("@/utils/client-transport", () => import("./transport"));
vi.mock("@/utils/browser-diagnostics", () => import("./local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("./local-errors"));

afterAll(() => vi.unstubAllEnvs());
afterEach(() => {
  api.clearAccessToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps ordinary card navigation and hides new-tab actions in both Lite menus", async () => {
  await openDesktop(fixture().handle);
  const title = screen.getByTestId("card-title");
  const user = userEvent.setup();
  fireEvent.contextMenu(title);
  await screen.findByTestId("ctx-copy-link");
  expect(screen.queryByTestId("ctx-open-new-tab")).toBeNull();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByTestId("ctx-copy-link")).toBeNull());
  await user.click(title);
  const dialog = await desktopPanel();
  await user.click(
    within(dialog).getByRole("button", { name: "Card actions" }),
  );
  await screen.findByRole("menuitem", { name: "Copy internal link" });
  expect(
    screen.queryByRole("menuitem", { name: "Open in new tab" }),
  ).toBeNull();
});

it("keeps checklist history unchanged when leaving an unedited title", async () => {
  const server = fixture();
  server.boards.get("b")!.cards.task.checklists = [
    { id: "list", title: "Original list", items: [] },
  ];
  await openDesktop(server.handle);
  const user = userEvent.setup();
  await user.click(screen.getByTestId("card-title"));
  const panel = within(await desktopPanel());
  const edit = async () => {
    await user.click(panel.getByRole("button", { name: "Checklist actions" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Rename checklist" }),
    );
    return panel.findByDisplayValue("Original list");
  };
  const commands = () =>
    server.requests.filter(
      ({ method, path }) => method === "POST" && path.endsWith("/commands"),
    );

  expect(await edit()).toHaveFocus();
  await user.tab();
  expect(panel.queryByDisplayValue("Original list")).toBeNull();
  expect(commands()).toHaveLength(0);

  const input = await edit();
  await user.clear(input);
  await user.type(input, "Renamed list{Enter}");
  await waitFor(() =>
    expect(server.boards.get("b")?.cards.task.checklists?.[0].title).toBe(
      "Renamed list",
    ),
  );
  expect(commands()).toHaveLength(1);
});

it("returns focus to the card action opener when cancelling epic creation", async () => {
  const server = fixture();
  const user = userEvent.setup();
  await openDesktop(server.handle);
  const title = screen.getByTestId("card-title");
  const opener = title.closest<HTMLElement>("[tabindex]");
  fireEvent.contextMenu(title);
  fireEvent.click(await screen.findByTestId("ctx-epic-trigger"));
  const menu = within(await screen.findByTestId("ctx-epic-content"));
  fireEvent.click(menu.getByRole("menuitem", { name: /Epic/ }));
  const form = within(await screen.findByRole("dialog", { name: "New epic" }));
  expect(form.queryByTestId("epic-form-owner")).toBeNull();
  await user.click(form.getByRole("button", { name: "Cancel" }));

  expect(screen.queryByRole("dialog", { name: "New epic" })).toBeNull();
  expect(opener).toHaveFocus();
  expect(
    server.requests.some(
      ({ method, path }) => method === "POST" && path.endsWith("/commands"),
    ),
  ).toBe(false);
});

it("boots a board without rendering the empty profile message during board selection", async () => {
  const messages: string[] = [];
  const changed = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.textContent?.includes("No local boards yet."))
          messages.push(node.textContent);
      }
    }
  });
  changed.observe(document.body, { childList: true, subtree: true });
  try {
    await openDesktop(fixture().handle);
    expect(await screen.findByTestId("card-title")).toHaveTextContent(
      "Local task",
    );
    expect(messages).toEqual([]);
  } finally {
    changed.disconnect();
  }
});

it("opens Recently deleted from the workspace and restores a board item over the local transport", async () => {
  const server = fixture();
  const paths: string[] = [];
  let restored = false;
  const page = { retentionDays: 30, limit: 200, truncated: false };
  await openDesktop((input, init) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path === "/api/v1/boards/deleted") {
      return Promise.resolve(Response.json({ ...page, items: [] }));
    }
    if (path === "/api/v1/boards/b/deleted") {
      return Promise.resolve(
        Response.json({
          ...page,
          items: restored
            ? []
            : [
                {
                  id: "old-comment",
                  type: "comments",
                  title: "Old comment",
                  deletedAt: Date.now(),
                  purgeAt: Date.now() + 86_400_000,
                },
              ],
        }),
      );
    }
    if (path === "/api/v1/boards/b/deleted/comments/old-comment/restore") {
      expect(init?.method).toBe("POST");
      restored = true;
      return Promise.resolve(Response.json({ status: "ok" }));
    }
    return server.handle(input, init);
  });
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Recently deleted" });
  trigger.focus();
  await user.keyboard("{Enter}");
  const dialog = within(
    await screen.findByRole("dialog", { name: "Recently deleted" }),
  );
  const close = dialog.getByRole("button", { name: "Close" });
  const restore = await dialog.findByRole("button", {
    name: "Restore Old comment",
  });
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab({ shift: true });
  expect(restore).toHaveFocus();
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab();
  expect(restore).toHaveFocus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(screen.queryByText("Old comment")).toBeNull());
  expect(
    screen.getByText(
      "No deleted boards or items to show in the retention window.",
    ),
  ).toBeVisible();
  await waitFor(() => expect(close).toHaveFocus());
  expect(screen.getByText("Restored")).toBeVisible();
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab({ shift: true });
  expect(close).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("dialog", { name: "Recently deleted" })).toBeNull();
  expect(trigger).toHaveFocus();
  expect(paths).toContain("/api/v1/boards/deleted");
  expect(restored).toBe(true);
});

it("removes the only archived board on DELETE success and restores it once from trash", async () => {
  const server = fixture();
  let trashed: ReturnType<typeof server.boards.get>;
  let acknowledgeDelete!: () => void;
  const deleteAck = new Promise<void>((resolve) => {
    acknowledgeDelete = resolve;
  });
  const deletedAt = Date.now();
  await openDesktop(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/v1/boards/b" && init?.method === "DELETE") {
      trashed = server.boards.get("b");
      const response = await server.handle(input, init);
      await deleteAck;
      return response;
    }
    if (path === "/api/v1/boards/deleted") {
      return Response.json({
        retentionDays: 30,
        limit: 200,
        truncated: false,
        items: trashed
          ? [
              {
                id: trashed.id,
                type: "boards",
                title: trashed.title,
                deletedAt,
                purgeAt: deletedAt + 30 * 86_400_000,
                revision: 2,
                restorable: true,
              },
            ]
          : [],
      });
    }
    if (path === "/api/v1/boards/deleted/b/restore" && trashed) {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ revision: 2 });
      server.boards.set(trashed.id, trashed);
      trashed = undefined;
      return Response.json({ status: "ok" });
    }
    return server.handle(input, init);
  });
  const user = userEvent.setup();
  const switcher = screen.getByRole("button", { name: "Switch board" });
  await user.click(switcher);
  await user.click(screen.getByRole("button", { name: "Archive board" }));
  await user.click(screen.getByRole("button", { name: "Yes, archive" }));
  expect(await screen.findByText("No local boards yet.")).toBeVisible();

  if (switcher.getAttribute("aria-expanded") === "false") {
    await user.click(switcher);
  }
  const archive = await screen.findByTestId("archived-section");
  try {
    await user.click(
      within(archive).getByRole("button", { name: "Delete board" }),
    );
    await user.click(screen.getByRole("button", { name: "Yes, delete" }));
    await waitFor(() => expect(server.boards.size).toBe(0));
    expect(archive).toHaveTextContent("Project");
  } finally {
    acknowledgeDelete();
  }
  await waitFor(() =>
    expect(screen.queryByTestId("archived-section")).toBeNull(),
  );
  expect(screen.getByText("No local boards yet.")).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Recently deleted" }));
  const restore = await screen.findByRole("button", {
    name: "Restore Project",
  });
  expect(
    screen.getAllByRole("button", { name: "Restore Project" }),
  ).toHaveLength(1);
  await user.click(restore);
  await waitFor(() => expect(restore).not.toBeInTheDocument());
  await user.click(
    within(screen.getByRole("dialog", { name: "Recently deleted" })).getByRole(
      "button",
      { name: "Close" },
    ),
  );
  await user.click(switcher);
  const restored = await screen.findByTestId("archived-section");
  expect(within(restored).getAllByText("Project")).toHaveLength(1);
  expect(screen.getByText("No local boards yet.")).toBeVisible();
});

it("takes and releases a task from its tile without opening a profile or the card", async () => {
  const server = fixture();
  await openDesktop(server.handle);
  const user = userEvent.setup();
  const take = await screen.findByRole("button", { name: "Take for myself" });
  take.focus();
  await user.keyboard("{Enter}");
  const release = await screen.findByRole("button", {
    name: "Unassign myself",
  });
  expect(server.boards.get("b")?.cards.task.assigneeId).toBe("user-1");
  expect(screen.queryByTestId("card-dialog")).toBeNull();
  expect(screen.queryByTestId("card-assignee-input")).toBeNull();
  await user.click(release);
  await waitFor(() =>
    expect(server.boards.get("b")?.cards.task.assigneeId).toBeUndefined(),
  );
  expect(screen.queryByTestId("card-dialog")).toBeNull();
});

it("offers the same personal assignment in the context menu and details", async () => {
  const server = fixture();
  await openDesktop(server.handle);
  const user = userEvent.setup();
  fireEvent.contextMenu(screen.getByTestId("card-title"));
  const menu = within(await screen.findByTestId("card-context-menu"));
  expect(menu.queryByTestId("ctx-assignee-trigger")).toBeNull();
  await user.click(menu.getByRole("menuitem", { name: "Take for myself" }));
  await waitFor(() =>
    expect(server.boards.get("b")?.cards.task.assigneeId).toBe("user-1"),
  );
  await user.click(screen.getByTestId("card-title"));
  const panel = within(await desktopPanel());
  await user.click(panel.getByRole("button", { name: "Unassign myself" }));
  await waitFor(() =>
    expect(server.boards.get("b")?.cards.task.assigneeId).toBeUndefined(),
  );
  expect(panel.queryByTestId("card-assignee-input")).toBeNull();
});

it("shows an agent fallback instead of the owner when a claim has no session", async () => {
  const server = fixture();
  Object.assign(server.boards.get("b")!.cards.task, {
    claimedBy: "user-1",
    claimedByTokenId: "private-token-id",
    leaseUntil: Date.now() + 60000,
  });
  await openDesktop(server.handle);
  fireEvent.click(screen.getByTestId("card-title"));
  const claim = await screen.findByTestId("card-claim");
  expect(claim).toHaveTextContent("Claimed by AI");
  expect(claim.querySelector("time")).not.toBeNull();
  expect(claim).not.toHaveTextContent("private-token-id");
});

it("shows only the matching agent session name, never the token or session id", async () => {
  const server = fixture();
  const task = server.boards.get("b")!.cards.task;
  Object.assign(task, {
    claimedBy: "user-1",
    claimedByTokenId: "private-token",
    claimedBySessionId: "private-session",
    leaseUntil: Date.now() + 60000,
  });
  const handle: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/agent-sessions/private-session"))
      return Response.json({
        id: "private-session",
        apiTokenId: "private-token",
        boardId: "b",
        name: "Planning",
        clientName: "Example",
      });
    return server.handle(input, init);
  };
  await openDesktop(handle);
  fireEvent.click(screen.getByTestId("card-title"));
  const claim = await screen.findByTestId("card-claim");
  await waitFor(() =>
    expect(claim).toHaveTextContent("Claimed by AI · Planning"),
  );
  expect(claim).not.toHaveTextContent("private-");
});

it("copies the short key by default and keeps the internal link in the menu", async () => {
  const server = fixture();
  server.boards.get("b")!.cards.task.issueKey = "JAN-001";
  const user = userEvent.setup();
  await openDesktop(server.handle);
  await user.click(screen.getByTestId("card-title"));
  const panel = within(await desktopPanel());
  const copy = panel.getByTestId("card-copy-link");
  expect(copy).toHaveAccessibleName("Copy key");
  await user.click(copy);
  expect(await navigator.clipboard.readText()).toBe("JAN-001");
  await user.click(panel.getByRole("button", { name: "Card actions" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Copy internal link" }),
  );
  expect(await navigator.clipboard.readText()).toContain("cardKey=JAN-001");
});

it("starts with a personal table but respects an existing column choice", () => {
  const key = "janosik-table-columns";
  localStorage.removeItem(key);
  expect(readStoredColumns()).toEqual([]);
  try {
    localStorage.setItem(key, JSON.stringify(["priority", "assignee"]));
    expect(readStoredColumns()).toEqual(["priority", "assignee"]);
  } finally {
    localStorage.removeItem(key);
  }
});

it("uses local recovery and saved view instructions in shared panels", () => {
  expect(defaultI18n.t("savedViews.localHint")).toMatch(/this device/);
  expect(defaultI18n.t("card.deleteDescription", { title: "Bread" })).toContain(
    "Recently deleted",
  );
  expect(defaultI18n.t("notifications.inbox.tab.approvals")).toBe("Approvals");
});

it("takes the inbox approvals link straight to agent activity on the current board", async () => {
  const server = fixture();
  const user = userEvent.setup();
  await openDesktop(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/api/v1/users/me/notifications") {
      return Response.json({
        counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
        items: [],
        unreadCount: 0,
        nextCursor: null,
      });
    }
    if (pathname === "/api/v1/boards/b/agent-policy") {
      return Response.json({
        version: 1,
        effective: { requireApprovalFor: [] },
      });
    }
    if (
      pathname === "/api/v1/boards/b/approvals" ||
      pathname === "/api/v1/boards/b/runs"
    )
      return Response.json([]);
    return server.handle(input, init);
  });
  await user.click(screen.getByTestId("notifications-bell"));
  await user.click(await screen.findByTestId("inbox-tab-approvals"));
  await user.click(await screen.findByRole("link", { name: "Open approvals" }));
  const panel = within(await desktopPanel("desktop-agents-panel"));
  expect(await panel.findByText("Approvals")).toBeVisible();
  expect(panel.getByRole("button", { name: "Agent activity" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

it("allows a literal @ in the comment editor without an owner suggestion", async () => {
  await openDesktop(fixture().handle);
  const user = userEvent.setup();
  await user.click(screen.getByTestId("card-title"));
  const toggle = await screen.findByTestId("activity-toggle");
  if (toggle.getAttribute("aria-expanded") === "false")
    await user.click(toggle);
  const input = within(await screen.findByTestId("comment-input"));
  const editable = await input.findByRole("textbox");
  expect(editable).not.toHaveAttribute("aria-haspopup");
  expect(fireEvent.keyDown(editable, { key: "@" })).toBe(true);
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("keeps an expired legacy claim identifiable without exposing an internal user id", async () => {
  const server = fixture();
  Object.assign(server.boards.get("b")!.cards.task, {
    claimedBy: "old-identity",
    leaseUntil: 1,
  });
  await openDesktop(server.handle);
  fireEvent.click(screen.getByTestId("card-title"));
  const claim = await screen.findByTestId("card-claim");
  expect(claim).toHaveTextContent("Reservation");
  expect(claim).not.toHaveTextContent("old-identity");
  expect(claim).not.toHaveTextContent("Claimed by AI");
});

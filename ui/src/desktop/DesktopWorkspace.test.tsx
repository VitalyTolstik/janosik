import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { api } from "@/api/client";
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
  await screen.findByRole("menuitem", { name: "Copy card link" });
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

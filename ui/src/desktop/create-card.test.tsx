import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { BoardReadSummaryDto, CommandRequest } from "@janosik/shared";

import { api } from "@/api/client";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { emptyBoard } from "@/test/fake-server";
import { desktopCardServer, desktopPanel } from "./card-test-fixture";
import DesktopWorkspace from "./DesktopWorkspace";
import { bindSession } from "./transport";

// The desktop build selects its transport at module initialization.
vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
});
vi.mock("@/utils/client-transport", () => import("./transport"));
vi.mock("@/utils/browser-diagnostics", () => import("./local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("./local-errors"));
vi.mock("@/pwa/register-sw", () => import("./local-errors"));

afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  api.clearAccessToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountWorkspace() {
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
  await screen.findByText("Todo");
}

async function openDesktop({
  loseReplies = false,
  twoColumns = false,
  rejectFirstDate = false,
  wipLimit = 0,
} = {}) {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const board = emptyBoard("b-1", "Board");
  board.columns.push({
    id: "todo",
    title: "Todo",
    cardIds: [],
    createdAt: 1,
  });
  if (wipLimit) board.columns[0].wipLimit = wipLimit;
  if (twoColumns) {
    board.columns.push({
      id: "doing",
      title: "Doing",
      cardIds: [],
      createdAt: 2,
    });
  }
  board.labels.push({ id: "design", name: "Design", color: "brand" });
  const server = desktopCardServer([board]);

  // FakeServer applies the shared reducer but does not allocate or project
  // issue keys. Save the key on the committed card for both read models.
  const request: typeof fetch = async (input, init) => {
    const response = await server.handle(input, init);
    if (!response.ok) return response;
    const saved = server.boards.get(board.id)!;
    if (new URL(String(input)).pathname.endsWith("/summary")) {
      const summary: BoardReadSummaryDto = await response.json();
      for (const column of summary.columns)
        for (const card of column.cards) {
          const key = saved.cards[card.id].issueKey;
          if (key) card.issueKey = key;
        }
      return Response.json(summary, { headers: response.headers });
    }
    if (init?.method !== "POST") return response;
    const { action } = JSON.parse(String(init.body)) as CommandRequest;
    if (action?.type !== "ADD_CARD") return response;
    const id = action.newCardId;
    saved.cards[id].issueKey ??=
      `JAN-${String(Object.keys(saved.cards).length).padStart(3, "0")}`;
    if (rejectFirstDate) {
      rejectFirstDate = false;
      server.failNextCommand(400, { code: "unsupported_command" });
    }
    if (loseReplies) throw new TypeError("Connection lost after commit");
    return Response.json({
      ...(await response.json()),
      issueKeys: { [id]: saved.cards[id].issueKey },
    });
  };
  vi.stubGlobal("fetch", request);
  await mountWorkspace();
  return server;
}

it("keeps the active key form when the board filter changes", async () => {
  await openDesktop();
  fireEvent.click(screen.getByTestId("desktop-agents-toggle"));
  const create = await screen.findByTestId("desktop-key-create");
  await waitFor(() => expect(create).toBeEnabled());
  fireEvent.click(create);
  const name = await screen.findByTestId("desktop-key-name");
  fireEvent.change(name, { target: { value: "Local agent" } });
  const expand = screen.queryByTestId("filter-search-expand");
  if (expand) fireEvent.click(expand);
  const filter = await screen.findByTestId("filter-search-input");
  fireEvent.change(filter, { target: { value: "ticket" } });
  expect(filter).toHaveValue("ticket");
  expect(screen.getByTestId("desktop-key-name")).toHaveValue("Local agent");
  fireEvent.click(screen.getByTestId("desktop-key-submit"));
  const secret = await screen.findByTestId("token-reveal");
  fireEvent.change(filter, { target: { value: "next" } });
  expect(screen.getByTestId("token-reveal")).toBe(secret);
  expect(screen.getByTestId("token-done").parentElement).toHaveClass("sticky");
});

it("undoes and redoes a committed rename from the desktop header", async () => {
  const server = await openDesktop();
  const undo = screen.getByRole("button", { name: "Undo" });
  const redo = screen.getByRole("button", { name: "Redo" });
  expect(undo).toBeDisabled();
  expect(redo).toBeDisabled();
  fireEvent.click(screen.getByTestId("board-rename"));
  const input = screen.getByDisplayValue("Board");
  fireEvent.change(input, { target: { value: "Project" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(server.boards.get("b-1")?.title).toBe("Project"));
  await waitFor(() => expect(undo).toBeEnabled());
  fireEvent.click(undo);
  await waitFor(() => expect(server.boards.get("b-1")?.title).toBe("Board"));
  await waitFor(() => expect(redo).toBeEnabled());
  fireEvent.click(redo);
  await waitFor(() => expect(server.boards.get("b-1")?.title).toBe("Project"));
  await waitFor(() => expect(redo).toBeDisabled());
});

function submitDraft(withLabel = false) {
  fireEvent.click(document.querySelector('[data-composer-trigger="todo"]')!);
  const input = screen.getByPlaceholderText(/Enter a title/i);
  fireEvent.change(input, { target: { value: "First task" } });
  if (withLabel)
    fireEvent.click(screen.getByRole("button", { name: "Design" }));
  fireEvent.keyDown(input, { key: "Enter" });

  return input;
}

it.each([
  { status: 400, error: { code: "unsupported_command" }, labels: [] },
  {
    status: 409,
    error: { code: "wip_limit", conflict: "wip", columnId: "todo" },
    labels: ["design"],
  },
])(
  "keeps the offline desktop draft after HTTP $status and shows the issued key on retry",
  async ({ status, error, labels }) => {
    const server = await openDesktop();
    server.failNextCommand(status, error);
    const input = submitDraft(labels.length > 0);

    expect(await screen.findByTestId("toast")).toHaveTextContent(
      status === 409 ? /WIP limit/ : /rejected/i,
    );
    expect(screen.queryByTestId("card-title")).toBeNull();
    expect(input).toHaveValue("First task");
    expect(screen.getByRole("button", { name: "Design" })).toHaveAttribute(
      "aria-pressed",
      String(labels.length > 0),
    );
    expect(server.seqOf("b-1")).toBe(0);
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByText("JAN-001")).toBeVisible();
    expect(screen.getByTestId("card-title")).toHaveTextContent("First task");
    await waitFor(() => expect(input).toHaveValue(""));
    expect(server.seqOf("b-1")).toBe(1);
    const post = {
      path: "/api/v1/boards/b-1/commands",
      body: {
        action: {
          type: "ADD_CARD",
          columnId: "todo",
          title: "First task",
          labelIds: labels,
        },
      },
    };
    expect(
      server.requests.filter(({ method }) => method === "POST"),
    ).toMatchObject([post, post]);
  },
);

async function submitDatedDraft() {
  fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
  const days = await screen.findAllByTestId(
    "calendar-day",
    {},
    { timeout: 15_000 },
  );
  const [year, month, day] = days[0].dataset.date!.split("-").map(Number);
  const dueDate = new Date(year, month, day, 12).getTime();
  fireEvent.click(days[0]);
  const input = screen.getByTestId("day-composer-input");
  fireEvent.change(input, { target: { value: "Dated task" } });
  fireEvent.keyDown(input, { key: "Enter" });
  return { input, dueDate };
}

async function expectDatedEditor(title: string) {
  const editor = within(await desktopPanel());
  expect(await editor.findByLabelText("Title")).toHaveValue(title);
}

it("keeps a dated draft on rejection and sets the selected day after a successful retry", async () => {
  const server = await openDesktop();
  server.failNextCommand(400, { code: "unsupported_command" });
  const { input, dueDate } = await submitDatedDraft();

  expect(await screen.findByTestId("toast")).toHaveTextContent(/rejected/i);
  expect(screen.getByTestId("day-composer-input")).toHaveValue("Dated task");
  expect(server.seqOf("b-1")).toBe(0);
  fireEvent.keyDown(input, { key: "Enter" });

  await waitFor(() => expect(server.seqOf("b-1")).toBe(2));
  const saved = server.boards.get("b-1")!;
  const [cardId] = saved.columns[0].cardIds;
  expect(saved.cards[cardId]).toMatchObject({ title: "Dated task", dueDate });
  expect(
    server.requests.filter(({ method }) => method === "POST"),
  ).toMatchObject([
    { body: { action: { type: "ADD_CARD" } } },
    { body: { action: { type: "ADD_CARD", newCardId: cardId } } },
    { body: { action: { type: "SET_CARD_DUE_DATE", cardId, dueDate } } },
  ]);
  await expectDatedEditor("Dated task");
});

it("retries only the due date after creating the last card allowed by WIP", async () => {
  const server = await openDesktop({ rejectFirstDate: true, wipLimit: 1 });
  const { input, dueDate } = await submitDatedDraft();
  const panel = within(screen.getByTestId("day-panel"));
  expect(await panel.findByRole("alert")).toHaveTextContent(
    /card was created/i,
  );
  expect(input).toHaveValue("Dated task");
  const [cardId] = server.boards.get("b-1")!.columns[0].cardIds;
  expect(server.boards.get("b-1")!.cards[cardId].dueDate).toBeUndefined();
  expect(server.seqOf("b-1")).toBe(1);

  fireEvent.click(panel.getByRole("button", { name: "Retry" }));
  await expectDatedEditor("Dated task");
  const saved = server.boards.get("b-1")!;
  expect(saved.columns[0].cardIds).toEqual([cardId]);
  expect(saved.cards[cardId].dueDate).toBe(dueDate);
  const date = {
    body: { action: { type: "SET_CARD_DUE_DATE", cardId, dueDate } },
  };
  expect(
    server.requests.filter(({ method }) => method === "POST"),
  ).toMatchObject([
    { body: { action: { type: "ADD_CARD", newCardId: cardId } } },
    date,
    date,
  ]);
});

it("starts a separate calendar card when the title changes after a date refusal", async () => {
  const server = await openDesktop({ rejectFirstDate: true });
  const { input, dueDate } = await submitDatedDraft();
  const panel = within(screen.getByTestId("day-panel"));
  await panel.findByRole("alert");
  const [originalId] = server.boards.get("b-1")!.columns[0].cardIds;
  fireEvent.change(input, { target: { value: "Second task" } });
  expect(panel.queryByRole("alert")).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  await expectDatedEditor("Second task");
  const saved = server.boards.get("b-1")!;
  expect(saved.cards[originalId].dueDate).toBeUndefined();
  expect(Object.values(saved.cards)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ title: "Dated task", id: originalId }),
      expect.objectContaining({ title: "Second task", dueDate }),
    ]),
  );
  expect(server.seqOf("b-1")).toBe(3);
});

it("warns and reloads a single committed card when both POST replies are lost", async () => {
  const server = await openDesktop({ loseReplies: true });
  const input = submitDraft();
  const notice = await screen.findByTestId("board-recovery-notice");
  expect(notice).toBeVisible();
  expect(notice).toHaveTextContent(/could not confirm the change/i);
  expect(notice).toHaveTextContent(/check the board/i);
  const dismiss = notice.querySelector("button")!;
  fireEvent.blur(input, { relatedTarget: dismiss });
  fireEvent.click(dismiss);
  expect(notice).not.toBeInTheDocument();
  expect(input).toBeInTheDocument();
  expect(input).toHaveValue("First task");
  expect(await screen.findByTestId("card-title")).toHaveTextContent(
    "First task",
  );

  const posts = server.requests.filter(({ method }) => method === "POST");
  expect(posts).toHaveLength(2);
  expect(posts[0].body).toMatchObject({
    commandId: expect.stringMatching(/\S/),
    action: { type: "ADD_CARD" },
  });
  expect(posts[1]).toEqual(posts[0]);
  expect(server.seqOf("b-1")).toBe(1);
  expect(
    server.requests.slice(server.requests.indexOf(posts[1]) + 1),
  ).toContainEqual(
    expect.objectContaining({
      method: "GET",
      path: "/api/v1/boards/b-1/summary",
    }),
  );
});

it("keeps a draft while the local API is down and saves it once on manual retry", async () => {
  const user = userEvent.setup();
  const server = await openDesktop();
  const connected = globalThis.fetch;
  const outage = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new TypeError("Connection refused"));
  vi.stubGlobal("fetch", outage);

  const input = submitDraft(true);
  const notice = await screen.findByTestId("board-recovery-notice");
  expect(input).toHaveFocus();
  await user.click(within(notice).getByRole("button", { name: "Close" }));
  expect(notice).not.toBeInTheDocument();
  expect(input).toBeVisible();
  expect(input).toHaveValue("First task");
  expect(screen.getByRole("button", { name: "Design" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(screen.queryByTestId("card-title")).toBeNull();
  expect(
    outage.mock.calls.filter(([, init]) => init?.method === "POST"),
  ).toHaveLength(2);
  expect(server.requests.some(({ method }) => method === "POST")).toBe(false);
  expect(server.seqOf("b-1")).toBe(0);

  vi.stubGlobal("fetch", connected);
  await user.click(screen.getByRole("button", { name: "Add card" }));
  expect(await screen.findByText("JAN-001")).toBeVisible();
  expect(screen.getByTestId("card-title")).toHaveTextContent("First task");
  expect(screen.getByTestId("card-labels")).toHaveAccessibleName("Design");
  await waitFor(() => expect(input).toHaveValue(""));
  expect(
    server.requests.filter(({ method }) => method === "POST"),
  ).toHaveLength(1);
  expect(server.seqOf("b-1")).toBe(1);
});

it("opens the saved card in a fresh desktop workspace offline without replaying the POST", async () => {
  const server = await openDesktop();
  submitDraft(true);
  await screen.findByText("JAN-001");
  cleanup();
  api.clearAccessToken();

  const before = server.requests.length;
  await mountWorkspace();
  expect(screen.getByText("JAN-001")).toBeVisible();
  expect(screen.getByTestId("card-title")).toHaveTextContent("First task");
  expect(screen.getByTestId("card-labels")).toHaveAccessibleName("Design");
  const user = userEvent.setup();
  await user.click(screen.getByTestId("card-title"));
  const dialog = within(await desktopPanel());
  const title = await dialog.findByLabelText("Title");
  expect(title).toBeVisible();
  expect(title).toHaveValue("First task");
  expect(dialog.getByText("JAN-001")).toBeVisible();
  await user.click(title);
  expect(title).toHaveFocus();
  expect(title).not.toHaveAttribute("readonly");
  expect(
    document.querySelector('[data-testid="toast"][data-variant="error"]'),
  ).toBeNull();

  const [id] = server.boards.get("b-1")!.columns[0].cardIds;
  const reads = server.requests.slice(before);
  expect(reads).toContainEqual(
    expect.objectContaining({
      method: "GET",
      path: `/api/v1/boards/b-1/cards/${id}`,
    }),
  );
  expect(reads).toContainEqual(
    expect.objectContaining({
      method: "GET",
      path: "/api/v1/boards/b-1/summary",
    }),
  );
  expect(reads.some(({ method }) => method === "POST")).toBe(false);
  expect(server.seqOf("b-1")).toBe(1);
});

it("keeps the editor read-only when the board is reopened by a viewer", async () => {
  const user = userEvent.setup();
  const server = await openDesktop();
  submitDraft();
  await screen.findByText("JAN-001");
  cleanup();
  api.clearAccessToken();

  server.role = "VIEWER";
  const before = server.requests.length;
  await mountWorkspace();
  await user.click(screen.getByTestId("card-title"));
  const title = await within(await desktopPanel()).findByLabelText("Title");
  expect(title).toHaveAttribute("readonly");
  await user.click(title);
  await user.keyboard("unsupported edit");
  await user.tab();
  expect(title).toHaveValue("First task");
  expect(
    server.requests.slice(before).some(({ method }) => method === "POST"),
  ).toBe(false);
  expect(server.seqOf("b-1")).toBe(1);
});

it("autosaves a title offline and reloads the edited card in its new column", async () => {
  const user = userEvent.setup();
  const server = await openDesktop({ twoColumns: true });
  submitDraft();
  await screen.findByText("JAN-001");
  await user.click(screen.getByTestId("card-title"));
  const title = await within(await desktopPanel()).findByLabelText("Title");
  await user.clear(title);
  await user.type(title, "Revised task");
  // Idle autosave must commit without a blur, explicit save or dialog close.
  await waitFor(() => expect(server.seqOf("b-1")).toBe(3));
  expect(title).toHaveFocus();
  const dialog = within(await desktopPanel());
  await user.click(dialog.getByRole("button", { name: "Todo" }));
  await user.click(await screen.findByTestId("card-dialog-move-doing"));
  await waitFor(() => expect(server.seqOf("b-1")).toBe(4));

  const [id] = server.boards.get("b-1")!.columns[1].cardIds;
  expect(
    server.requests.filter(({ method }) => method === "POST"),
  ).toMatchObject([
    { body: { action: { type: "ADD_CARD", newCardId: id } } },
    {
      body: {
        action: {
          type: "UPDATE_CARD",
          quiet: true,
          cardId: id,
          title: "Revised task",
        },
      },
    },
    { body: { action: { type: "TOUCH_CARD", cardId: id } } },
    {
      body: {
        action: {
          type: "MOVE_CARD",
          cardId: id,
          fromColumnId: "todo",
          toColumnId: "doing",
        },
      },
    },
  ]);

  cleanup();
  api.clearAccessToken();
  await mountWorkspace();
  expect(screen.getByTestId("card-title")).toHaveTextContent("Revised task");
  await user.click(screen.getByTestId("card-title"));
  expect(
    await within(await desktopPanel()).findByLabelText("Title"),
  ).toHaveValue("Revised task");
  expect(
    within(await desktopPanel()).getByRole("button", { name: "Doing" }),
  ).toBeVisible();
  expect(server.seqOf("b-1")).toBe(4);
});

it("retains a rejected edit without stamping the card as saved", async () => {
  const user = userEvent.setup();
  const server = await openDesktop();
  submitDraft();
  await screen.findByText("JAN-001");
  server.failNextCommand(400, { code: "unsupported_command" });
  await user.click(screen.getByTestId("card-title"));
  const title = await within(await desktopPanel()).findByLabelText("Title");
  await user.clear(title);
  await user.type(title, "Hold my edit");
  await user.tab();
  expect(await screen.findByTestId("card-title-conflict")).toBeVisible();
  expect(title).toHaveValue("Hold my edit");
  expect(server.seqOf("b-1")).toBe(1);
  await user.click(screen.getByTestId("card-title-conflict-keep"));
  await waitFor(() => expect(server.seqOf("b-1")).toBe(3));
  expect(screen.queryByTestId("card-title-conflict")).toBeNull();
  expect(screen.getByTestId("card-title")).toHaveTextContent("Hold my edit");
});

it("clips the localized copy title without splitting a surrogate pair", async () => {
  const server = await openDesktop();
  const user = userEvent.setup();
  const prefix = "A".repeat(291);
  fireEvent.click(document.querySelector('[data-composer-trigger="todo"]')!);
  const input = screen.getByPlaceholderText(/Enter a title/i);
  fireEvent.change(input, { target: { value: prefix + "😀" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("JAN-001");
  await user.click(screen.getByRole("button", { name: "Duplicate card" }));
  await waitFor(() => expect(server.seqOf("b-1")).toBe(2));
  const posts = server.requests.filter(({ method }) => method === "POST");
  expect(posts[1].body).toMatchObject({
    action: { type: "DUPLICATE_CARD", title: "Copy of " + prefix },
  });
});

function linkedBoard(second: "relates_to" | "blocks") {
  const board = emptyBoard("b-1", "Board");
  board.columns = [
    { id: "todo", title: "Todo", cardIds: ["a", "b", "c"], createdAt: 1 },
    { id: "done", title: "Done", cardIds: [], createdAt: 1 },
  ];
  for (const [id, title, next] of [
    ["a", "Alpha", "b"],
    ["b", "Beta", "c"],
    ["c", "Gamma", ""],
  ] as const) {
    board.cards[id] = {
      id,
      title,
      createdAt: 1,
      updatedAt: 1,
      labelIds: [],
      ...(next
        ? {
            links: [
              {
                id: id + next,
                type: id === "b" ? second : "blocks",
                targetCardId: next,
              },
            ],
          }
        : {}),
    };
  }
  return board;
}

it("removes the blocked badge even when the summary target keeps a non-blocking link", async () => {
  const board = linkedBoard("relates_to");
  const server = desktopCardServer([board]);
  vi.stubGlobal("fetch", server.handle.bind(server));
  await mountWorkspace();
  expect(await screen.findByTestId("card-blocked-badge")).toBeInTheDocument();
  const user = userEvent.setup();
  await user.click(screen.getByText("Alpha"));
  const dialog = within(await desktopPanel());
  const remove = await dialog.findByTestId("card-link-remove");
  fireEvent.click(remove);
  fireEvent.click(remove);
  await waitFor(() => expect(server.seqOf(board.id)).toBe(1));
  await waitFor(() =>
    expect(screen.queryByTestId("card-blocked-badge")).toBeNull(),
  );
  expect(server.boards.get(board.id)?.cards.b.links).toHaveLength(1);
  expect(
    server.requests.filter((request) => request.method === "POST"),
  ).toHaveLength(1);
});

it("discards a circular dependency hidden behind unloaded summaries", async () => {
  const board = linkedBoard("blocks");
  const server = desktopCardServer([board]);
  let sent = 0;
  const request: typeof fetch = async (input, init) => {
    const response = await server.handle(input, init);
    if (init?.method !== "POST") return response;
    const { action } = JSON.parse(String(init.body)) as CommandRequest;
    if (action.type !== "ADD_CARD_LINK") return response;
    sent += 1;
    // The local writer records a sequence without touching any entity when
    // a cycle is discovered on the complete graph.
    return Response.json({ seq: server.seqOf(board.id), versions: {} });
  };
  vi.stubGlobal("fetch", request);
  await mountWorkspace();
  const user = userEvent.setup();
  await user.click(screen.getByText("Gamma"));
  const dialog = within(await desktopPanel());
  await user.click(await dialog.findByRole("button", { name: "Link card" }));
  await user.click(await dialog.findByTestId("card-links-type"));
  await user.click(await screen.findByTestId("card-links-type-blocks"));
  await user.type(dialog.getByTestId("card-links-input"), "Alpha");
  fireEvent.click(await dialog.findByTestId("card-links-suggestion"));
  await waitFor(() => expect(sent).toBe(1));
  expect(server.boards.get(board.id)?.cards.c.links).toBeUndefined();
  expect(
    await screen.findByText(
      "Link not saved. Check for an existing link or a circular dependency.",
    ),
  ).toBeVisible();
  await waitFor(() =>
    expect(dialog.queryAllByTestId("card-link-row")).toHaveLength(1),
  );
  expect(dialog.getByTestId("card-link-row")).toHaveTextContent("Beta");
  expect(
    server.requests.filter((r) => r.path.endsWith("/summary")).length,
  ).toBeGreaterThan(1);
});

it("keeps the second blocker when a refreshed summary superseded cached reverse links", async () => {
  const board = linkedBoard("relates_to");
  delete board.cards.b.links;
  const server = desktopCardServer([board]);
  vi.stubGlobal("fetch", server.handle);
  await mountWorkspace();
  const user = userEvent.setup();
  await user.click(screen.getByText("Beta"));
  const beta = within(await desktopPanel());
  expect(await beta.findByTestId("card-link-row")).toHaveTextContent("Alpha");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  server.publishCommand(board.id, {
    type: "ADD_CARD_LINK",
    cardId: "c",
    targetCardId: "b",
    linkId: "cb",
    linkType: "blocks",
    at: 2,
  });
  fireEvent.focus(window);
  await waitFor(() =>
    expect(screen.getAllByTestId("card-links-badge")).toHaveLength(3),
  );
  await user.click(screen.getByText("Alpha"));
  const alpha = within(await desktopPanel());
  fireEvent.click(await alpha.findByTestId("card-link-remove"));
  await waitFor(() => expect(server.seqOf(board.id)).toBe(2));
  await waitFor(() => expect(alpha.queryByTestId("card-link-row")).toBeNull());
  expect(screen.getByTestId("card-blocked-badge")).toBeInTheDocument();
});

it("navigates from the epic list to a child card and back in the workspace panel", async () => {
  const user = userEvent.setup();
  const board = emptyBoard("b-1", "Board");
  board.columns = [
    { id: "todo", title: "Todo", cardIds: ["child"], createdAt: 1 },
    { id: "done", title: "Done", cardIds: [], createdAt: 1 },
  ];
  board.epics = [
    {
      id: "release",
      title: "Release checklist",
      color: "rose",
      status: "active",
      position: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  board.cards.child = {
    id: "child",
    title: "Verify package",
    epicId: "release",
    labelIds: [],
    createdAt: 1,
    updatedAt: 1,
  };
  vi.stubGlobal("fetch", desktopCardServer([board]).handle);
  await mountWorkspace();
  await user.click(await screen.findByTestId("epic-list-trigger"));
  const list = within(await desktopPanel("epic-list-panel"));
  await user.click(await list.findByTestId("epic-list-row"));
  const detail = within(await desktopPanel("epic-detail-panel"));
  expect(await detail.findByRole("button", { name: /Todo/ })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await user.click(await detail.findByTestId("epic-detail-child"));
  const card = within(await desktopPanel());
  expect(await card.findByLabelText("Title")).toHaveValue("Verify package");
  await user.click(card.getByRole("button", { name: "Back" }));
  const restored = within(await desktopPanel("epic-detail-panel"));
  expect(await restored.findByTestId("epic-detail-child")).toHaveTextContent(
    "Verify package",
  );
  await user.click(restored.getByRole("button", { name: "Back" }));
  expect(await desktopPanel("epic-list-panel")).toBeVisible();
});

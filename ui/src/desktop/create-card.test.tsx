import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";

import { api } from "@/api/client";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { emptyBoard, FakeServer } from "@/test/fake-server";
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

async function openDesktop({ loseReplies = false } = {}) {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const session = { port: 3848, accessToken: "a".repeat(43) } as const;
  onTestFinished(bindSession(session));
  api.setAccessToken(session.accessToken);
  const board = emptyBoard("b-1", "Board");
  board.columns.push({
    id: "todo",
    title: "Todo",
    cardIds: [],
    createdAt: 1,
  });
  board.labels.push({ id: "design", name: "Design", color: "brand" });
  const server = new FakeServer([board]);

  const request: typeof fetch = async (input, init) => {
    const response = await server.handle(input, init);
    if (!response.ok || init?.method !== "POST") return response;
    if (loseReplies) throw new TypeError("Connection lost after commit");
    // FakeServer applies the shared reducer but does not allocate issue keys.
    const [id] = server.boards.get(board.id)!.columns[0].cardIds;
    return Response.json({
      ...(await response.json()),
      issueKeys: { [id]: "JAN-001" },
    });
  };
  vi.stubGlobal("fetch", request);
  const owner = await api.me();
  render(
    <I18nProvider>
      <ThemeProvider>
        <DesktopWorkspace owner={owner} />
      </ThemeProvider>
    </I18nProvider>,
  );
  await screen.findByText("Todo");
  return server;
}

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

it("keeps a dated draft without posting a partial card when due dates are unavailable", async () => {
  const server = await openDesktop();
  fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
  const days = await screen.findAllByTestId(
    "calendar-day",
    {},
    { timeout: 15_000 },
  );
  fireEvent.click(days[0]);
  const input = screen.getByTestId("day-composer-input");
  fireEvent.change(input, { target: { value: "Dated task" } });
  fireEvent.keyDown(input, { key: "Enter" });

  expect(await screen.findByTestId("toast")).toHaveTextContent(
    /cannot create dated cards/i,
  );
  expect(screen.getByTestId("day-composer-input")).toHaveValue("Dated task");
  expect(server.requests.some(({ method }) => method === "POST")).toBe(false);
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

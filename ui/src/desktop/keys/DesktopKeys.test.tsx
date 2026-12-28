import type { UpdateUserTokenRequest, UserTokenDto } from "@janosik/shared";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { KeyRound } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";

import { api } from "@/api/client";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";
import { FakeServer } from "@/test/fake-server";
import { bindSession, DESKTOP_TOKEN_PAUSE_EVENT } from "../transport";
import { DesktopKeys } from "./DesktopKeys";

vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
});
vi.mock("@/utils/client-transport", () => import("../transport"));
vi.mock("@/utils/browser-diagnostics", () => import("../local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("../local-errors"));
vi.mock("@/store/BoardContext", () => ({
  useBoard: () => ({
    board: { id: "work", title: "Work" },
    boards: [
      { id: "home", title: "Home" },
      { id: "work", title: "Work" },
    ],
  }),
}));

afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  api.clearAccessToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function token(changes: Partial<UserTokenDto> = {}): UserTokenDto {
  return {
    id: "one",
    name: "Assistant",
    createdAt: Date.now(),
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    boardId: "work",
    scopePreset: "worker",
    effectiveTokenScope: "worker",
    readOnly: false,
    rateLimitPerMinute: 120,
    trustedCi: false,
    paused: false,
    individualPausedAt: null,
    individualPausedBy: null,
    individualPausedReason: null,
    stopAllPausedAt: null,
    stopAllPausedBy: null,
    ...changes,
  };
}

function start(...tokens: UserTokenDto[]) {
  return startAt(3849, false, ...tokens);
}

function startAt(
  port: 3847 | 3848 | 3849,
  mcpEndpointChanged: boolean,
  ...tokens: UserTokenDto[]
) {
  const server = new FakeServer();
  server.apiTokens.push(...tokens);
  const session = { port, mcpEndpointChanged, accessToken: "s".repeat(43) };
  onTestFinished(bindSession(session));
  api.setAccessToken(session.accessToken);
  // FakeServer implements every token action except PATCH. Exercise that
  // route through the actual API client and desktop transport as well.
  const patches: UpdateUserTokenRequest[] = [];
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "PATCH") return server.handle(input, init);
      const row = tokens.find(
        (token) =>
          String(input) ===
          `http://127.0.0.1:${port}/api/v1/users/me/tokens/` + token.id,
      );
      if (!row) return new Response(null, { status: 404 });
      const patch: UpdateUserTokenRequest = JSON.parse(String(init.body));
      patches.push(patch);
      const changed = { ...row, ...patch };
      changed.effectiveTokenScope = changed.readOnly
        ? "observer"
        : changed.scopePreset;
      if (changed.trustedCi && changed.effectiveTokenScope === "observer") {
        return Response.json(
          { code: "invalid_field", field: "trustedCi" },
          { status: 400 },
        );
      }
      return Response.json(Object.assign(row, changed));
    },
  );
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <ToastProvider>
        <MemoryRouter>
          <BoardWorkspace
            chrome={null}
            routePanel={{ id: "agents", close: vi.fn() }}
          >
            <WorkspacePanel
              id="agents"
              icon={KeyRound}
              title="Agents"
              testId="agent-parent"
              preserveWhenNested
              avoidToastOverlap
              fill
            >
              <DesktopKeys />
            </WorkspacePanel>
          </BoardWorkspace>
        </MemoryRouter>
      </ToastProvider>
    </I18nProvider>,
  );
  return { server, user, patches };
}

const byId = (id: string) => screen.getByTestId(id);
const noDialog = () =>
  waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

it("keeps Connect AI open when dismissing a copy toast beside the agents panel", async () => {
  const { user } = start();
  vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.findByText("No API keys yet");
  const panel = byId("agent-parent");
  vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(
    new DOMRect(500, 60, 400, 600),
  );
  await user.click(byId("desktop-mcp-toggle"));
  await user.click(byId("desktop-mcp-copy-template"));
  const region = screen.getByRole("region", { name: "Notifications" });
  await waitFor(() => expect(region).toHaveAttribute("data-beside-panel"));
  await user.click(
    within(region).getByRole("button", { name: "Dismiss notification" }),
  );

  expect(panel).toBeVisible();
  expect(byId("desktop-mcp-toggle")).toHaveAttribute("aria-expanded", "true");
  expect(byId("desktop-key-create")).toBeEnabled();
  expect(region).not.toHaveTextContent("Copied");
});

it("refreshes the open key list after a tray pause and preserves the individual pause on resume", async () => {
  const paused = Date.now();
  const { user, server } = start(
    token({ paused: true, individualPausedAt: paused }),
  );
  await screen.findByTestId("desktop-key-row");
  expect(screen.queryByTestId("desktop-keys-resume")).toBeNull();

  Object.assign(server.apiTokens[0], { stopAllPausedAt: paused });
  fireEvent(window, new Event(DESKTOP_TOKEN_PAUSE_EVENT));
  await user.click(await screen.findByTestId("desktop-keys-resume"));
  await waitFor(() =>
    expect(screen.queryByTestId("desktop-keys-resume")).toBeNull(),
  );
  expect(server.apiTokens[0]).toMatchObject({
    individualPausedAt: paused,
    stopAllPausedAt: null,
    paused: true,
  });
});

it("keeps web credentials separate and uses the selected client's variable at the bound port", async () => {
  const { user, server } = start();
  const write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValue(undefined);
  await screen.findByText("No API keys yet");
  expect(screen.queryByTestId("desktop-mcp-reconnect")).toBeNull();
  expect(screen.queryByRole("heading", { name: "API keys" })).toBeNull();
  const toggle = byId("desktop-mcp-toggle");
  expect(toggle).toHaveAccessibleName("Connect AI");
  toggle.focus();
  await user.keyboard("{Enter}");
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  await user.click(byId("desktop-mcp-copy-template"));
  const url = "http://127.0.0.1:3849/mcp";
  expect(write).toHaveBeenLastCalledWith(
    '[mcp_servers.janosik_desktop]\nurl = "' +
      url +
      '"\nbearer_token_env_var = "JANOSIK_DESKTOP_CODEX_TOKEN"',
  );
  const pick = async (field: string, value: string) => {
    await user.click(byId("desktop-mcp-" + field));
    await user.click(
      await screen.findByTestId("desktop-mcp-" + field + "-option-" + value),
    );
  };
  await pick("client", "claude");
  await user.click(byId("desktop-mcp-copy-template"));
  expect(JSON.parse(write.mock.calls.at(-1)![0])).toEqual({
    mcpServers: {
      janosik_desktop: {
        type: "http",
        url,
        headers: { Authorization: "Bearer ${JANOSIK_DESKTOP_CLAUDE_TOKEN}" },
      },
    },
  });
  await pick("client", "cursor");
  await pick("instance", "second");
  await user.click(byId("desktop-mcp-copy-template"));
  expect(JSON.parse(write.mock.calls.at(-1)![0])).toEqual({
    mcpServers: {
      janosik_desktop_2: {
        url,
        headers: {
          Authorization: "Bearer ${env:JANOSIK_DESKTOP_CURSOR_2_TOKEN}",
        },
      },
    },
  });
  expect(server.requests.every(({ method }) => method === "GET")).toBe(true);
  expect(JSON.stringify(write.mock.calls)).not.toContain("s".repeat(43));
  write.mockClear();
  await user.click(byId("desktop-key-create"));
  await user.type(byId("desktop-key-name"), "Cursor 2");
  await user.click(byId("desktop-key-submit"));
  const reveal = await screen.findByTestId("token-reveal");
  expect(write).not.toHaveBeenCalled();
  expect(byId("desktop-mcp-template")).not.toHaveTextContent("jnk_");
  const copy = byId("desktop-mcp-copy-secret");
  expect(copy).toHaveAccessibleDescription(/secret key/);
  await user.click(copy);
  expect(write).toHaveBeenCalledWith(
    "JANOSIK_DESKTOP_CURSOR_2_TOKEN=" + reveal.textContent,
  );
  await user.click(byId("token-done"));
  await noDialog();
  expect(document.body).not.toHaveTextContent("jnk_");
  expect(
    JSON.stringify([
      server.requests,
      localStorage,
      sessionStorage,
      location.href,
    ]),
  ).not.toContain("jnk_");
  await user.click(byId("desktop-mcp-copy-template"));
  expect(write.mock.calls.at(-1)![0]).not.toContain("jnk_");
});

it.each([3848, 3847] as const)(
  "shows reconnection at %i without issuing a key on page load",
  async (port) => {
    const { server, user } = startAt(
      port,
      true,
      token({ revokedAt: Date.now() }),
    );
    await screen.findByTestId("desktop-key-row");
    const url = `http://127.0.0.1:${port}/mcp`;
    expect(byId("desktop-mcp-reconnect")).toHaveTextContent(/revoked/);
    expect(byId("desktop-mcp-template")).toHaveTextContent(url);
    await user.click(byId("desktop-key-create"));
    expect(byId("desktop-mcp-confirm-address")).toHaveTextContent(url);
    expect(server.requests.every(({ method }) => method === "GET")).toBe(true);
    await user.type(byId("desktop-key-name"), "New client");
    await user.click(byId("desktop-key-submit"));
    await screen.findByTestId("token-reveal");
    await user.click(byId("token-done"));
    await noDialog();
    expect(
      server.requests.filter(({ method }) => method === "POST"),
    ).toHaveLength(1);
    expect(screen.queryByTestId("desktop-mcp-reconnect")).toBeNull();
  },
);

it("uses the current port and board, limits new observers and reveals the secret once", async () => {
  const { server, user } = start();
  const write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValue(undefined);
  await screen.findByText("No API keys yet");
  await user.click(screen.getByRole("button", { name: "Copy MCP address" }));
  expect(write).toHaveBeenCalledWith("http://127.0.0.1:3849/mcp");
  write.mockClear();
  await user.click(byId("desktop-key-create"));
  expect(byId("desktop-key-board")).toHaveTextContent("Work");
  expect(byId("desktop-key-preset")).toHaveTextContent("Observer");
  expect(byId("desktop-key-rate")).toHaveValue(120);
  await user.type(byId("desktop-key-name"), "  Assistant  ");
  for (const value of ["", "0", "601", "1.5"]) {
    fireEvent.change(byId("desktop-key-rate"), { target: { value } });
    expect(byId("desktop-key-submit")).toBeDisabled();
  }
  fireEvent.change(byId("desktop-key-rate"), { target: { value: "120" } });
  const before = Date.now();
  await user.click(byId("desktop-key-submit"));
  const key = await screen.findByTestId("token-reveal");
  expect(key).toHaveTextContent("jnk_fake-token-1");
  expect(screen.getByText(/Clipboard history/)).toBeInTheDocument();
  const created = server.requests.find((req) => req.method === "POST")!;
  expect(created.body).toEqual({
    name: "Assistant",
    boardId: "work",
    rateLimitPerMinute: 120,
    scopePreset: "observer",
    readOnly: true,
    expiresAt: expect.any(String),
  });
  const started = server.apiTokens[0].expiresAt! - 30 * 86_400_000;
  expect(started).toBeGreaterThanOrEqual(before);
  expect(started).toBeLessThanOrEqual(Date.now());
  expect(write).not.toHaveBeenCalled();
  await user.click(byId("token-copy"));
  expect(write).toHaveBeenCalledWith("jnk_fake-token-1");
  await user.keyboard("{Escape}");
  await noDialog();
  expect(screen.queryByTestId("token-reveal")).toBeNull();
  expect(byId("desktop-key-row")).toHaveTextContent("Assistant");
  expect(
    JSON.stringify([
      server.requests,
      localStorage,
      sessionStorage,
      location.href,
    ]),
  ).not.toContain("jnk_fake-token");
  expect(document.body).not.toHaveTextContent("jnk_fake-token");
});

it("only grants writes after an explicit selection and supports another board and expiry", async () => {
  const { server, user } = start();
  await screen.findByText("No API keys yet");
  await user.click(byId("desktop-key-create"));
  await user.type(byId("desktop-key-name"), "Client");
  for (const [field, value] of [
    ["board", "home"],
    ["preset", "worker"],
    ["expiry", "90"],
  ]) {
    await user.click(byId(`desktop-key-${field}`));
    await user.click(
      await screen.findByTestId(`desktop-key-${field}-option-${value}`),
    );
  }
  expect(screen.getByText(/requires Reviewer access/)).toBeInTheDocument();
  await user.click(byId("desktop-key-submit"));
  await user.click(await screen.findByTestId("token-done"));
  await noDialog();
  expect(server.apiTokens[0]).toMatchObject({
    name: "Client",
    boardId: "home",
    readOnly: false,
    scopePreset: "worker",
  });
  expect(
    Math.round((server.apiTokens[0].expiresAt! - Date.now()) / 86_400_000),
  ).toBe(90);
});

it("renames a legacy key without resetting hidden options or increasing its access", async () => {
  const existing = token({
    scopePreset: "admin",
    effectiveTokenScope: "observer",
    readOnly: true,
    boardId: null,
    rateLimitPerMinute: null,
  });
  const { user, patches } = start(existing);
  await user.click(await screen.findByTestId("desktop-key-edit"));
  expect(byId("desktop-key-preset")).toHaveTextContent("Observer");
  expect(screen.queryByTestId("desktop-key-expiry")).toBeNull();
  expect(byId("desktop-key-submit")).toBeDisabled();
  await user.type(byId("desktop-key-name"), " II");
  await user.click(byId("desktop-key-submit"));
  await noDialog();
  expect(patches).toEqual([{ name: "Assistant II" }]);
  expect(await screen.findByText("Assistant II")).toBeInTheDocument();
});

it.each([
  [
    "preset",
    "observer",
    { scopePreset: "observer", readOnly: true, trustedCi: false },
  ],
  ["board", "home", { boardId: "home", trustedCi: false }],
] as const)(
  "removes trusted access when changing the %s",
  async (field, value, expected) => {
    const { user, patches } = start(token({ trustedCi: true }));
    expect(await screen.findByText("Trusted CI")).toBeInTheDocument();
    await user.click(byId("desktop-key-edit"));
    expect(screen.getByText(/can skip approval/)).toBeInTheDocument();
    await user.click(byId(`desktop-key-${field}`));
    await user.click(
      await screen.findByTestId(`desktop-key-${field}-option-${value}`),
    );
    expect(screen.getByText(/will remove Trusted CI/)).toBeInTheDocument();
    await user.click(byId("desktop-key-submit"));
    await noDialog();
    expect(patches).toEqual([expected]);
    expect(screen.queryByText("Trusted CI")).toBeNull();
  },
);

it("preserves trust on a budget-only change and limits the keyboard picker to the displayed options", async () => {
  const { user, patches } = start(token({ trustedCi: true }));
  await user.click(await screen.findByTestId("desktop-key-edit"));
  expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "false");
  expect(byId("agent-parent")).toHaveAttribute("hidden");
  expect(byId("desktop-key-name")).toHaveFocus();
  await user.tab();
  await user.tab();
  expect(byId("desktop-key-preset")).toHaveFocus();
  await user.keyboard("{ArrowDown}{Home}{Escape}");
  expect(byId("desktop-key-preset")).toHaveTextContent("Worker");
  fireEvent.change(byId("desktop-key-rate"), { target: { value: "600" } });
  await user.click(byId("desktop-key-submit"));
  await noDialog();
  expect(patches).toEqual([{ rateLimitPerMinute: 600 }]);
  expect(screen.getByText("Trusted CI")).toBeInTheDocument();
});

it("distinguishes individual and group pauses and warns that a new key starts active", async () => {
  const { user, server } = start(token());
  await user.click(await screen.findByTestId("desktop-key-pause"));
  await screen.findByText("Individual pause");
  await user.click(byId("desktop-keys-pause"));
  await screen.findByText("Group pause");
  expect(screen.getByText("Individual pause")).toBeInTheDocument();
  await user.click(byId("desktop-key-create"));
  expect(screen.getByRole("note")).toHaveTextContent("active immediately");
  await user.type(byId("desktop-key-name"), "Reader");
  await user.click(byId("desktop-key-submit"));
  await user.click(await screen.findByTestId("token-done"));
  await noDialog();
  expect(byId("desktop-keys-pause")).toBeEnabled();
  await user.click(byId("desktop-keys-resume"));
  await waitFor(() => expect(screen.queryByText("Group pause")).toBeNull());
  const row = screen.getByText("Assistant").closest("li")!;
  expect(row).toHaveTextContent("Individual pause");
  await user.click(within(row).getByTestId("desktop-key-pause"));
  await waitFor(() => expect(row).toHaveTextContent("Active"));
  expect(server.apiTokens.every((entry) => !entry.paused)).toBe(true);
});

it("keeps a prompt opened immediately after dismissing a one-time secret", async () => {
  const { server, user } = start();
  await screen.findByText("No API keys yet");
  await user.click(byId("desktop-key-create"));
  await user.type(byId("desktop-key-name"), "Reader");
  await user.click(byId("desktop-key-submit"));
  const done = await screen.findByTestId("token-done");
  await waitFor(() => expect(byId("desktop-key-revoke")).toBeEnabled());
  // A second action can open before the next animation frame.
  fireEvent.click(done);
  expect(screen.queryByTestId("token-reveal")).toBeNull();
  fireEvent.click(byId("desktop-key-revoke"));
  await user.click(await screen.findByTestId("desktop-key-confirm"));
  await screen.findByText("Revoked");
  expect(server.apiTokens[0].revokedAt).not.toBeNull();
});

it("confirms replacement and revocation and keeps inactive rows inert", async () => {
  const { server, user } = start(
    token(),
    token({ id: "old", name: "Old key", expiresAt: 1 }),
  );
  expect(await screen.findByText("Expired")).toBeInTheDocument();
  await user.click(byId("desktop-key-replace"));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await noDialog();
  expect(byId("agent-parent")).not.toHaveAttribute("hidden");
  await waitFor(() => expect(byId("desktop-key-replace")).toHaveFocus());
  expect(server.apiTokens).toHaveLength(2);
  await user.click(byId("desktop-key-replace"));
  await user.click(byId("desktop-key-confirm"));
  expect(await screen.findByTestId("token-reveal")).toHaveTextContent(
    "jnk_fake-token-3",
  );
  await user.click(byId("token-done"));
  await noDialog();
  expect(screen.getByText("Revoked")).toBeInTheDocument();
  await user.click(byId("desktop-key-revoke"));
  expect(server.apiTokens[0].revokedAt).toBeNull();
  await user.click(byId("desktop-key-confirm"));
  await noDialog();
  await waitFor(() => expect(screen.getAllByText("Revoked")).toHaveLength(2));
  expect(screen.queryByTestId("desktop-key-revoke")).toBeNull();
  expect(screen.queryByTestId("desktop-key-replace")).toBeNull();
});

it("recovers from list failure and keeps raw write errors out of the dialog", async () => {
  vi.spyOn(api, "listTokens").mockRejectedValueOnce(
    new Error("private diagnostic"),
  );
  const { user } = start();
  await user.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByText("No API keys yet");
  vi.spyOn(api, "createToken").mockRejectedValueOnce(
    new Error("private diagnostic"),
  );
  await user.click(byId("desktop-key-create"));
  await user.type(byId("desktop-key-name"), "Client");
  await user.click(byId("desktop-key-submit"));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Check the key list",
  );
  expect(document.body).not.toHaveTextContent("private diagnostic");
  expect(byId("desktop-key-name")).toHaveValue("Client");
});

it("blocks Back and Escape while creating a key and clears the secret on Back", async () => {
  const { user } = start();
  let finish!: () => void;
  vi.spyOn(api, "createToken").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ token: "one-time-secret", apiToken: token() });
      }),
  );
  await screen.findByText("No API keys yet");
  await user.click(byId("desktop-key-create"));
  await user.type(byId("desktop-key-name"), "Assistant");
  await user.click(byId("desktop-key-submit"));
  const back = screen.getByRole("button", { name: "Back" });
  await user.click(back);
  await user.keyboard("{Escape}");
  expect(byId("desktop-key-submit")).toBeDisabled();
  finish();
  expect(await screen.findByTestId("token-reveal")).toHaveTextContent(
    "one-time-secret",
  );
  await user.click(back);
  await noDialog();
  expect(document.body).not.toHaveTextContent("one-time-secret");
  expect(byId("desktop-key-create")).toHaveFocus();
});

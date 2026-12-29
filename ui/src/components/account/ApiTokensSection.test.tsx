import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserTokenDto } from "@janosik/shared";

import { api } from "@/api/client";
import { ApiTokensSection } from "@/components/account/ApiTokensSection";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";
import type { AppSlots } from "@/extensions/contract";
import { prepareSlots, SlotsContext } from "@/extensions/slots";
import { FakeServer } from "@/test/fake-server";

/**
 * API keys section (TASK-36.1): the plaintext is revealed exactly once with
 * a copy action, the list never contains it, and revocation is confirmed and
 * immediate.
 */

type FetchHandler = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

function renderTokens(
  server: FakeServer,
  handler: FetchHandler = server.handle,
  handlers: {
    onOpenCreate?: () => void;
    onOpenEdit?: (tokenId: string) => void;
    formatQuotaError?: AppSlots["formatQuotaError"];
  } = {},
) {
  vi.stubGlobal("fetch", handler);
  const slots = prepareSlots(
    handlers.formatQuotaError === undefined
      ? {}
      : { formatQuotaError: handlers.formatQuotaError },
  );
  return render(
    <I18nProvider>
      <ToastProvider>
        <SlotsContext.Provider value={slots}>
          <ApiTokensSection
            onOpenCreate={handlers.onOpenCreate ?? vi.fn()}
            onOpenEdit={handlers.onOpenEdit ?? vi.fn()}
          />
        </SlotsContext.Provider>
      </ToastProvider>
    </I18nProvider>,
  );
}

function token(overrides: Partial<UserTokenDto> = {}): UserTokenDto {
  return {
    id: "token-1",
    name: "Release bot",
    createdAt: Date.UTC(2026, 0, 1),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
    boardId: null,
    readOnly: false,
    rateLimitPerMinute: null,
    scopePreset: "worker",
    trustedCi: false,
    individualPausedAt: null,
    individualPausedBy: null,
    individualPausedReason: null,
    stopAllPausedAt: null,
    stopAllPausedBy: null,
    paused: false,
    effectiveTokenScope: "worker",
    ...overrides,
  };
}

describe("ApiTokensSection (TASK-36.1)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("shows a busy list skeleton until the first response", async () => {
    const server = new FakeServer();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler: FetchHandler = async (input, init) => {
      await gate;
      return server.handle(input, init);
    };

    renderTokens(server, handler);

    const section = screen.getByTestId("account-tokens");
    expect(section).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("account-tokens-skeleton")).toHaveAttribute(
      "aria-busy",
      "true",
    );

    act(() => release());

    expect(await screen.findByText("No API keys yet")).toBeInTheDocument();
    expect(screen.queryByTestId("account-tokens-skeleton")).toBeNull();
    expect(section).toHaveAttribute("aria-busy", "false");
  });

  it("shows the empty state", async () => {
    const server = new FakeServer();
    renderTokens(server);

    expect(await screen.findByText("No API keys yet")).toBeInTheDocument();
  });

  it("opens the nested create and edit views through the panel (RP-08)", async () => {
    const server = new FakeServer();
    server.apiTokens.push(token());
    const onOpenCreate = vi.fn();
    const onOpenEdit = vi.fn();
    renderTokens(server, server.handle, { onOpenCreate, onOpenEdit });

    await userEvent.click(await screen.findByTestId("token-create"));
    expect(onOpenCreate).toHaveBeenCalled();

    const row = await screen.findByTestId("token-row");
    await userEvent.click(within(row).getByTestId("token-edit"));
    expect(onOpenEdit).toHaveBeenCalledWith("token-1");
  });

  it("shows readOnly as an effective observer scope", async () => {
    const server = new FakeServer();
    server.apiTokens.push({
      id: "token-ro",
      name: "Auditor",
      createdAt: Date.UTC(2026, 0, 1),
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
      boardId: null,
      readOnly: true,
      rateLimitPerMinute: null,
      scopePreset: "admin",
      trustedCi: false,
      individualPausedAt: null,
      individualPausedBy: null,
      individualPausedReason: null,
      stopAllPausedAt: null,
      stopAllPausedBy: null,
      paused: false,
      effectiveTokenScope: "observer",
    });
    renderTokens(server);

    const row = await screen.findByTestId("token-row");
    expect(within(row).getByTestId("token-effective-scope")).toHaveTextContent(
      "Observer scope",
    );
    expect(row).toHaveTextContent("Read-only");
  });

  it("offers inline replacement only for a live key and restores focus on cancel or Escape", async () => {
    const server = new FakeServer();
    server.apiTokens.push(
      token(),
      token({ id: "expired", expiresAt: Date.now() - 1 }),
      token({ id: "revoked", revokedAt: Date.now() }),
    );
    renderTokens(server);
    const user = userEvent.setup();
    const opener = await screen.findByTestId("token-replace");
    await user.click(opener);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Replace “Release bot”?")).toBeVisible();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    await user.click(cancel);
    expect(opener).toHaveFocus();
    await user.keyboard("{Enter}{Escape}");
    expect(opener).toHaveFocus();
    expect(screen.queryByTestId("token-replace-confirm")).toBeNull();
    expect(server.requests.some(({ method }) => method === "POST")).toBe(false);
  });

  it("replaces a paused key once, reveals its secret only until Done and keeps its limits", async () => {
    const server = new FakeServer();
    const original = token({
      boardId: "board-1",
      expiresAt: Date.now() + 86_400_000,
      paused: true,
      individualPausedAt: Date.now(),
      individualPausedReason: "Maintenance",
      rateLimitPerMinute: 42,
      scopePreset: "reviewer",
      effectiveTokenScope: "reviewer",
    });
    server.apiTokens.push(original);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderTokens(server, async (input, init) => {
      if (init?.method === "POST") await gate;
      return server.handle(input, init);
    });
    const user = userEvent.setup();
    await user.click(await screen.findByTestId("token-replace"));
    const confirm = screen.getByTestId("token-replace-confirm");
    await user.dblClick(confirm);
    expect(confirm).toBeDisabled();
    expect(screen.getByTestId("token-revoke")).toBeDisabled();
    expect(original.revokedAt).toBeNull();
    release();

    const reveal = await screen.findByTestId("token-reveal");
    expect(screen.getByTestId("token-copy")).toHaveFocus();
    expect(screen.queryByTestId("token-list")).toBeNull();
    expect(reveal).toHaveTextContent(/^jnk_/);
    const secret = reveal.textContent!;
    await user.click(screen.getByTestId("token-copy"));
    expect(await navigator.clipboard.readText()).toBe(secret);
    await user.click(screen.getByTestId("token-done"));
    expect(screen.getByTestId("account-tokens-heading")).toHaveFocus();
    const list = await screen.findByTestId("token-list");
    expect(screen.queryByText(secret)).toBeNull();
    expect(within(list).getByTestId("token-delete")).toBeVisible();
    expect(within(list).getByTestId("token-resume")).toBeVisible();
    expect(server.requests.filter(({ method }) => method === "POST")).toEqual([
      {
        method: "POST",
        path: "/api/v1/users/me/tokens/token-1/replace",
        body: undefined,
      },
    ]);
    expect(original.revokedAt).not.toBeNull();
    expect(server.apiTokens).toHaveLength(2);
    expect(server.apiTokens[0]).toMatchObject({
      ...original,
      id: expect.not.stringMatching(/^token-1$/),
      createdAt: expect.any(Number),
      revokedAt: null,
    });
  });

  it("leaves the old key active and focuses its action when replacement is denied", async () => {
    const server = new FakeServer();
    server.apiTokens.push(token());
    renderTokens(server);
    const opener = await screen.findByTestId("token-replace");
    await userEvent.click(opener);
    server.failNextRequest(429, { message: "Too many requests" });
    await userEvent.click(screen.getByTestId("token-replace-confirm"));
    expect(
      await screen.findByText("Key not replaced. Try again later."),
    ).toBeVisible();
    expect(opener).toHaveFocus();
    expect(server.apiTokens).toHaveLength(1);
    expect(server.apiTokens[0].revokedAt).toBeNull();
    expect(screen.getByTestId("token-revoke")).toBeEnabled();
    expect(screen.queryByTestId("token-reveal")).toBeNull();
  });

  it("keeps a quota-refused replacement open for a deliberate second attempt", async () => {
    const server = new FakeServer();
    server.apiTokens.push(token());
    const quota = {
      version: 1,
      metric: "createdKeys",
      scope: "account",
      unit: "keys/account/24h",
      limit: 3,
    };
    const formatQuotaError = vi.fn(
      () => "The API key issuance window is full.",
    );
    renderTokens(server, server.handle, { formatQuotaError });
    await userEvent.click(await screen.findByTestId("token-replace"));
    server.failNextRequest(429, {
      code: "free_write_rate",
      details: { quota },
    });
    const confirm = screen.getByTestId("token-replace-confirm");
    await userEvent.click(confirm);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The API key issuance window is full.",
    );
    expect(formatQuotaError).toHaveBeenCalledWith(quota, "en");
    expect(confirm).toBeEnabled();
    expect(server.apiTokens[0]?.revokedAt).toBeNull();
    expect(
      server.requests.filter(({ method }) => method === "POST"),
    ).toHaveLength(1);
    await userEvent.click(confirm);
    expect(await screen.findByTestId("token-reveal")).toBeVisible();
    expect(
      server.requests.filter(({ method }) => method === "POST"),
    ).toHaveLength(2);
  });

  it("reconciles a lost reply without issuing another key or showing stale controls", async () => {
    const server = new FakeServer();
    server.apiTokens.push(token());
    renderTokens(server, async (input, init) => {
      const response = await server.handle(input, init);
      if (init?.method === "POST") throw new TypeError("Connection lost");
      return response;
    });
    await userEvent.click(await screen.findByTestId("token-replace"));
    await userEvent.click(screen.getByTestId("token-replace-confirm"));
    expect(
      await screen.findByText(/Could not confirm the replacement/),
    ).toBeVisible();
    expect(await screen.findByTestId("token-delete")).toBeVisible();
    expect(screen.getByTestId("token-replace")).toBeEnabled();
    expect(screen.getByTestId("account-tokens-heading")).toHaveFocus();
    expect(screen.queryByTestId("token-reveal")).toBeNull();
    expect(server.requests.map(({ method }) => method)).toEqual([
      "GET",
      "POST",
      "GET",
    ]);
  });

  it("keeps stale actions hidden after a lost replacement and offline refresh until Retry succeeds", async () => {
    const server = new FakeServer();
    server.apiTokens.push(
      token({ paused: true, individualPausedAt: Date.now() }),
    );
    let release!: () => void;
    const earlierRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    renderTokens(server, async (input, init) => {
      const response = await server.handle(input, init);
      if (init?.method === "POST") {
        if (String(input).endsWith("/replace"))
          throw new TypeError("Reply lost");
      } else {
        const read = ++reads;
        if (read === 2) await earlierRead; // Resume captured the old list.
        if (read === 3) throw new TypeError("Offline");
      }
      return response;
    });
    await userEvent.click(await screen.findByTestId("token-resume"));
    await userEvent.click(screen.getByTestId("token-replace"));
    await userEvent.click(screen.getByTestId("token-replace-confirm"));
    expect(
      await screen.findByText("Could not load your API keys"),
    ).toBeVisible();
    expect(screen.queryByTestId("token-list")).toBeNull();
    await act(async () => release());
    expect(screen.queryByTestId("token-replace")).toBeNull();
    expect(screen.queryByTestId("token-revoke")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    const oldRow = (await screen.findByTestId("token-delete")).closest("li")!;
    expect(oldRow).toHaveAttribute("data-token-id", "token-1");
    expect(within(oldRow).queryByTestId("token-replace")).toBeNull();
    expect(screen.getByTestId("token-replace")).toBeEnabled();
    expect(screen.queryByTestId("token-reveal")).toBeNull();
    expect(reads).toBe(4);
    expect(
      server.requests.filter((r) => r.method === "POST").map((r) => r.path),
    ).toEqual([
      "/api/v1/users/me/tokens/token-1/resume",
      "/api/v1/users/me/tokens/token-1/replace",
    ]);
  });

  it("removes the action if the key expired during confirmation", async () => {
    const server = new FakeServer();
    server.apiTokens.push(token());
    renderTokens(server);
    await userEvent.click(await screen.findByTestId("token-replace"));
    server.apiTokens[0].expiresAt = Date.now() - 1;
    await userEvent.click(screen.getByTestId("token-replace-confirm"));
    expect(
      await screen.findByText("This key has expired or been revoked."),
    ).toBeVisible();
    expect(screen.queryByTestId("token-replace")).toBeNull();
    expect(screen.getByTestId("account-tokens-heading")).toHaveFocus();
    expect(server.apiTokens).toHaveLength(1);
    expect(server.apiTokens[0].revokedAt).toBeNull();
  });

  it("revokes only after the confirmation", async () => {
    const server = new FakeServer();
    server.apiTokens.push({
      id: "token-1",
      name: "Laptop",
      createdAt: Date.UTC(2026, 0, 1),
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
      boardId: null,
      readOnly: false,
      rateLimitPerMinute: null,
      scopePreset: "worker",
      trustedCi: false,
      individualPausedAt: null,
      individualPausedBy: null,
      individualPausedReason: null,
      stopAllPausedAt: null,
      stopAllPausedBy: null,
      paused: false,
      effectiveTokenScope: "worker",
    });
    renderTokens(server);

    await userEvent.click(await screen.findByTestId("token-revoke"));

    const confirm = await screen.findByRole("dialog", {
      name: "Revoke this key?",
    });
    expect(confirm).toHaveTextContent("Laptop");
    expect(
      server.requests.some(
        (entry) => entry.method === "DELETE" && entry.path.includes("token-1"),
      ),
    ).toBe(false);

    await userEvent.click(
      within(confirm).getByRole("button", { name: "Revoke" }),
    );

    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "DELETE",
        path: "/api/v1/users/me/tokens/token-1",
        body: {},
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("token-row")).toHaveTextContent("Revoked"),
    );
    expect(screen.queryByTestId("token-revoke")).toBeNull();
  });

  it("offers Delete only for a revoked key", async () => {
    const server = new FakeServer();
    server.apiTokens.push(
      token(),
      token({
        id: "token-2",
        name: "Old laptop",
        revokedAt: Date.UTC(2026, 0, 2),
      }),
    );
    renderTokens(server);

    const rows = await screen.findAllByTestId("token-row");
    const active = rows.find((row) =>
      row.textContent?.includes("Release bot"),
    )!;
    const revoked = rows.find((row) =>
      row.textContent?.includes("Old laptop"),
    )!;
    expect(within(active).queryByTestId("token-delete")).toBeNull();
    expect(within(active).getByTestId("token-revoke")).toBeInTheDocument();
    expect(within(revoked).queryByTestId("token-revoke")).toBeNull();
    const remove = within(revoked).getByTestId("token-delete");
    expect(remove).toHaveAccessibleName("Delete: Old laptop");
    expect(remove).toHaveClass("max-lg:min-h-11", "max-lg:min-w-11");
  });

  it("deletes a revoked key after confirmation and keeps it gone", async () => {
    const server = new FakeServer();
    server.apiTokens.push(
      token({
        id: "token-1",
        name: "Old laptop",
        revokedAt: Date.UTC(2026, 0, 2),
      }),
    );
    const view = renderTokens(server);

    await userEvent.click(await screen.findByTestId("token-delete"));
    const confirm = await screen.findByRole("dialog", {
      name: "Delete this revoked key?",
    });
    expect(confirm).toHaveTextContent("Old laptop");
    expect(confirm).toHaveTextContent("audit trail stay readable");
    expect(
      server.requests.some(
        (entry) =>
          entry.method === "DELETE" && entry.path.endsWith("/permanent"),
      ),
    ).toBe(false);

    await userEvent.click(
      within(confirm).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("token-delete")).toHaveFocus(),
    );

    await userEvent.click(screen.getByTestId("token-delete"));
    await userEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: "Delete this revoked key?",
        }),
      ).getByRole("button", { name: "Delete" }),
    );

    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "DELETE",
        path: "/api/v1/users/me/tokens/token-1/permanent",
        body: {},
      }),
    );
    expect(await screen.findByText("Revoked API key deleted")).toBeVisible();
    await waitFor(() => expect(screen.queryByTestId("token-row")).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId("account-tokens-heading")).toHaveFocus(),
    );
    expect(server.apiTokens).toHaveLength(0);

    view.unmount();
    renderTokens(server);
    expect(await screen.findByText("No API keys yet")).toBeInTheDocument();
  });

  it("restores the row and reports an error when delete fails", async () => {
    const server = new FakeServer();
    server.apiTokens.push(
      token({
        id: "token-1",
        name: "Old laptop",
        revokedAt: Date.UTC(2026, 0, 2),
      }),
    );
    const handler: FetchHandler = async (input, init) => {
      const url =
        input instanceof URL
          ? input.href
          : typeof input === "string"
            ? input
            : input.url;
      if (url.endsWith("/permanent") && init?.method === "DELETE") {
        return new Response(
          JSON.stringify({ message: "API token not found" }),
          {
            status: 500,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return server.handle(input, init);
    };
    renderTokens(server, handler);

    await userEvent.click(await screen.findByTestId("token-delete"));
    await userEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: "Delete this revoked key?",
        }),
      ).getByRole("button", { name: "Delete" }),
    );

    expect(await screen.findByText("Could not delete the key")).toBeVisible();
    expect(await screen.findByTestId("token-delete")).toBeInTheDocument();
    expect(server.apiTokens).toHaveLength(1);
  });

  it("keeps the row when both delete and the follow-up list fail", async () => {
    const server = new FakeServer();
    server.apiTokens.push(
      token({
        id: "token-1",
        name: "Old laptop",
        revokedAt: Date.UTC(2026, 0, 2),
      }),
    );
    let deleteAttempted = false;
    const handler: FetchHandler = async (input, init) => {
      const url =
        input instanceof URL
          ? input.href
          : typeof input === "string"
            ? input
            : input.url;
      if (url.endsWith("/permanent") && init?.method === "DELETE") {
        deleteAttempted = true;
        return new Response(JSON.stringify({ message: "Server error" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        deleteAttempted &&
        url.endsWith("/users/me/tokens") &&
        (init?.method ?? "GET") === "GET"
      ) {
        return new Response(JSON.stringify({ message: "Server error" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return server.handle(input, init);
    };
    renderTokens(server, handler);

    await userEvent.click(await screen.findByTestId("token-delete"));
    await userEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: "Delete this revoked key?",
        }),
      ).getByRole("button", { name: "Delete" }),
    );

    expect(await screen.findByText("Could not delete the key")).toBeVisible();
    expect(screen.getByTestId("token-row")).toHaveTextContent("Old laptop");
    expect(screen.getByTestId("token-delete")).toBeInTheDocument();
    expect(
      await screen.findByText("Could not load your API keys"),
    ).toBeVisible();
    expect(server.apiTokens).toHaveLength(1);
  });

  it("names the icon-only token actions and sizes them for touch", async () => {
    const server = new FakeServer();
    server.apiTokens.push(token());
    renderTokens(server);

    const row = await screen.findByTestId("token-row");
    for (const [testId, label] of [
      ["token-edit", "Edit: Release bot"],
      ["token-replace", "Replace: Release bot"],
      ["token-pause", "Pause: Release bot"],
      ["token-revoke", "Revoke: Release bot"],
    ] as const) {
      const button = within(row).getByTestId(testId);
      expect(button).toHaveAttribute("aria-label", label);
      expect(button).toHaveAccessibleName(label);
      expect(button).toHaveClass("max-lg:min-h-11", "max-lg:min-w-11");
      // RP-08: the label rides along for screen readers, but the row only
      // shows icons — the text stays visible on the roomy desktop panel.
      const text = button.querySelector("span");
      expect(text).toHaveClass("sr-only", "lg:hidden");
    }
  });

  it("pauses a token with a reason and resumes it (TASK-166.14)", async () => {
    const server = new FakeServer();
    server.apiTokens.push(token());
    renderTokens(server);

    const row = await screen.findByTestId("token-row");
    expect(row).toHaveAttribute("data-paused", "false");

    const pause = within(row).getByTestId("token-pause");
    await userEvent.click(pause);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(pause).toHaveFocus());
    expect(server.requests.some(({ method }) => method === "POST")).toBe(false);

    await userEvent.click(pause);
    await userEvent.type(
      await screen.findByTestId("token-pause-reason"),
      "Release freeze",
    );
    await userEvent.click(screen.getByTestId("token-pause-confirm"));

    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/users/me/tokens/token-1/pause",
        body: { reason: "Release freeze" },
      }),
    );
    expect(await screen.findByTestId("token-paused-badge")).toHaveTextContent(
      "Paused",
    );
    expect(screen.getByTestId("token-row")).toHaveAttribute(
      "data-paused",
      "true",
    );

    await waitFor(() =>
      expect(screen.getByTestId("token-resume")).toHaveFocus(),
    );
    await userEvent.click(screen.getByTestId("token-resume"));
    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/users/me/tokens/token-1/resume",
        body: {},
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("token-row")).toHaveAttribute(
        "data-paused",
        "false",
      ),
    );
  });

  it("uses the singular group-pause count and restores focus on Escape", async () => {
    const server = new FakeServer();
    server.apiTokens.push(token());
    renderTokens(server);

    const pauseAll = await screen.findByTestId("token-stop-all");
    await userEvent.click(pauseAll);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(pauseAll).toHaveFocus());
    await userEvent.click(pauseAll);
    await userEvent.click(await screen.findByTestId("stop-all-confirm"));
    expect(await screen.findByText("1 agent key paused")).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId("token-stop-all-resume")).toHaveFocus(),
    );
  });

  it("stops and resumes every live token without clearing individual pauses", async () => {
    const server = new FakeServer();
    server.apiTokens.push(
      token(),
      token({
        id: "token-2",
        name: "Docs bot",
        individualPausedAt: Date.now() - 60_000,
        individualPausedBy: "user-1",
        individualPausedReason: "Review",
        paused: true,
      }),
    );
    renderTokens(server);

    await screen.findByTestId("token-stop-all-panel");
    await userEvent.click(screen.getByTestId("token-stop-all"));
    await userEvent.type(
      await screen.findByTestId("stop-all-reason"),
      "Incident",
    );
    await userEvent.click(screen.getByTestId("stop-all-confirm"));

    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/agents/pause-all",
        body: { reason: "Incident" },
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("token-stop-all-panel")).toHaveAttribute(
        "data-paused",
        "true",
      ),
    );
    expect(await screen.findByText("2 agent keys paused")).toBeVisible();
    expect(server.apiTokens[0].paused).toBe(true);
    expect(server.apiTokens[1].individualPausedAt).not.toBeNull();
    // The individually paused key keeps its own resume button.
    expect(screen.getAllByTestId("token-paused-badge")).toHaveLength(2);
    expect(screen.getByTestId("token-resume")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("token-stop-all-resume"));
    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: "POST",
        path: "/api/v1/agents/resume-all",
        body: {},
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("token-stop-all-panel")).toHaveAttribute(
        "data-paused",
        "false",
      ),
    );
    expect(server.apiTokens[0].paused).toBe(false);
    expect(server.apiTokens[1].paused).toBe(true);
    expect(
      await screen.findByText(
        "Group pause lifted. Individually paused keys stay paused.",
      ),
    ).toBeVisible();
  });
});

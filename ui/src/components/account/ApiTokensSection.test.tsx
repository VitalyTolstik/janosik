import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserTokenDto } from "@janosik/shared";

import { api } from "@/api/client";
import { ApiTokensSection } from "@/components/account/ApiTokensSection";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";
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
  } = {},
) {
  vi.stubGlobal("fetch", handler);
  return render(
    <I18nProvider>
      <ToastProvider>
        <ApiTokensSection
          onOpenCreate={handlers.onOpenCreate ?? vi.fn()}
          onOpenEdit={handlers.onOpenEdit ?? vi.fn()}
        />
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

    await userEvent.click(within(row).getByTestId("token-pause"));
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
  });
});

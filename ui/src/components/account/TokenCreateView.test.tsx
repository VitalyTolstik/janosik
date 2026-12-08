import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/api/client";
import { TokenCreateView } from "@/components/account/TokenCreateView";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";
import { FakeServer } from "@/test/fake-server";

/**
 * Nested key-create view (TASK-36.1, RP-08): the plaintext is revealed
 * exactly once with a copy action, every scope/rate field keeps its
 * validation, and Done returns to the key list.
 */

function renderView(onDone = vi.fn()) {
  const server = new FakeServer();
  vi.stubGlobal("fetch", server.handle);
  render(
    <I18nProvider>
      <ToastProvider>
        <TokenCreateView onDone={onDone} />
      </ToastProvider>
    </I18nProvider>,
  );
  return { server, onDone };
}

function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  return writeText;
}

describe("TokenCreateView (TASK-36.1, RP-08)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("creates a key, reveals it once, copies it and returns to the list", async () => {
    const writeText = stubClipboard();
    const { server, onDone } = renderView();

    await userEvent.type(screen.getByTestId("token-name"), "CI pipeline");
    await userEvent.click(screen.getByTestId("token-create-submit"));

    const reveal = await screen.findByTestId("token-reveal");
    const token = reveal.textContent ?? "";
    expect(token.startsWith("jnk_")).toBe(true);
    expect(server.apiTokens[0].name).toBe("CI pipeline");
    expect(server.requests).toContainEqual({
      method: "POST",
      path: "/api/v1/users/me/tokens",
      body: {
        name: "CI pipeline",
        expiresAt: null,
        boardId: null,
        scopePreset: "worker",
        trustedCi: false,
        readOnly: false,
        rateLimitPerMinute: null,
      },
    });

    await userEvent.click(screen.getByTestId("token-copy"));
    expect(writeText).toHaveBeenCalledWith(token);
    expect(await screen.findByText("Key copied")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("token-done"));
    expect(onDone).toHaveBeenCalled();
  });

  it("sends the chosen expiry as an ISO string", async () => {
    const { server } = renderView();

    await userEvent.type(screen.getByTestId("token-name"), "Short lived");
    await userEvent.click(screen.getByTestId("token-expiry"));
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: "In 30 days" }),
    );
    await userEvent.click(screen.getByTestId("token-create-submit"));

    await screen.findByTestId("token-reveal");
    const request = server.requests.find(
      (entry) =>
        entry.method === "POST" && entry.path === "/api/v1/users/me/tokens",
    );
    const body = request?.body as { expiresAt: string };
    expect(typeof body.expiresAt).toBe("string");
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("shows an inline error for an invalid API key rate limit", async () => {
    const { server } = renderView();
    await userEvent.type(screen.getByTestId("token-name"), "Agent");
    await userEvent.type(screen.getByTestId("token-rate"), "0");
    await userEvent.click(screen.getByTestId("token-create-submit"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Enter a whole number between",
    );
    expect(screen.getByTestId("token-rate")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(screen.getByTestId("token-rate")).toHaveAttribute(
      "aria-describedby",
      "token-rate-error",
    );

    const rate = screen.getByTestId("token-rate");
    await userEvent.clear(rate);
    await userEvent.type(rate, "120");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(rate).not.toHaveAttribute("aria-invalid");
    expect(rate).not.toHaveAttribute("aria-describedby");
    expect(
      server.requests.some(
        (request) =>
          request.method === "POST" &&
          request.path === "/api/v1/users/me/tokens",
      ),
    ).toBe(false);
  });

  it("renders themed app controls instead of native checkbox/number inputs", async () => {
    renderView();

    const view = screen.getByTestId("token-create-view");
    expect(view.querySelector('input[type="number"]')).toBeNull();
    expect(view.querySelector('input[type="checkbox"]')).toBeNull();
    const readOnly = within(view).getByRole("checkbox", {
      name: "Read-only (writes refused)",
    });
    expect(readOnly).toHaveAttribute("aria-checked", "false");
    await userEvent.click(within(view).getByText("Read-only (writes refused)"));
    expect(readOnly).toHaveAttribute("aria-checked", "true");

    const rate = within(view).getByTestId("token-rate");
    expect(rate.tagName).toBe("INPUT");
    expect((rate as HTMLInputElement).type).toBe("text");
    await userEvent.click(
      within(view).getByRole("button", { name: "Increase rate limit" }),
    );
    expect(rate).toHaveValue("1");
    await userEvent.click(
      within(view).getByRole("button", { name: "Decrease rate limit" }),
    );
    expect(rate).toHaveValue("1");
  });

  it("sends read-only and a rate limit (TASK-157)", async () => {
    const { server } = renderView();

    await userEvent.type(screen.getByTestId("token-name"), "Agent");
    await userEvent.click(screen.getByTestId("token-read-only"));
    await userEvent.type(screen.getByTestId("token-rate"), "120");
    await userEvent.click(screen.getByTestId("token-create-submit"));

    await screen.findByTestId("token-reveal");
    expect(server.requests).toContainEqual({
      method: "POST",
      path: "/api/v1/users/me/tokens",
      body: {
        name: "Agent",
        expiresAt: null,
        boardId: null,
        scopePreset: "worker",
        trustedCi: false,
        readOnly: true,
        rateLimitPerMinute: 120,
      },
    });
  });

  it("sends the chosen scope preset and trusted CI flag (TASK-166)", async () => {
    const { server } = renderView();

    await userEvent.type(screen.getByTestId("token-name"), "Release bot");
    await userEvent.click(
      screen.getByRole("button", { name: "Scope preset Worker" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: "Reviewer" }),
    );
    await userEvent.click(screen.getByTestId("token-trusted-ci"));
    await userEvent.click(screen.getByTestId("token-create-submit"));

    await screen.findByTestId("token-reveal");
    expect(server.requests).toContainEqual({
      method: "POST",
      path: "/api/v1/users/me/tokens",
      body: {
        name: "Release bot",
        expiresAt: null,
        boardId: null,
        scopePreset: "reviewer",
        trustedCi: true,
        readOnly: false,
        rateLimitPerMinute: null,
      },
    });
    expect(server.apiTokens[0]).toMatchObject({
      scopePreset: "reviewer",
      trustedCi: true,
      effectiveTokenScope: "reviewer",
    });
  });

  it("disables trusted CI for an Observer or read-only key", async () => {
    renderView();
    await userEvent.type(screen.getByTestId("token-name"), "Agent");

    const trusted = screen.getByTestId("token-trusted-ci");
    expect(trusted).toBeEnabled();
    await userEvent.click(screen.getByTestId("token-scope-preset"));
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: "Observer" }),
    );
    expect(trusted).toBeDisabled();
    expect(
      screen.getByText(/Not available for an Observer or read-only key/i),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("token-scope-preset"));
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: "Worker" }),
    );
    expect(trusted).toBeEnabled();
    await userEvent.click(screen.getByTestId("token-read-only"));
    expect(trusted).toBeDisabled();
    expect(trusted).toHaveAttribute("aria-checked", "false");
  });

  it("cancels without creating anything", async () => {
    const { server, onDone } = renderView();
    await userEvent.type(screen.getByTestId("token-name"), "Never saved");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onDone).toHaveBeenCalled();
    expect(
      server.requests.some(
        (request) =>
          request.method === "POST" &&
          request.path === "/api/v1/users/me/tokens",
      ),
    ).toBe(false);
  });
});

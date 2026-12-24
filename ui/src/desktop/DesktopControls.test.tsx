import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, vi } from "vitest";

import { api } from "@/api/client";
import { defaultI18n } from "@/i18n/i18n";
import { localTransport } from "@/utils/transport-readiness";
import { desktopPanel, fixture, openDesktop } from "./card-test-fixture";
import type { NativeEvent } from "./lifecycle";

const ipc = vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
  return vi.fn();
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: ipc,
  Channel: class {
    onmessage?: (event: NativeEvent) => void;
  },
}));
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
  ipc.mockReset();
});

it("offers recovery in main, minimizes without a tray and requests private alerts only on click", async () => {
  const server = fixture();
  const user = userEvent.setup();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  let dispatch!: (event: NativeEvent) => void;
  ipc.mockImplementation(async (name, args) => {
    if (name === "desktop_listen") {
      dispatch = args.events.onmessage;
      return {
        port: 3848,
        tray: false,
        background: false,
        notifications: false,
        earlierDraftsRetained: true,
      };
    }
    if (name === "desktop_drafts") {
      return (
        args.update ?? [
          { cardId: "task", field: "comment", text: "Unsent private text" },
        ]
      );
    }
    if (args.action.type === "notifications")
      throw new Error("Permission denied");
  });
  await openDesktop(server.handle);
  expect(
    await screen.findByText(/editor-drafts.json is damaged/u),
  ).toBeVisible();
  expect(await screen.findByText("Recovered drafts")).toBeVisible();
  const panel = await desktopPanel("desktop-controls-panel");
  expect(screen.getByDisplayValue("Unsent private text")).toBeVisible();
  expect(within(panel).queryByText(/127.0.0.1:3848/u)).toBeNull();
  expect(screen.getByRole("button", { name: "Minimize" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Hide in tray" })).toBeNull();
  expect(ipc.mock.calls.map(([name]) => name)).toEqual([
    "desktop_listen",
    "desktop_drafts",
  ]);
  const optIn = within(panel).getByRole("switch", {
    name: /system notifications/i,
  });
  expect(optIn).not.toBeChecked();
  await user.click(optIn);
  expect(await within(panel).findByRole("status")).toHaveTextContent(
    "You can still read your inbox",
  );
  expect(optIn).not.toBeChecked();
  expect(ipc).toHaveBeenLastCalledWith("desktop_action", {
    action: { type: "notifications", enabled: true },
  });
  await user.click(screen.getByRole("button", { name: "Discard this copy" }));
  expect(ipc).toHaveBeenLastCalledWith("desktop_drafts", { update: [] });
  await user.click(screen.getByRole("button", { name: "Minimize" }));
  expect(ipc).toHaveBeenLastCalledWith("desktop_action", {
    action: { type: "request", goal: "minimize" },
  });
  expect(screen.getByTestId("desktop-controls")).toHaveFocus();
  await act(async () => {
    dispatch({ type: "prepare", id: "one", goal: "minimize" });
  });
  await waitFor(() => expect(localTransport?.streamsReady()).toBe(false));
  expect(ipc).toHaveBeenLastCalledWith("desktop_action", {
    action: { type: "answer", id: "one", saved: true },
  });
  await act(async () => {
    dispatch({ type: "resume" });
  });
  expect(localTransport?.streamsReady()).toBe(true);
  expect(server.requests.some(({ method }) => method === "POST")).toBe(false);
  expect(JSON.stringify(localStorage)).not.toContain("Unsent private text");
});

it("keeps local appearance, language and tray preferences without reconnecting the native session", async () => {
  const server = fixture();
  const user = userEvent.setup();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  ipc.mockImplementation(async (name) => {
    if (name === "desktop_listen") {
      return { port: 3848, tray: true, background: true, notifications: false };
    }
    if (name === "desktop_drafts") return [];
  });
  localStorage.setItem("janosik-desktop-keep-in-tray", "false");
  try {
    await openDesktop(server.handle);
    await user.click(await screen.findByTestId("desktop-controls"));
    const panel = await desktopPanel("desktop-controls-panel");
    const tray = within(panel).getByRole("switch", { name: /keep Janosik/i });
    expect(tray).not.toBeChecked();
    expect(ipc).toHaveBeenCalledWith("desktop_action", {
      action: { type: "background", enabled: false },
    });
    await user.click(tray);
    expect(tray).toBeChecked();
    expect(localStorage.getItem("janosik-desktop-keep-in-tray")).toBe("true");

    await user.click(within(panel).getByTestId("board-appearance-action"));
    expect(await screen.findByRole("menu")).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(within(panel).getByTestId("pref-theme-light"));
    expect(document.documentElement).toHaveClass("light");
    await user.click(within(panel).getByTestId("pref-theme-dark"));
    expect(document.documentElement).toHaveClass("dark");
    await user.click(within(panel).getByTestId("pref-theme-system"));
    expect(localStorage.getItem("janosik-desktop-system-theme")).toBe("true");
    await user.click(within(panel).getByTestId("pref-background"));
    await user.click(await screen.findByText("Dots"));
    expect(localStorage.getItem("janosik-board-bg")).toBe("dots");
    await user.click(within(panel).getByTestId("pref-time-format"));
    await user.click(await screen.findByText("24-hour"));
    expect(localStorage.getItem("janosik-time-format")).toBe("24h");
    await user.click(within(panel).getByRole("button", { name: "Русский" }));
    expect(await within(panel).findByText("Светлая")).toBeVisible();
    expect(localStorage.getItem("janosik-lang")).toBe("ru");
    expect(
      ipc.mock.calls.filter(([name]) => name === "desktop_listen"),
    ).toHaveLength(1);
    expect(server.requests.filter(({ method }) => method === "PATCH")).toEqual(
      [],
    );
  } finally {
    await act(async () => {
      await defaultI18n.changeLanguage("en");
    });
  }
});

it("uses the animated site feather on the board home link", async () => {
  await openDesktop(fixture().handle);
  const home = screen.getByRole("link", { name: "Janosik" });
  expect(home).toHaveClass("group");
  expect(home.querySelector(".janosik-feather")).toHaveAttribute("width", "20");
  expect(home.querySelector(".janosik-sparkle")).toBeInTheDocument();
});

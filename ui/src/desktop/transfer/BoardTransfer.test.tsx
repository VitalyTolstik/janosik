import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { serializeExport, type Board } from "@janosik/shared";
import { api } from "@/api/client";
import * as downloads from "@/utils/download";
import { desktopPanel, fixture, openDesktop } from "../card-test-fixture";
import * as transport from "../transport";

const nativeInvoke = vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
  return vi.fn();
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: nativeInvoke }));
vi.mock("@/utils/client-transport", () => import("../transport"));
vi.mock("@/utils/browser-diagnostics", () => import("../local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("../local-errors"));
vi.mock("@/pwa/register-sw", () => import("../local-errors"));

afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  cleanup();
  api.clearAccessToken();
  nativeInvoke.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("validates a JSON file before adding a separate copy", async () => {
  const server = fixture();
  const user = userEvent.setup();
  const original = server.boards.get("b")!;
  await openDesktop(server.handle);
  await user.click(screen.getByTestId("desktop-transfer"));
  await desktopPanel("desktop-transfer-panel");
  const select = screen.getByLabelText(/One board in/);
  const multiple = new File(
    [serializeExport([original, { ...original, id: "other" }])],
    "many.json",
  );
  await user.upload(select, multiple);
  await user.click(
    screen.getByRole("button", { name: "Import as a new board" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "contains one Janosik board",
  );
  expect(
    server.requests.some((row) => row.path === "/api/v1/boards/import"),
  ).toBe(false);
  await user.upload(
    select,
    new File([serializeExport([original])], "project.json"),
  );
  await user.click(
    screen.getByRole("button", { name: "Import as a new board" }),
  );
  await waitFor(() => expect(server.boards.size).toBe(2));
  const copy = Array.from(server.boards.values()).find(
    (board) => board.id !== "b",
  )!;
  await waitFor(() =>
    expect(screen.getByTestId("board-title")).toHaveTextContent(copy.title),
  );
});

it("creates a validated template with local ids and opens the new board offline", async () => {
  const server = fixture();
  const user = userEvent.setup();
  await openDesktop(server.handle);
  await user.click(screen.getByTestId("board-switcher-trigger"));
  await user.click(screen.getByTestId("switcher-create-template"));
  await desktopPanel("template-picker");
  await user.click(await screen.findByTestId("template-create-board"));
  await user.click(await screen.findByTestId("template-open-board"));
  const request = server.requests.find(
    (row) => row.path === "/api/v1/boards" && row.method === "POST",
  );
  expect(request?.body).toMatchObject({
    template: expect.any(String),
    templateLocale: "en",
  });
  expect(server.boards.size).toBe(2);
  const added = Array.from(server.boards.values()).find((b) => b.id !== "b")!;
  await waitFor(() =>
    expect(screen.getByTestId("board-title")).toHaveTextContent(added.title),
  );
});

it("downloads the authenticated local copy and shows the space shortfall", async () => {
  const server = fixture();
  const user = userEvent.setup();
  const save = vi.spyOn(downloads, "downloadBlob").mockImplementation(() => {});
  const urls: string[] = [];
  let token: string | null = null;
  await openDesktop(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/export")) {
      token = new Headers(init?.headers).get("Authorization");
      urls.push(url.href);
      if (!url.search)
        return Response.json(
          {
            code: "insufficient_storage",
            availableBytes: 1048576,
            requiredBytes: 3145728,
          },
          { status: 507 },
        );
      return new Response("board files", {
        headers: { "Content-Type": "application/octet-stream" },
      });
    }
    return server.handle(input, init);
  });
  await user.click(screen.getByTestId("desktop-transfer"));
  await user.click(
    screen.getByRole("button", { name: "Download a local copy" }),
  );
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0][0]).toMatch(/\.janosik$/u);
  expect(await save.mock.calls[0][1].text()).toBe("board files");
  expect(token).toMatch(/^Bearer a+$/u);
  expect(urls).toEqual([
    "http://127.0.0.1:3848/api/v1/boards/b/export?attachments=1",
  ]);
  await user.click(screen.getByRole("button", { name: "Download JSON" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Only 1 MiB available. This operation needs 3 MiB.",
  );
  expect(save).toHaveBeenCalledOnce();
});

it("uses the native save dialog for both formats when Linux advertises it", async () => {
  const server = fixture();
  const user = userEvent.setup();
  vi.spyOn(transport, "desktopUsesNativeExport").mockReturnValue(true);
  const browserDownload = vi.spyOn(downloads, "downloadBlob");
  nativeInvoke
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce({ code: "unavailable" });
  await openDesktop(server.handle);
  await user.click(screen.getByTestId("desktop-transfer"));
  const copy = screen.getByRole("button", { name: "Download a local copy" });
  const json = screen.getByRole("button", { name: "Download JSON" });

  await user.click(copy);
  await waitFor(() => expect(copy).toBeEnabled());
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(json);
  await waitFor(() => expect(nativeInvoke).toHaveBeenCalledTimes(2));
  expect(nativeInvoke.mock.calls).toEqual([
    [
      "desktop_save_board_file",
      {
        boardId: "b",
        local: true,
        filename: expect.stringMatching(/\.janosik$/u),
      },
    ],
    [
      "desktop_save_board_file",
      {
        boardId: "b",
        local: false,
        filename: expect.stringMatching(/\.json$/u),
      },
    ],
  ]);
  expect(browserDownload).not.toHaveBeenCalled();
  expect(server.requests.some(({ path }) => path.endsWith("/export"))).toBe(
    false,
  );

  await user.click(copy);
  expect(await screen.findByRole("alert")).toHaveTextContent("did not confirm");
});

it("retries a lost import response with the same file and idempotency key", async () => {
  const server = fixture();
  const user = userEvent.setup();
  const keys: string[] = [];
  const file = new File(["data"], "copy.janosik");
  const board: Board = {
    ...server.boards.get("b")!,
    id: "copy",
    title: "Personal copy",
  };
  await openDesktop(async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/import")) {
      const headers = new Headers(init?.headers);
      expect(headers.get("Content-Type")).toEqual("application/octet-stream");
      expect(init?.body).toBe(file);
      keys.push(headers.get("Idempotency-Key")!);
      if (keys.length === 1) {
        server.seed(board);
        throw new Error("Lost response");
      }
      return Response.json([board], { status: 201 });
    }
    return server.handle(input, init);
  });
  await user.click(screen.getByTestId("desktop-transfer"));
  await user.upload(screen.getByLabelText(/One board in/), file);
  await user.click(
    screen.getByRole("button", { name: "Import as a new board" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("did not confirm");
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(screen.getByTestId("board-title")).toHaveTextContent(board.title),
  );
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(server.boards.size).toBe(2);
});

it("offers the board menu and templates with a single local board", async () => {
  const server = fixture();
  const user = userEvent.setup();
  await openDesktop(server.handle);
  expect(screen.getAllByText("Project")).toHaveLength(1);
  expect(screen.queryByRole("combobox")).toBeNull();
  const trigger = screen.getByTestId("board-switcher-trigger");
  await user.click(trigger);
  expect(screen.queryByTestId("board-switcher-leave")).toBeNull();
  await user.click(await screen.findByTestId("switcher-create-template"));
  await desktopPanel("template-picker");
  expect(server.requests.some(({ path }) => path.includes("invitations"))).toBe(
    false,
  );
  await user.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
});

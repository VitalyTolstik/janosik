import type { AttentionNotificationDto } from "@janosik/shared";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterAll, afterEach, expect, it, vi } from "vitest";

import { api } from "@/api/client";
import { SSE_STALL_MS } from "@/store/realtime";
import {
  requestInboxRefresh,
  resetInboxSummary,
} from "@/utils/inbox-summary-events";
import { fixture, openDesktop } from "./card-test-fixture";
import { bindSession } from "./transport";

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
  cleanup();
  resetInboxSummary();
  api.clearAccessToken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const events = "/api/v1/users/me/events";

function mention(id: string): AttentionNotificationDto {
  return {
    id,
    boardId: "b",
    cardId: "task",
    cardState: "live",
    boardArchived: false,
    type: "comment.mention",
    category: "mention",
    title: id,
    body: null,
    data: null,
    createdAt: 10,
    readAt: null,
  };
}

it("shares one authenticated offline stream and reconciles the active inbox after a gap", async () => {
  const server = fixture();
  const connections: RequestInit[] = [];
  const reads: URLSearchParams[] = [];
  const first = mention("Before subscription");
  let items = [first];
  await openDesktop(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === events) {
      expect(url.href).toBe("http://127.0.0.1:3848" + events);
      connections.push(init!);
    }
    if (url.pathname === "/api/v1/users/me/notifications") {
      reads.push(url.searchParams);
      // A write can commit between the first snapshot and stream admission.
      const rows = server.hasPersonalStream() ? items : [];
      const all = rows.length;
      return Response.json({
        items: rows,
        nextCursor: null,
        unreadCount: all,
        counts: { all, mentions: all, approvals: 0, system: 0 },
      });
    }
    return server.handle(input, init);
  });
  expect(await screen.findByTestId("notifications-badge")).toHaveTextContent(
    "1",
  );
  expect(connections).toHaveLength(1);
  expect(connections[0]).toMatchObject({
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  });
  const headers = new Headers(connections[0].headers);
  expect(headers.get("Authorization")).toBe("Bearer " + "a".repeat(43));
  expect(headers.get("Accept")).toBe("text/event-stream");

  items = [];
  act(() =>
    server.publishPersonalEvent({
      type: "notification.read",
      id: first.id,
      unreadCount: 0,
    }),
  );
  await waitFor(() =>
    expect(screen.queryByTestId("notifications-badge")).toBeNull(),
  );
  items = [first];
  fireEvent.click(screen.getByTestId("notifications-bell"));
  await screen.findByTestId("inbox-row");
  fireEvent.click(screen.getByTestId("inbox-tab-mentions"));
  await waitFor(() => expect(reads.at(-1)?.get("category")).toBe("mentions"));
  await screen.findByTestId("inbox-row");
  const before = reads.length;
  const live = mention("New mention");
  items = [live, first];
  act(() => {
    requestInboxRefresh();
    server.publishPersonalEvent({ type: "notification.created", item: live });
    server.publishPersonalEvent({ type: "notification.created", item: live });
  });
  await waitFor(() =>
    expect(screen.getAllByTestId("inbox-row")).toHaveLength(2),
  );
  await waitFor(() =>
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("2"),
  );
  expect(reads).toHaveLength(before + 1);
  expect(connections).toHaveLength(1);

  act(() => server.closePersonalEvents());
  items = [mention("Missed while offline")];
  await waitFor(
    () =>
      expect(screen.getByTestId("inbox-row")).toHaveTextContent(
        "Missed while offline",
      ),
    { timeout: 4_000 },
  );
  expect(connections).toHaveLength(2);
  expect(reads).toHaveLength(before + 2);
  expect(reads.at(-1)?.get("category")).toBe("mentions");
  await waitFor(() =>
    expect(screen.getByTestId("notifications-badge")).toHaveTextContent("1"),
  );
  cleanup();
  await waitFor(() => expect(server.hasPersonalStream()).toBe(false));
  expect(connections[1].signal?.aborted).toBe(true);
});

it("discards a late stream from a previous desktop session without reconnecting it", async () => {
  const { subscribePersonalEvents } = await import("@/store/personal-events");
  const previous = fixture();
  const current = fixture();
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  vi.useFakeTimers();
  const fetcher = vi
    .fn<typeof fetch>(current.handle)
    .mockReturnValueOnce(pending);
  vi.stubGlobal("fetch", fetcher);
  const opened = vi.fn();
  const close = bindSession({ port: 3848, accessToken: "s".repeat(43) });
  const unsubscribe = subscribePersonalEvents(vi.fn(), opened);
  close();
  const closeNext = bindSession({ port: 3849, accessToken: "t".repeat(43) });
  try {
    release(await previous.handle("http://127.0.0.1:3848" + events));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(opened).toHaveBeenCalledOnce();
    expect(previous.hasPersonalStream()).toBe(false);
    expect(current.hasPersonalStream()).toBe(true);
    const [url, init] = fetcher.mock.calls[1];
    expect(url).toBe("http://127.0.0.1:3849" + events);
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer " + "t".repeat(43),
    );
  } finally {
    unsubscribe();
    closeNext();
  }
});

it("does not rotate web cookies and releases silent readers, backoff and the session on teardown", async () => {
  const { subscribePersonalEvents } = await import("@/store/personal-events");
  const server = fixture();
  const refresh = vi.spyOn(api, "refreshSession");
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  vi.useFakeTimers();
  const fetcher = vi
    .fn<typeof fetch>(server.handle)
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetcher);
  const event = vi.fn();
  const opened = vi.fn();
  const offBell = subscribePersonalEvents(event, opened);
  const offPage = subscribePersonalEvents(event);
  expect(fetcher).not.toHaveBeenCalled();
  const close = bindSession({ port: 3848, accessToken: "s".repeat(43) });
  try {
    await vi.advanceTimersByTimeAsync(1_250);
    expect(refresh).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(opened).toHaveBeenCalledOnce();
    expect(server.hasPersonalStream()).toBe(true);
    offPage();
    await vi.advanceTimersByTimeAsync(SSE_STALL_MS - 1_000);
    server.publishPersonalEvent({ type: "keepalive" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(event).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SSE_STALL_MS - 2_000);
    expect(server.hasPersonalStream()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(server.hasPersonalStream()).toBe(true);
    expect(opened).toHaveBeenCalledTimes(2);
    close();
    expect(server.hasPersonalStream()).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    offBell();
    offPage();
    close();
  }
});

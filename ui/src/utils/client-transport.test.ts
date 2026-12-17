import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BROWSER_JOURNAL_EVENTS,
  type AuthResponseDto,
  type CommandRequest,
} from "@janosik/shared";

const key = "janosik-browser-diagnostics";
const ack = () => new Response(null, { status: 204 });
const post = vi.fn(async (_url: string, _init: RequestInit) => ack());
function sent() {
  return post.mock.calls.map(
    ([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>,
  );
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("PROD", true);
  vi.stubGlobal("fetch", post);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
});

afterEach(() => {
  post.mockReset();
  sessionStorage.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("correlates same-origin Vite requests and reports failures to the local proxy", async () => {
  vi.stubEnv("PROD", false);
  vi.stubEnv("MODE", "development");
  vi.stubEnv("VITE_API_URL", "/api/v1");
  const { clientFetch } = await import("./client-transport");
  const headers: Headers[] = [];
  const request = (url: string) =>
    clientFetch(
      url,
      {},
      {
        fetchImpl: async (_url, init) => {
          headers.push(new Headers(init?.headers));
          throw new Error("private");
        },
      },
    ).catch(() => null);
  await request("/api/v1/boards");
  await request("https://external.example.test/api/v1/boards");
  vi.stubEnv("VITE_API_URL", "https://external.example.test/api/v1");
  await request("/api/v1/boards");
  expect(headers[0].has("X-Attempt-Id")).toBe(true);
  expect(headers[1].has("X-Attempt-Id")).toBe(false);
  expect(headers[2].has("X-Attempt-Id")).toBe(false);
  expect(sent()).toHaveLength(1);
  expect(sent()[0]).toMatchObject({
    attemptId: headers[0].get("X-Attempt-Id"),
    result: "no_response",
  });
});

it("retains each of the eleven events until confirmed, replays a lost ACK, and omits raw data", async () => {
  const { recordBrowserIncident } = await import("./browser-diagnostics");
  post
    .mockRejectedValueOnce(new Error("lost ACK"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  const codes = BROWSER_JOURNAL_EVENTS.map((event) =>
    recordBrowserIncident(event, { cause: new Error("jnk_secret") }),
  );
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  for (const count of [2, 3]) {
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(count));
    expect(sessionStorage.getItem(key)).toContain(codes[0]);
  }
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(sessionStorage.getItem(key)).toBeNull());
  expect(
    sent()
      .slice(0, 4)
      .every((row) => row.requestId === codes[0]),
  ).toBe(true);
  expect(
    sent()
      .slice(3)
      .map((row) => row.event),
  ).toEqual(BROWSER_JOURNAL_EVENTS);
  expect(JSON.stringify(sent())).not.toContain("jnk_secret");
  for (const [url, init] of post.mock.calls) {
    expect(url).toBe("/api/v1/browser-diagnostics");
    expect(init).toMatchObject({
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
  }
});

it("restores a pending attempt after reload, deduplicates worker delivery and projects only allowed fields", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const event = {
    event: "browser.network",
    requestId: "web_" + crypto.randomUUID(),
    release: "0.3.0",
    queuedAt: Date.now(),
    operationId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    section: "share",
    result: "cached",
    requestType: "document",
    request: "jnk_secret",
    status: 800,
    responseRequestId: "jnk_secret",
    url: "/s/private",
  };
  sessionStorage.setItem(key, JSON.stringify({ incidents: [event] }));
  const { receiveBrowserIncident } = await import("./browser-diagnostics");
  receiveBrowserIncident(event);
  online.mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(sessionStorage.getItem(key)).toBeNull());
  receiveBrowserIncident(event);
  expect(post).toHaveBeenCalledTimes(1);
  expect(sent()[0]).toMatchObject({
    attemptId: event.attemptId,
    operationId: event.operationId,
    result: "cached",
    section: "share",
  });
  expect(JSON.stringify(sent())).not.toMatch(
    /secret|private|status|url|responseRequestId/,
  );
});

it("correlates success, 304, conflict and server errors without mirroring contents or overwriting server request IDs", async () => {
  const { clientFetch, attemptFor } = await import("./client-transport");
  const operation = {};
  const attempts = new Set<string>();
  const operations = new Set<string>();
  for (const status of [200, 204, 304, 409, 500]) {
    const server = crypto.randomUUID();
    const response = await clientFetch(
      "/api/v1/boards?q=private",
      { headers: { Authorization: "Bearer private" } },
      {
        operation,
        fetchImpl: async (_url, init) => {
          const headers = new Headers(init?.headers);
          expect(init?.mode).toBe("same-origin");
          expect(headers.has("X-Request-Id")).toBe(false);
          expect(headers.get("X-Client-Release")).toMatch(/^\d+\.\d+\.\d+/);
          expect(headers.get("X-Client-Request")).toBe("json");
          attempts.add(headers.get("X-Attempt-Id")!);
          operations.add(headers.get("X-Operation-Id")!);
          return new Response(null, {
            status,
            headers: { "X-Request-Id": server },
          });
        },
      },
    );
    expect(attemptFor(response)).toMatchObject({
      status,
      responseRequestId: server,
    });
    expect(JSON.stringify(attemptFor(response))).not.toContain("private");
    expect(response.headers.get("X-Request-Id")).toBe(server);
  }
  expect(operations.size).toBe(1);
  expect(attempts.size).toBe(5);
  expect(post).not.toHaveBeenCalled();
});

it("keeps a write's operation through a lost answer, a 401 and a refresh, and scopes it to one session", async () => {
  const { ApiClient } = await import("@/api/client");
  const requests: Headers[] = [];
  const bodies: unknown[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push(new Headers(init?.headers));
    if (String(url).endsWith("/auth/refresh"))
      return Response.json({
        accessToken: "private",
        user: {
          id: "private-user",
          email: "actor@example.test",
          displayName: null,
          avatarColor: null,
          avatarPath: null,
          createdAt: 1,
        },
      } satisfies AuthResponseDto);
    bodies.push(init?.body);
    if (requests.length === 1) throw new Error("private secret");
    if (requests.length === 2) return Response.json({}, { status: 401 });
    return Response.json({ seq: 1, versions: {} });
  };
  const client = new ApiClient({ fetchImpl });
  const command: CommandRequest = {
    commandId: "local-command",
    action: { type: "DELETE_CARD", boardId: "board", cardId: "card", at: 1 },
  };
  client.setAccessToken("private-token");
  await expect(client.sendCommand("board", command)).rejects.toMatchObject({
    offline: true,
  });
  await client.sendCommand("board", { ...command });
  expect(new Set(requests.map((h) => h.get("X-Operation-Id"))).size).toBe(1);
  expect(new Set(requests.map((h) => h.get("X-Attempt-Id"))).size).toBe(4);
  expect(new Set(bodies).size).toBe(1);
  expect(sent()[0]).toMatchObject({
    section: "board",
    result: "no_response",
    attemptId: requests[0].get("X-Attempt-Id"),
    operationId: requests[0].get("X-Operation-Id"),
  });
  expect(JSON.stringify(sent())).not.toMatch(/private|secret|local-command/);
  client.clearAccessToken();
  client.setAccessToken("other");
  await client.sendCommand("board", command);
  expect(requests[4].get("X-Operation-Id")).not.toBe(
    requests[0].get("X-Operation-Id"),
  );
});

it.each([false, true])(
  "reports one correlated admin deadline when headers arrived = %s",
  async (headersReceived) => {
    const { createElement } = await import("react");
    const { render, act } = await import("@testing-library/react/pure");
    const { AdminAuthProvider } = await import("@/admin/AdminAuthContext");
    const { ADMIN_SECRET_REQUEST_TIMEOUT_MS } =
      await import("@/admin/admin-client");
    const attempts: Headers[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/browser-diagnostics")) return post(url, init);
      attempts.push(new Headers(init.headers));
      if (!headersReceived)
        return new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () =>
            reject(init.signal!.reason),
          );
        });
      return new Response(
        new ReadableStream({
          start(controller) {
            init.signal!.addEventListener("abort", () =>
              controller.error(new DOMException("Aborted", "AbortError")),
            );
          },
        }),
        { headers: { "X-Request-Id": "sent-headers" } },
      );
    });
    vi.useFakeTimers();
    const view = render(createElement(AdminAuthProvider, { children: null }));
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ADMIN_SECRET_REQUEST_TIMEOUT_MS + 20);
      });
      expect(attempts).toHaveLength(1);
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toMatchObject({
        event: "browser.timeout",
        result: "timeout",
        section: "admin",
        attemptId: attempts[0].get("X-Attempt-Id"),
        operationId: attempts[0].get("X-Operation-Id"),
        ...(headersReceived
          ? { status: 200, responseRequestId: "sent-headers" }
          : {}),
      });
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  },
);

it("records lost JSON bodies after version and realtime response headers", async () => {
  const { loadAppVersion } = await import("./app-version");
  const { openBoardEvents } = await import("@/store/realtime");
  const broken = (status: number) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("private"));
        },
      }),
      { status, headers: { "X-Request-Id": "json-" + status } },
    );
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/browser-diagnostics")) return post(url, init);
    return broken(url.includes("version.json") ? 200 : 409);
  });
  expect(await loadAppVersion()).toBeNull();
  await expect(
    openBoardEvents("board", 0, new AbortController().signal, "tab"),
  ).rejects.toMatchObject({ status: 409 });
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(sent()).toMatchObject([
    {
      result: "interrupted",
      requestType: "asset",
      status: 200,
      responseRequestId: "json-200",
    },
    {
      result: "interrupted",
      requestType: "stream",
      status: 409,
      responseRequestId: "json-409",
    },
  ]);
});

it("does not replace the original transport failure when an error name cannot be read", async () => {
  const { clientFetch, failureCode } = await import("./client-transport");
  const cause = Object.create(null, {
    name: {
      get() {
        throw new Error("private");
      },
    },
  });
  await expect(
    clientFetch(
      "/api/v1/boards",
      {},
      {
        fetchImpl: async () => {
          throw cause;
        },
      },
    ),
  ).rejects.toBe(cause);
  expect(failureCode(cause)).toBeTruthy();
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(sent()[0].result).toBe("no_response");
  expect(JSON.stringify(sent())).not.toContain("private");
});

it("distinguishes an abort, a timeout, construction failure, offline and a broken file after HTTP 200", async () => {
  const { clientFetch, readBody } = await import("./client-transport");
  const request = (fetchImpl: typeof fetch) =>
    clientFetch("/api/v1/boards", {}, { fetchImpl });
  for (const name of ["AbortError", "TimeoutError"]) {
    await expect(
      request(async () => {
        throw new DOMException("private", name);
      }),
    ).rejects.toMatchObject({ name });
  }
  expect(() =>
    request(() => {
      throw new Error("private");
    }),
  ).toThrow();
  const response = await clientFetch(
    "/api/v1/attachments/hidden/content",
    {},
    {
      requestType: "file",
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("private"));
            },
          }),
          { headers: { "X-Request-Id": "trace-109" } },
        ),
    },
  );
  await expect(readBody(response, "blob")).rejects.toThrow();
  const network = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await expect(
    request(async () => {
      throw new Error("private");
    }),
  ).rejects.toThrow();
  network.mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(5));
  expect(sent().map((e) => e.result)).toEqual([
    "cancelled",
    "timeout",
    "not_sent",
    "interrupted",
    "offline",
  ]);
  expect(sent()[3]).toMatchObject({
    status: 200,
    responseRequestId: "trace-109",
    requestType: "file",
  });
  expect(JSON.stringify(sent())).not.toMatch(/private|hidden|attachments/);
});

it("keeps retry headers on the admin session, including raw file requests and anonymous public reads", async () => {
  const { AdminApiClient } = await import("@/admin/admin-client");
  const { fetchPublicBoard } = await import("@/share/share-api");
  const admin = {
    id: "master-1",
    email: "master@example.com",
    role: "OWNER",
    displayName: "Master",
    createdAt: 1,
    lastLoginAt: null,
  };
  const seen: Headers[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    seen.push(headers);
    if (String(url).includes("/share/")) {
      expect(init?.credentials).toBe("omit");
      expect(headers.has("Authorization")).toBe(false);
    }
    if (seen.length === 1) return Response.json({}, { status: 401 });
    if (String(url).endsWith("/admin/auth/refresh"))
      return Response.json({ accessToken: "private", admin });
    if (String(url).endsWith("/admin/auth/me")) return Response.json(admin);
    return Response.json({});
  };
  const client = new AdminApiClient({ fetchImpl });
  expect(await client.me()).toEqual(admin);
  await client.downloadExport("hidden");
  expect(seen[3].get("Authorization")).toBe("Bearer private");
  vi.stubGlobal("fetch", fetchImpl);
  await fetchPublicBoard("private-token");
  expect(seen.map((h) => h.get("X-Client-Section"))).toEqual([
    "admin",
    "admin",
    "admin",
    "admin",
    "share",
  ]);
  expect(
    new Set(seen.slice(0, 3).map((h) => h.get("X-Operation-Id"))).size,
  ).toBe(1);
  expect(seen[3].get("X-Client-Request")).toBe("file");
  expect(post).not.toHaveBeenCalled();
});

it("does not inject headers into third-party requests or recursively trace the collector", async () => {
  const { clientFetch } = await import("./client-transport");
  for (const url of [
    "https://outside.test/asset",
    "/api/v1/browser-diagnostics",
  ]) {
    await expect(
      clientFetch(
        url,
        {},
        {
          fetchImpl: async (target, init) => {
            expect(target).toBe(url);
            expect(init?.headers).toBeUndefined();
            throw new Error("rejected");
          },
        },
      ),
    ).rejects.toThrow("rejected");
  }
  expect(post).not.toHaveBeenCalled();
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import {
  AdminApiClient,
  AdminRequestTimeoutError,
  withAdminRequestTimeout,
} from "./admin-client";

/**
 * Admin transport (TASK-36): token handling, single-flight refresh, retry
 * policy, query building and error mapping — the security-relevant surface
 * of the master contour.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function makeFetch(
  handler: (call: Call, index: number) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: typeof input === "string" ? input : input.toString(),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const ADMIN = {
  id: "master-1",
  role: "OWNER" as const,
  email: "master@example.com",
  displayName: "Master",
  createdAt: 1,
  lastLoginAt: null,
};

function client(
  handler: (call: Call, index: number) => Response | Promise<Response>,
): { api: AdminApiClient; calls: Call[] } {
  const { fetchImpl, calls } = makeFetch(handler);
  return {
    api: new AdminApiClient({ baseUrl: "http://api.test/api/v1", fetchImpl }),
    calls,
  };
}

describe("AdminApiClient", () => {
  it("aborts a held one-time request on timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      let signal: AbortSignal | undefined;
      const request = withAdminRequestTimeout((next) => {
        signal = next;
        return new Promise<never>(() => {
          /* held */
        });
      }, 1000);
      const rejected = expect(request).rejects.toBeInstanceOf(
        AdminRequestTimeoutError,
      );
      await vi.advanceTimersByTimeAsync(1000);
      await rejected;
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  let onAuthLost: () => void;
  let lostCalls = 0;

  beforeEach(() => {
    lostCalls = 0;
    onAuthLost = () => {
      lostCalls += 1;
    };
  });

  it("stores the token from login and sends it as a Bearer header", async () => {
    const { api, calls } = client((call) =>
      call.url.endsWith("/admin/auth/login")
        ? json({ accessToken: "token-1", admin: ADMIN })
        : json({ items: [], total: 0, limit: 50, offset: 0 }),
    );
    await api.login("master@example.com", "secret");
    expect(api.getAccessToken()).toBe("token-1");

    await api.listUsers();
    expect(calls[1].headers.Authorization).toBe("Bearer token-1");
    // Credentials ride cookies: the httpOnly refresh cookie is the only
    // cross-request secret, never a header.
    expect(calls[1].headers.cookie).toBeUndefined();
  });

  it("never attaches the token to login/refresh calls", async () => {
    const { api, calls } = client(() =>
      json({ accessToken: "token-1", admin: ADMIN }),
    );
    await api.login("master@example.com", "secret");
    await api.refreshSession();
    expect(calls[0].headers.Authorization).toBeUndefined();
    expect(calls[1].headers.Authorization).toBeUndefined();
  });

  it("uses the master session and its refresh for extension reads and writes", async () => {
    const { api, calls } = client((call, index) => {
      if (call.url.endsWith("/admin/auth/login"))
        return json({ accessToken: "original", admin: ADMIN });
      if (call.url.endsWith("/admin/auth/refresh"))
        return json({ accessToken: "refreshed", admin: ADMIN });
      return index === 1 ? json({}, 401) : json({ enabled: true });
    });
    const url = "http://api.test/api/v1/admin/extensions/x-test/mode";
    const body = { enabled: false };
    const headers = { Authorization: "Bearer refreshed" };
    await api.login(ADMIN.email, "secret");
    await expect(
      api.requestExtension("x-test", { method: "GET", path: "mode" }, ADMIN),
    ).resolves.toEqual({ enabled: true });
    await api.requestExtension(
      "x-test",
      { method: "PUT", path: "mode", body },
      ADMIN,
    );
    expect(calls).toMatchObject([
      { url: "http://api.test/api/v1/admin/auth/login" },
      { url, method: "GET", headers: { Authorization: "Bearer original" } },
      { url: "http://api.test/api/v1/admin/auth/refresh" },
      { url, method: "GET", headers, body: undefined },
      { url, method: "PUT", headers, body },
    ]);
  });

  it.each([
    { ...ADMIN, id: "master-2" },
    { ...ADMIN, role: "OPERATOR" as const },
  ])(
    "never repeats a page write after refresh returns $id / $role",
    async (next) => {
      const { api, calls } = client((call) => {
        if (call.url.endsWith("/admin/auth/login"))
          return json({ accessToken: "original", admin: ADMIN });
        if (call.url.endsWith("/admin/auth/refresh"))
          return json({ accessToken: "refreshed", admin: next });
        return json({}, 401);
      });
      const refreshed = vi.fn();
      api.onAuthRefreshed = refreshed;
      await api.login(ADMIN.email, "secret");
      const write = () =>
        api.requestExtension(
          "x-test",
          { method: "PUT", path: "mode", body: { enabled: false } },
          ADMIN,
        );
      await expect(write()).rejects.toMatchObject({ status: 403 });
      expect(refreshed).toHaveBeenCalledWith(next);
      // A callback retained by the old page must also fail before its first send.
      await expect(write()).rejects.toMatchObject({ status: 403 });
      expect(calls.map(({ method }) => method)).toEqual([
        "POST",
        "PUT",
        "POST",
      ]);
      expect(calls[1].headers.Authorization).toBe("Bearer original");
    },
  );

  it("invalidates the previous role on a master session check", async () => {
    const { api, calls } = client((call) =>
      call.url.endsWith("/admin/auth/login")
        ? json({ accessToken: "original", admin: ADMIN })
        : json({ ...ADMIN, role: "OPERATOR" }),
    );
    await api.login(ADMIN.email, "secret");
    await api.me();
    await expect(
      api.requestExtension("x-test", { method: "PUT", path: "mode" }, ADMIN),
    ).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(2);
  });

  it("rejects extension URL, method and transport overrides before fetching", async () => {
    const { api, calls } = client(() => json({}));
    const read = { method: "GET", path: "mode" } as const;
    await expect(
      api.requestExtension("x-../test", read, ADMIN),
    ).rejects.toThrow(TypeError);
    for (const path of [
      "",
      "https://other.test",
      "/admin/auth/me",
      "../test",
      "%2f",
      "mode?key=1",
      "mode#fragment",
    ]) {
      await expect(
        api.requestExtension("x-test", { ...read, path }, ADMIN),
      ).rejects.toThrow(TypeError);
    }
    const extraHeaders = { ...read, headers: { Authorization: "override" } };
    await expect(
      api.requestExtension("x-test", extraHeaders, ADMIN),
    ).rejects.toThrow(TypeError);
    await expect(
      api.requestExtension("x-test", { ...read, body: {} }, ADMIN),
    ).rejects.toThrow(TypeError);
    const invalidMethod = { ...read, method: "DELETE" } as const;
    // @ts-expect-error A JavaScript entry point can ignore the method union.
    const rejected = api.requestExtension("x-test", invalidMethod, ADMIN);
    await expect(rejected).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("retries exactly once after a refresh on 401", async () => {
    const { api, calls } = client((call, index) => {
      if (call.url.endsWith("/admin/auth/refresh")) {
        return json({ accessToken: "token-2", admin: ADMIN });
      }
      if (call.url.endsWith("/admin/metrics")) {
        return index === 0
          ? json({ message: "expired" }, 401)
          : json({ ok: true });
      }
      return json({ message: "unexpected" }, 500);
    });
    api.clearAccessToken();
    const result = await api.metrics();
    expect(result).toEqual({ ok: true });
    expect(calls.map((call) => call.url)).toEqual([
      "http://api.test/api/v1/admin/metrics",
      "http://api.test/api/v1/admin/auth/refresh",
      "http://api.test/api/v1/admin/metrics",
    ]);
    expect(api.getAccessToken()).toBe("token-2");
  });

  it("single-flights parallel refreshes", async () => {
    const { api, calls } = client((call) => {
      if (call.url.endsWith("/admin/auth/refresh")) {
        return json({ accessToken: "token-2", admin: ADMIN });
      }
      return json({ message: "expired" }, 401);
    });
    const [first, second] = await Promise.all([
      api.refreshSession(),
      api.refreshSession(),
    ]);
    expect(first?.accessToken).toBe("token-2");
    expect(second?.accessToken).toBe("token-2");
    expect(calls.filter((call) => call.url.includes("/refresh"))).toHaveLength(
      1,
    );
  });

  it("reports a lost session when the refresh fails, exactly once", async () => {
    const { api } = client((call) =>
      call.url.endsWith("/admin/auth/refresh")
        ? json({ message: "no" }, 401)
        : json({ message: "expired" }, 401),
    );
    api.clearAccessToken();
    api.onAuthLost = onAuthLost;
    await expect(api.metrics()).rejects.toBeInstanceOf(ApiError);
    expect(lostCalls).toBe(1);
    expect(api.getAccessToken()).toBeNull();
  });

  it("keeps the session and surfaces a throttled refresh instead of logging out (QA-A3)", async () => {
    const { api } = client((call) => {
      if (call.url.endsWith("/admin/auth/login")) {
        return json({ accessToken: "token-1", admin: ADMIN });
      }
      if (call.url.endsWith("/admin/auth/refresh")) {
        return json({ message: "Too Many Requests" }, 429);
      }
      return json({ message: "expired" }, 401);
    });
    api.onAuthLost = onAuthLost;
    await api.login("master@example.com", "secret");
    await expect(api.metrics()).rejects.toMatchObject({ status: 429 });
    expect(lostCalls).toBe(0);
    // A transient throttle must not discard the in-memory session.
    expect(api.getAccessToken()).toBe("token-1");
  });

  it("maps transport failures to offline ApiError", async () => {
    const api = new AdminApiClient({
      baseUrl: "http://api.test/api/v1",
      fetchImpl: (() => Promise.reject(new Error("down"))) as typeof fetch,
    });
    const error = await api.metrics().catch((cause) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(0);
    expect(error.offline).toBe(true);
  });

  it("closes the session locally even if logout fails", async () => {
    const { api } = client(() => json({ message: "boom" }, 500));
    api.onAuthLost = onAuthLost;
    await expect(api.logout()).rejects.toBeInstanceOf(ApiError);
    expect(api.getAccessToken()).toBeNull();
    // logout must never trigger the auth-lost callback.
    expect(lostCalls).toBe(0);
  });

  it("builds list queries and drops the 'all' status", async () => {
    const { api, calls } = client(() =>
      json({ items: [], total: 0, limit: 10, offset: 20 }),
    );
    await api.listUsers({
      search: "a b",
      status: "disabled",
      limit: 10,
      offset: 20,
    });
    const url = new URL(calls[0].url);
    expect(url.searchParams.get("search")).toBe("a b");
    expect(url.searchParams.get("status")).toBe("disabled");
    expect(url.searchParams.get("limit")).toBe("10");
    expect(url.searchParams.get("offset")).toBe("20");

    await api.listUsers({ status: "all" });
    expect(calls[1].url).not.toContain("status=");

    await api.listEntity("cards", {
      boardId: "b-1",
      columnId: "col-1",
      labelId: "l-1",
      cardId: "c-1",
    });
    const filtered = new URL(calls[2].url);
    expect(filtered.searchParams.get("boardId")).toBe("b-1");
    expect(filtered.searchParams.get("columnId")).toBe("col-1");
    expect(filtered.searchParams.get("labelId")).toBe("l-1");
    expect(filtered.searchParams.get("cardId")).toBe("c-1");
    await api.listEntity("cards", {
      labelId: ["l-2", "l-1", "l-2"],
      labelMatch: "all",
      hasAttachments: false,
    });
    const multiple = new URL(calls[3].url).searchParams;
    expect(multiple.getAll("labelId")).toEqual(["l-1", "l-2"]);
    expect(multiple.get("labelMatch")).toBe("all");
    expect(multiple.get("hasAttachments")).toBe("false");

    await api.listEntity("comments", {
      labelId: ["l-2", "l-1"],
      labelMatch: "all",
      hasAttachments: false,
    });
    const legacy = new URL(calls[4].url).searchParams;
    expect(legacy.getAll("labelId")).toEqual([]);
    expect(legacy.has("labelMatch")).toBe(false);
    expect(legacy.has("hasAttachments")).toBe(false);
  });

  it("builds paged detail queries for the windowed tabs (TASK-176.3)", async () => {
    const { api, calls } = client(() => json({}));
    await api.userDetail("u-1", {
      section: "comments",
      offset: 25,
      limit: 25,
      includeDeleted: true,
    });
    const userUrl = new URL(calls[0].url);
    expect(userUrl.pathname).toBe("/api/v1/admin/users/u-1/detail");
    expect(userUrl.searchParams.get("section")).toBe("comments");
    expect(userUrl.searchParams.get("offset")).toBe("25");
    expect(userUrl.searchParams.get("limit")).toBe("25");
    expect(userUrl.searchParams.get("includeDeleted")).toBe("true");

    await api.cardDetail("c-1", { section: "comments", anchor: "cm-1" });
    const cardUrl = new URL(calls[1].url);
    expect(cardUrl.pathname).toBe("/api/v1/admin/cards/c-1/detail");
    expect(cardUrl.searchParams.get("section")).toBe("comments");
    expect(cardUrl.searchParams.get("anchor")).toBe("cm-1");
    expect(cardUrl.searchParams.has("includeDeleted")).toBe(false);
  });

  it("covers every admin endpoint path and method", async () => {
    const { api, calls } = client((call) => {
      if (call.url.endsWith("/admin/users"))
        return json({ items: [], total: 0, limit: 50, offset: 0 });
      if (call.url.includes("/admin/users/")) return json(ADMIN);
      if (call.url.endsWith("/admin/boards"))
        return json({ items: [], total: 0, limit: 50, offset: 0 });
      if (call.url.includes("/admin/boards/")) return json({ status: "ok" });
      if (call.url.endsWith("/admin/commands"))
        return json({ items: [], total: 0, limit: 50, offset: 0 });
      if (call.url.endsWith("/admin/audit"))
        return json({ items: [], total: 0, limit: 50, offset: 0 });
      return json({});
    });
    api.clearAccessToken();
    await api.listBoards();
    await api.createBoard({ title: "T", ownerEmail: "o@example.com" });
    await api.archiveBoard("b-1");
    await api.unarchiveBoard("b-1");
    await api.deleteBoard("b-1");
    await api.createUser({ email: "u@example.com" });
    await api.updateUser("u-1", { disabled: true });
    await api.revokeUserSessions("u-1");
    await api.revokeUserTokens("u-1");
    await api.listCommands();
    await api.listAudit();

    expect(
      calls.map((call) => `${call.method} ${new URL(call.url).pathname}`),
    ).toEqual([
      "GET /api/v1/admin/boards",
      "POST /api/v1/admin/boards",
      "POST /api/v1/admin/boards/b-1/archive",
      "POST /api/v1/admin/boards/b-1/unarchive",
      "DELETE /api/v1/admin/boards/b-1",
      "POST /api/v1/admin/users",
      "PATCH /api/v1/admin/users/u-1",
      "POST /api/v1/admin/users/u-1/sessions/revoke",
      "POST /api/v1/admin/users/u-1/tokens/revoke",
      "GET /api/v1/admin/commands",
      "GET /api/v1/admin/audit",
    ]);
  });
});

it("retains a journal Retry-After even when a gateway returns HTML", async () => {
  const { fetchImpl } = makeFetch(
    () =>
      new Response("<html>", {
        status: 429,
        headers: { "Retry-After": "60" },
      }),
  );
  const client = new AdminApiClient({ fetchImpl });
  const start = Date.now();
  const error = await client.getJournal({}).catch((error) => error);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.status).toBe(429);
  expect(error.retryAt).toBeGreaterThanOrEqual(start + 60_000);
  expect(error.retryAt).toBeLessThanOrEqual(Date.now() + 60_000);
});

it("sends a bounded object history search only to the master endpoint", async () => {
  const { fetchImpl, calls } = makeFetch(() =>
    json({ records: [], nextCursor: null, boards: [], incomplete: false }),
  );
  const client = new AdminApiClient({ fetchImpl, baseUrl: "/api/v1" });
  await client.getJournalHistory({
    kind: "card",
    value: "JC-129",
    boardId: "board",
    mode: "changes",
    source: "api",
    cursor: "12",
    until: undefined,
  });
  expect(calls[0].url).toBe(
    "/api/v1/admin/observability/logs/history?kind=card&value=JC-129&boardId=board&mode=changes&source=api&cursor=12",
  );
  expect(calls[0].method).toBe("GET");
});

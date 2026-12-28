import { describe, expect, it, vi } from "vitest";

import {
  COMMAND_BATCH_MAX,
  type AuthUserDto,
  type CommandRequest,
} from "@janosik/shared";
import { ApiClient, ApiError, type RefreshFailureReason } from "@/api/client";

const user: AuthUserDto = {
  id: "u-1",
  email: "admin@example.com",
  displayName: "Admin",
  avatarColor: null,
  avatarPath: null,
  createdAt: 0,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function pathOf(input: RequestInfo | URL): string {
  return new URL(
    typeof input === "string" ? input : input.toString(),
    "http://api.test",
  ).pathname;
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return headers[name] ?? null;
}

describe("ApiClient board extension reads", () => {
  const input = { scope: "board", path: "usage" } as const;
  function hold<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((release) => {
      resolve = release;
    });
    return { promise, resolve };
  }

  it("uses only the bound key, board and authenticated GET", async () => {
    const fetchImpl = vi.fn(async () => json({ remaining: 3 }));
    const client = new ApiClient({ baseUrl: "/api/v1", fetchImpl });
    client.setAccessToken("first");
    const read = client.bindBoardExtension(
      "x-test",
      "b-1",
      user.id,
      () => true,
    );
    await expect(read({ ...input, cardId: "c&key=1" })).resolves.toEqual({
      remaining: 3,
    });
    await read({ scope: "account", path: "summary" });
    const get = expect.objectContaining({
      method: "GET",
      headers: { Authorization: "Bearer first" },
      body: undefined,
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "/api/v1/extensions/x-test/boards/b-1/usage?cardId=c%26key%3D1",
      get,
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "/api/v1/extensions/x-test/summary",
      get,
    );
    for (const bad of [
      { ...input, path: "../other" },
      { ...input, path: "usage?token" },
      { ...input, method: "PUT" },
      { ...input, boardId: "other" },
      { ...input, scope: "account" as const, cardId: "c" },
    ])
      await expect(read(bad)).rejects.toThrow(TypeError);
    const invalid = client.bindBoardExtension(
      "x-../test",
      "b-1",
      user.id,
      () => true,
    );
    await expect(invalid(input)).rejects.toThrow(TypeError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(["session", "membership"] as const)(
    "drops a response after a %s change",
    async (change) => {
      let active = true;
      const answer = hold<Response>();
      const fetchImpl = vi.fn(() => answer.promise);
      const client = new ApiClient({ fetchImpl });
      client.setAccessToken("first");
      const read = client.bindBoardExtension(
        "x-test",
        "b",
        user.id,
        () => active,
      );
      const response = read(input);
      if (change === "session") client.setAccessToken("other");
      else active = false;
      answer.resolve(json({ remaining: 3 }));
      await expect(response).rejects.toMatchObject({ status: 403, body: null });
      await expect(read(input)).rejects.toMatchObject({ status: 403 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["login", "cookie", "membership", "same"] as const)(
    "checks %s before replaying a refreshed read",
    async (change) => {
      let active = true;
      const started = hold<void>();
      const refresh = hold<Response>();
      const fetchImpl = vi.fn(
        async (url: RequestInfo | URL): Promise<Response> => {
          if (pathOf(url).endsWith("/auth/refresh")) {
            started.resolve();
            return refresh.promise;
          }
          return fetchImpl.mock.calls.length === 1
            ? json({}, 401)
            : json({ remaining: 3 });
        },
      );
      const client = new ApiClient({ fetchImpl });
      client.setAccessToken("first");
      const read = client.bindBoardExtension(
        "x-test",
        "b",
        user.id,
        () => active,
      );
      const response = read(input);
      await started.promise;
      if (change === "login") client.setAccessToken("other");
      if (change === "membership") active = false;
      refresh.resolve(
        json({
          user: change === "cookie" ? { ...user, id: "other" } : user,
          accessToken: "second",
        }),
      );
      if (change === "same") {
        await expect(response).resolves.toEqual({ remaining: 3 });
        expect(fetchImpl).toHaveBeenCalledTimes(3);
      } else {
        await expect(response).rejects.toMatchObject({ status: 403 });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      }
    },
  );
});

describe("ApiClient — REST idempotency (TASK-180.2 M17)", () => {
  it("sends an Idempotency-Key on create and reuses it on a lost response", async () => {
    const keys: Array<string | null> = [];
    let attempts = 0;
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (_input, init) => {
        attempts += 1;
        keys.push(headerOf(init, "Idempotency-Key"));
        // The first request reached a gateway that timed out after commit.
        if (attempts === 1) return json({ message: "timeout" }, 504);
        return json({ id: "board-1", title: "One" }, 201);
      },
    });
    const board = await client.createBoard("One");
    expect(board.id).toBe("board-1");
    expect(attempts).toBe(2);
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it.each([
    "starter_cleanup_failed",
    "starter_read_failed",
    "board_read_failed",
  ])("does not retry an actionable %s 503", async (code) => {
    let attempts = 0;
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async () => {
        attempts += 1;
        return json(
          { code, retryable: true, details: { boardId: "b-rec" } },
          503,
        );
      },
    });
    await expect(client.createBoard("Launch")).rejects.toMatchObject({
      status: 503,
      code,
    });
    expect(attempts).toBe(1);
  });

  it("sends the first-run starter options in the create body", async () => {
    const bodies: unknown[] = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (_input, init) => {
        bodies.push(
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        );
        return json({ id: "board-starter", title: "Launch" }, 201);
      },
    });
    await client.createBoard("Launch", {
      template: "starter",
      templateLocale: "ru",
    });
    expect(bodies[0]).toEqual({
      title: "Launch",
      template: "starter",
      templateLocale: "ru",
    });
  });

  it("sends the curated template, locale and local template date", async () => {
    const bodies: unknown[] = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (_input, init) => {
        bodies.push(
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        );
        return json({ id: "board-template", title: "Launch" }, 201);
      },
    });
    await client.createBoard("Launch", {
      template: "product-launch",
      templateLocale: "en",
      templateDate: "2026-11-24",
      templateUtcOffsetMinutes: 840,
    });
    expect(bodies[0]).toEqual({
      title: "Launch",
      template: "product-launch",
      templateLocale: "en",
      templateDate: "2026-11-24",
      templateUtcOffsetMinutes: 840,
    });
  });

  it("uses a fresh key for each logical import and keeps it on retry", async () => {
    const keys: Array<string | null> = [];
    let attempts = 0;
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (_input, init) => {
        attempts += 1;
        keys.push(headerOf(init, "Idempotency-Key"));
        if (attempts === 1) return json({ message: "busy" }, 503);
        return json([{ id: "imported" }], 201);
      },
    });
    await client.importBoards({
      app: "janosik",
      schemaVersion: 4,
      exportedAt: 0,
      boards: [],
    } as never);
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(keys[1]).toBe(keys[0]);
  });
});

describe("ApiClient", () => {
  it("refreshes an expired session before confirming an email change", async () => {
    const calls: string[] = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input, init) => {
        const path = pathOf(input);
        calls.push(path);
        if (path.endsWith("/auth/login"))
          return json({ accessToken: "stale", user });
        if (path.endsWith("/auth/refresh"))
          return json({ accessToken: "fresh", user });
        return headerOf(init, "Authorization") === "Bearer fresh"
          ? json({ accessToken: "changed", user })
          : json({ message: "Unauthorized" }, 401);
      },
    });
    await client.login("admin@example.com", "password123");
    await client.confirmEmailChange("123456");
    expect(calls.filter((path) => path.endsWith("/auth/refresh"))).toHaveLength(
      1,
    );
    expect(
      calls.filter((path) => path.endsWith("/auth/email/change/confirm")),
    ).toHaveLength(2);
    expect(client.getAccessToken()).toBe("changed");
  });
  it("does not refresh and replay a wrong password", async () => {
    let attempts = 0;
    let refreshes = 0;
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input) => {
        const path = pathOf(input);
        if (path.endsWith("/auth/login"))
          return json({ accessToken: "access", user });
        if (path.endsWith("/auth/refresh")) {
          refreshes += 1;
          return json({ accessToken: "fresh", user });
        }
        attempts += 1;
        return json(
          { code: "current_password_invalid", message: "Wrong password" },
          401,
        );
      },
    });
    await client.login("admin@example.com", "password123");
    await expect(
      client.changePassword("wrong", "newpassword"),
    ).rejects.toBeInstanceOf(ApiError);
    expect(attempts).toBe(1);
    expect(refreshes).toBe(0);
  });
  it("logs in, keeps the token in memory and attaches it to later calls", async () => {
    const calls: Array<{ path: string; auth: string | null }> = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input, init) => {
        calls.push({
          path: pathOf(input),
          auth: headerOf(init, "Authorization"),
        });
        if (pathOf(input) === "/api/v1/auth/login") {
          return json({ accessToken: "access-1", user });
        }
        return json(user);
      },
    });

    await client.login("admin@example.com", "password123");
    expect(client.getAccessToken()).toBe("access-1");
    await client.me();
    expect(calls[1]).toEqual({
      path: "/api/v1/auth/me",
      auth: "Bearer access-1",
    });
  });

  it("shares one refresh across parallel 401s and retries each call once", async () => {
    let refreshes = 0;
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input, init) => {
        const path = pathOf(input);
        if (path.endsWith("/auth/login")) {
          return json({ accessToken: "stale", user });
        }
        if (path.endsWith("/auth/refresh")) {
          refreshes += 1;
          return json({ accessToken: "fresh", user });
        }
        return headerOf(init, "Authorization") === "Bearer fresh"
          ? json(user)
          : json({ message: "Unauthorized" }, 401);
      },
    });

    await client.login("admin@example.com", "password123");
    const [a, b] = await Promise.all([client.me(), client.me()]);
    expect(a).toEqual(user);
    expect(b).toEqual(user);
    expect(refreshes).toBe(1);
  });

  it("serializes the refresh across tabs through the Web Locks API", async () => {
    const events: string[] = [];
    let queue: Promise<unknown> = Promise.resolve();
    const locks = {
      request(name: string, task: () => Promise<unknown>) {
        events.push(`lock:${name}`);
        const run = queue.then(task);
        queue = run.catch(() => undefined);
        return run;
      },
    };
    Object.defineProperty(navigator, "locks", {
      value: locks,
      configurable: true,
    });

    // Two clients = two tabs of the same profile: same refresh cookie, but
    // neither can see the other's in-flight promise.
    const tab = (tag: string) => {
      const client = new ApiClient({
        baseUrl: "/api/v1",
        fetchImpl: async (input) => {
          if (pathOf(input).endsWith("/auth/refresh")) {
            events.push(`${tag}:start`);
            await new Promise((resolve) => setTimeout(resolve, 10));
            events.push(`${tag}:end`);
            return json({ accessToken: `${tag}-token`, user });
          }
          return json(user);
        },
      });
      return client;
    };

    try {
      const [a, b] = await Promise.all([
        tab("tab-a").refreshSession(),
        tab("tab-b").refreshSession(),
      ]);
      expect(a?.accessToken).toBe("tab-a-token");
      expect(b?.accessToken).toBe("tab-b-token");
      // The second rotation waited for the first to finish — without the
      // lock both would present the same cookie and the server would revoke
      // every session as a reuse signal.
      expect(events.indexOf("tab-b:start")).toBeGreaterThan(
        events.indexOf("tab-a:end"),
      );
      expect(
        events.filter((event) => event === "lock:janosik:auth-refresh"),
      ).toHaveLength(2);
    } finally {
      delete (navigator as { locks?: unknown }).locks;
    }
  });

  it("serializes a boot refresh before a login that lands later", async () => {
    const pending: { resolve?: (response: Response) => void } = {};
    let loginSent = false;
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input) => {
        if (pathOf(input).endsWith("/auth/refresh")) {
          return new Promise<Response>((resolve) => {
            pending.resolve = resolve;
          });
        }
        loginSent = true;
        return json({ accessToken: "login-token", user });
      },
    });

    const boot = client.refreshSession();
    const login = client.login("admin@example.com", "password123");
    // The login waits for the refresh to release the shared auth lock.
    await Promise.resolve();
    expect(loginSent).toBe(false);

    pending.resolve?.(json({ message: "Unauthorized" }, 401));
    await expect(boot).resolves.toBeNull();
    await login;
    expect(client.getAccessToken()).toBe("login-token");
  });

  it("classifies a failed boot refresh by cause", async () => {
    const cases: Array<{
      name: string;
      response: () => Promise<Response>;
      reason: RefreshFailureReason;
    }> = [
      {
        name: "transport failure",
        response: async () => {
          throw new TypeError("Failed to fetch");
        },
        reason: "offline",
      },
      {
        name: "gateway failure",
        response: async () => json({ message: "down" }, 503),
        reason: "server",
      },
      {
        name: "request timeout",
        response: async () => json({ message: "timeout" }, 408),
        reason: "server",
      },
      {
        name: "rate limited",
        response: async () => json({ message: "too many" }, 429),
        reason: "rateLimited",
      },
      {
        name: "no session",
        response: async () => json({ message: "Unauthorized" }, 401),
        reason: "anonymous",
      },
      {
        name: "forbidden/disabled account",
        response: async () => json({ message: "Forbidden" }, 403),
        reason: "anonymous",
      },
    ];

    for (const entry of cases) {
      const client = new ApiClient({
        baseUrl: "/api/v1",
        fetchImpl: entry.response,
      });
      await expect(client.refreshSession()).resolves.toBeNull();
      expect(client.getRefreshFailure(), entry.name).toBe(entry.reason);
    }

    // A later successful refresh clears the previous failure.
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async () => json({ accessToken: "fresh", user }),
    });
    await expect(client.refreshSession()).resolves.toMatchObject({
      accessToken: "fresh",
    });
    expect(client.getRefreshFailure()).toBeNull();
  });

  it("does not misreport a boot refresh superseded by a newer session", async () => {
    const pending: { resolve?: (response: Response) => void } = {};
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          pending.resolve = resolve;
        }),
    });

    const boot = client.refreshSession();
    await vi.waitFor(() => expect(pending.resolve).toBeDefined());
    // A login that landed while the refresh was in flight owns the epoch.
    client.setAccessToken("login-token");
    pending.resolve?.(json({ message: "Unauthorized" }, 401));

    await expect(boot).resolves.toBeNull();
    expect(client.getAccessToken()).toBe("login-token");
    expect(client.getRefreshFailure()).toBeNull();
  });

  it("serializes a refresh before an account switch and keeps the new session", async () => {
    const pending: { resolve?: (response: Response) => void } = {};
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input) => {
        if (pathOf(input).endsWith("/auth/refresh")) {
          return new Promise<Response>((resolve) => {
            pending.resolve = resolve;
          });
        }
        return json({ accessToken: "b-token", user: { ...user, id: "u-2" } });
      },
    });

    const boot = client.refreshSession();
    const login = client.login("other@example.com", "password123");

    await vi.waitFor(() => expect(pending.resolve).toBeDefined());
    pending.resolve?.(json({ accessToken: "a-token", user }));
    await boot;
    await login;
    expect(client.getAccessToken()).toBe("b-token");
  });

  it("waits for an in-flight refresh before logging out", async () => {
    const pending: { resolve?: (response: Response) => void } = {};
    const events: string[] = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input) => {
        if (pathOf(input).endsWith("/auth/refresh")) {
          events.push("refresh:start");
          return new Promise<Response>((resolve) => {
            pending.resolve = resolve;
          });
        }
        if (pathOf(input).endsWith("/auth/logout")) {
          events.push("logout:start");
          return json({ status: "ok" });
        }
        return json(user);
      },
    });

    const refresh = client.refreshSession();
    const logout = client.logout();
    await vi.waitFor(() => expect(events).toEqual(["refresh:start"]));

    pending.resolve?.(json({ accessToken: "late-token", user }));
    await refresh;
    await logout;

    // Logout runs after the rotation, so the browser sends (and the server
    // revokes) the freshly rotated cookie rather than the stale one.
    expect(events).toEqual(["refresh:start", "logout:start"]);
    expect(client.getAccessToken()).toBeNull();
  });

  it("parses X-Board-Seq as a safe integer and tolerates a missing header", async () => {
    const snapshotWith = async (header?: string) => {
      const client = new ApiClient({
        baseUrl: "/api/v1",
        fetchImpl: async () =>
          new Response(JSON.stringify({ id: "board-1" }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ...(header === undefined ? {} : { "X-Board-Seq": header }),
            },
          }),
      });
      return client.getBoardSnapshot("board-1");
    };

    expect((await snapshotWith("42")).seq).toBe(42);
    expect((await snapshotWith()).seq).toBe(0);
    expect((await snapshotWith("12x")).seq).toBe(0);
    expect((await snapshotWith("9007199254740993")).seq).toBe(0);
  });

  it("uses the read-model routes and keeps the legacy full read explicit", async () => {
    const seen: Array<{ url: string; readModel: string | null }> = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(input),
          readModel: headers.get("X-Janosik-Read-Model"),
        });
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    await client.getBoardSummary("board-1", { limit: 25 });
    await client.listBoardCards("board-1", {
      columnId: "col-1",
      cursor: "opaque",
      limit: 10,
    });
    await client.getBoardCardDetail("board-1", "card-1");
    await client.getBoardCardDetails("board-1", ["card-1", "card-2"]);
    await client.getBoardSnapshot("board-1");

    expect(seen[0]).toEqual({
      url: "/api/v1/boards/board-1/summary?limit=25",
      readModel: "v1",
    });
    expect(seen[1].url).toBe(
      "/api/v1/boards/board-1/cards?columnId=col-1&cursor=opaque&limit=10",
    );
    expect(seen[2].url).toBe("/api/v1/boards/board-1/cards/card-1");
    expect(seen[3].url).toBe(
      "/api/v1/boards/board-1/cards?ids=card-1%2Ccard-2&detail=full",
    );
    expect(seen[4]).toEqual({
      url: "/api/v1/boards/board-1?projection=full",
      readModel: "full",
    });
  });

  it("reports a dead session once and clears the token", async () => {
    const onAuthLost = vi.fn();
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input) => {
        if (pathOf(input).endsWith("/auth/login")) {
          return json({ accessToken: "access-1", user });
        }
        return json({ message: "Unauthorized" }, 401);
      },
    });
    client.onAuthLost = onAuthLost;

    await client.login("admin@example.com", "password123");
    await expect(client.me()).rejects.toBeInstanceOf(ApiError);
    expect(onAuthLost).toHaveBeenCalledTimes(1);
    expect(client.getAccessToken()).toBeNull();
  });

  it("keeps a temporary refresh outage separate from an expired session", async () => {
    const lost = vi.fn();
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input) => {
        if (pathOf(input).endsWith("/auth/login"))
          return json({ accessToken: "access-1", user });
        if (pathOf(input).endsWith("/auth/refresh"))
          return json({ code: "rate_limited" }, 429);
        return json({}, 401);
      },
    });
    client.onAuthLost = lost;
    await client.login("admin@example.com", "password123");
    await expect(client.me()).rejects.toMatchObject({ status: 429 });
    expect(lost).not.toHaveBeenCalled();
  });

  it("turns a transport failure into an offline error", async () => {
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const error = await client.listBoards().catch((caught) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).offline).toBe(true);
    expect((error as ApiError).status).toBe(0);
  });

  it("exposes the conflict category and the rejected field", async () => {
    const conflict = new ApiError(409, {
      code: "version_conflict",
      conflict: "version",
      currentVersion: 3,
      retryable: false,
      requestId: "req-7",
    });
    expect(conflict.conflict).toBe("version");
    expect(conflict.code).toBe("version_conflict");
    expect(conflict.currentVersion).toBe(3);
    expect(conflict.retryable).toBe(false);
    expect(conflict.requestId).toBe("req-7");
    const rejected = new ApiError(400, { message: "bad", field: "action.at" });
    expect(rejected.field).toBe("action.at");
    expect(rejected.messageText).toBe("bad");
  });

  it("posts commands to the board endpoint with keepalive", async () => {
    const paths: string[] = [];
    let keepalive: boolean | undefined;
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input, init) => {
        paths.push(`${init?.method} ${pathOf(input)}`);
        keepalive = init?.keepalive;
        return json({ seq: 7, versions: { "card:c-1": 2 } });
      },
    });
    const response = await client.sendCommand("b-1", {
      commandId: "cd-1",
      action: { type: "DELETE_CARD", cardId: "c-1", at: 1 },
    });
    expect(response.seq).toBe(7);
    expect(paths).toEqual(["POST /api/v1/boards/b-1/commands"]);
    // A reload right after Enter must not kill the in-flight command: the
    // browser finishes it even after the page is gone.
    expect(keepalive).toBe(true);
  });

  it("starts an authenticated keepalive batch inside pagehide", async () => {
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        json({
          results: [
            { seq: 7, versions: {} },
            { seq: 8, versions: {} },
          ],
        }),
    );
    const client = new ApiClient({ baseUrl: "/api/v1", fetchImpl });
    client.setAccessToken("session");
    const commands: CommandRequest[] = [
      {
        commandId: "cd-1",
        action: { type: "DELETE_CARD", cardId: "c-1", at: 1 },
      },
      {
        commandId: "cd-2",
        action: { type: "DELETE_CARD", cardId: "c-2", at: 2 },
      },
    ];

    const pending = client.sendCommandsOnPageHide("b-1", commands);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [input, init] = fetchImpl.mock.calls[0];
    expect(pathOf(input)).toBe("/api/v1/boards/b-1/commands/batch");
    expect(init).toMatchObject({ method: "POST", keepalive: true });
    expect(headerOf(init, "Authorization")).toBe("Bearer session");
    expect(JSON.parse(String(init?.body))).toEqual({ commands });
    await expect(pending).resolves.toMatchObject({
      results: [{ seq: 7 }, { seq: 8 }],
    });
  });

  it("declines pagehide batches without a token or beyond server or keepalive limits", () => {
    const fetchImpl = vi.fn(async () => json({ results: [] }));
    const client = new ApiClient({ fetchImpl });
    const request: CommandRequest = {
      commandId: "cd-1",
      action: { type: "RENAME_COLUMN", columnId: "col", title: "Name", at: 1 },
    };

    expect(client.sendCommandsOnPageHide("b-1", [request])).toBeUndefined();
    client.setAccessToken("session");
    expect(client.sendCommandsOnPageHide("b-1", [])).toBeUndefined();
    expect(
      client.sendCommandsOnPageHide(
        "b-1",
        Array<CommandRequest>(COMMAND_BATCH_MAX + 1).fill(request),
      ),
    ).toBeUndefined();
    expect(
      client.sendCommandsOnPageHide("b-1", [
        {
          ...request,
          action: {
            type: "RENAME_COLUMN",
            columnId: "col",
            title: "📌".repeat(8192),
            at: 1,
          },
        },
      ]),
    ).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("talks to the comment and activity endpoints (TASK-37)", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input, init) => {
        calls.push({
          method: init?.method ?? "GET",
          url: `${pathOf(input)}${
            new URL(
              typeof input === "string" ? input : input.toString(),
              "http://api.test",
            ).search
          }`,
          body:
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as unknown)
              : undefined,
        });
        if ((init?.method ?? "GET") === "DELETE") {
          return json({ status: "ok" });
        }
        if ((init?.method ?? "GET") === "POST") {
          return json({
            id: "comment-1",
            cardId: "c-1",
            authorId: "u-1",
            text: "hi",
            createdAt: 1,
          });
        }
        return json({ items: [], nextCursor: null });
      },
    });

    await client.listComments("c-1", "50:abc", 20);
    await client.createComment("c-1", "hi", "idem-key");
    await client.deleteComment("comment-1");
    await client.updateComment("comment-1", "edited");
    await client.cardActivity("c-1", "at:c:7");
    expect(calls).toEqual([
      {
        method: "GET",
        url: "/api/v1/cards/c-1/comments?cursor=50%3Aabc&limit=20",
        body: undefined,
      },
      {
        method: "POST",
        url: "/api/v1/cards/c-1/comments",
        // TASK-99: the comment carries an idempotency key.
        body: { text: "hi", commandId: "idem-key" },
      },
      { method: "DELETE", url: "/api/v1/comments/comment-1", body: undefined },
      {
        method: "PATCH",
        url: "/api/v1/comments/comment-1",
        body: { text: "edited" },
      },
      {
        method: "GET",
        url: "/api/v1/cards/c-1/activity?cursor=at%3Ac%3A7",
        body: undefined,
      },
    ]);
  });

  it("replaces a key with a bodyless POST and never retries a lost reply", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("Connection lost"));
    const client = new ApiClient({ baseUrl: "/api/v1", fetchImpl });
    client.setAccessToken("session");
    await expect(client.replaceToken("a/b")).rejects.toMatchObject({
      status: 0,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("/api/v1/users/me/tokens/a%2Fb/replace");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeUndefined();
  });

  /** TASK-177.11: the PATCH body carries only the fields the author changed. */
  it("edits a comment's kind without resending an unchanged text", async () => {
    const bodies: unknown[] = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (_input, init) => {
        bodies.push(
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as unknown)
            : undefined,
        );
        return json({
          id: "comment-1",
          cardId: "c-1",
          authorId: "u-1",
          text: "kept",
          kind: "blocker",
          createdAt: 1,
        });
      },
    });
    client.setAccessToken("t");

    await client.updateComment("comment-1", undefined, "question");
    await client.updateComment("comment-1", "edited", "blocker");
    expect(bodies).toEqual([
      { kind: "question" },
      { text: "edited", kind: "blocker" },
    ]);
  });

  /** TASK-86: keepalive is dropped for a body over the browser's cap. */
  it("sends a large command without keepalive and not as offline", async () => {
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (_input, init) => {
        if (init?.keepalive === true) {
          throw new TypeError("keepalive request size exceeded");
        }
        return json({ seq: 1, versions: {} });
      },
    });
    client.setAccessToken("t");
    const big = {
      commandId: "c-1",
      action: {
        type: "ADD_CARD",
        boardId: "b",
        at: 1,
        newCardId: "x",
        columnId: "y",
        title: "A".repeat(40_000),
      },
    };

    await expect(client.sendCommand("b", big as never)).resolves.toEqual({
      seq: 1,
      versions: {},
    });
  });

  it("classifies a synchronous construction error as client-side, not offline", async () => {
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: () => {
        throw new TypeError("bad request");
      },
    });

    await expect(client.listBoards()).rejects.toMatchObject({
      status: 0,
      offline: false,
    });
  });

  /** TASK-85: a view-as tab never refreshes into the master session. */
  it("refuses to refresh while impersonating and ends view-as on 401", async () => {
    let refreshes = 0;
    const lost = vi.fn();
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input) => {
        if (pathOf(input).endsWith("/auth/refresh")) {
          refreshes += 1;
          return json({ accessToken: "master", user });
        }
        return json({ message: "Unauthorized" }, 401);
      },
    });
    client.onAuthLost = lost;
    client.setAccessToken("view-as");
    client.setImpersonating(true);

    await expect(client.me()).rejects.toBeInstanceOf(ApiError);
    expect(refreshes).toBe(0);
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

describe("ApiClient email-first registration", () => {
  it("uses anonymous requests and leaves an established session unchanged", async () => {
    const calls: { path: string; auth: string | null; body: unknown }[] = [];
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async (input, init) => {
        const path = pathOf(input);
        calls.push({
          path,
          auth: headerOf(init, "Authorization"),
          body: JSON.parse(String(init?.body)),
        });
        return path.endsWith("/confirm")
          ? json({ status: "verified" })
          : json({ status: "check_email" }, 202);
      },
    });
    client.setAccessToken("existing");
    const email = "person@example.com";
    const password = "example-password";
    await expect(client.register(email, password, "Person")).resolves.toEqual({
      status: "check_email",
    });
    await client.resendRegistration(email, password);
    await client.confirmRegistration(email, password, "001234");
    expect(client.getAccessToken()).toBe("existing");
    expect(calls).toEqual([
      {
        path: "/api/v1/auth/register",
        auth: null,
        body: { email, password, displayName: "Person" },
      },
      {
        path: "/api/v1/auth/registration/resend",
        auth: null,
        body: { email, password },
      },
      {
        path: "/api/v1/auth/registration/confirm",
        auth: null,
        body: { email, password, code: "001234" },
      },
    ]);
  });

  it("rejects unexpected acknowledgements without starting a session", async () => {
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async () => json({ status: "unexpected" }),
    });
    const credentials = ["person@example.com", "example-password"] as const;
    await expect(client.register(...credentials)).rejects.toBeInstanceOf(
      ApiError,
    );
    await expect(
      client.confirmRegistration(...credentials, "123456"),
    ).rejects.toBeInstanceOf(ApiError);
    expect(client.getAccessToken()).toBeNull();
  });
});

describe("ApiClient public configuration", () => {
  it.each(["email-first", "unknown"])(
    "recognizes only the email-first flow (%s)",
    async (registrationFlow) => {
      const client = new ApiClient({
        baseUrl: "/api/v1",
        fetchImpl: async () => json({ registrationFlow }),
      });
      expect((await client.authConfig()).registrationFlow).toBe(
        registrationFlow === "email-first" ? "email-first" : undefined,
      );
    },
  );

  it.each([
    [{}, null],
    [{ docsBaseUrl: null }, null],
    [{ docsBaseUrl: "http://example.org/" }, null],
    [{ docsBaseUrl: "https://example.org/help" }, "https://example.org/help/"],
  ] as const)("keeps flags and limits for %j", async (docs, docsBaseUrl) => {
    const flags = {
      allowPublicShares: false,
      allowRegistration: false,
      limits: { boards: 8, importBytes: 15000 },
    };
    const fetchImpl = vi.fn(async () => json({ ...flags, ...docs }));
    const client = new ApiClient({ baseUrl: "/api/v1", fetchImpl });
    expect(await client.authConfig()).toEqual({ ...flags, docsBaseUrl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/v1/auth/config",
      expect.any(Object),
    );
  });

  it("degrades to no links when the public configuration cannot be read", async () => {
    const client = new ApiClient({
      baseUrl: "/api/v1",
      fetchImpl: async () => json({}, 403),
    });
    expect(await client.authConfig()).toMatchObject({
      docsBaseUrl: null,
      allowRegistration: true,
      allowPublicShares: true,
    });
  });
});

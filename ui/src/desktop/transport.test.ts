import { afterEach, expect, it, vi } from "vitest";
import {
  LocalTransport,
  isTransportReady,
  subscribeToTransport,
} from "@/utils/transport-readiness";
import {
  bindSession,
  clientFetch,
  desktopMcpUrl,
  parseBootstrap,
} from "./transport";

const session = { port: 3848, accessToken: "a".repeat(43) } as const;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("preserves the import preview flag and rejects ambiguous imports locally", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("ok"));
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  try {
    const path = "/api/v1/boards/import";
    for (const flag of ["1", "true", "0", "false"]) {
      const url = `${path}?dryRun=${flag}`;
      await clientFetch(url, { method: "POST" });
      expect(request).toHaveBeenLastCalledWith(
        `http://127.0.0.1:3848${url}`,
        expect.objectContaining({ method: "POST" }),
      );
    }
    for (const query of ["dryrun=1", "dryRun=yes", "dryRun=1&dryRun=0", ""]) {
      await expect(
        clientFetch(`${path}?${query}`, { method: "POST" }),
      ).rejects.toThrow("Unavailable local route");
    }
    await expect(clientFetch(`${path}?dryRun=1`)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    close();
  }
});

it("allows only the local trash list and restore methods", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("ok"));
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  try {
    const board = "/api/v1/boards/board-1/deleted";
    const workspace = "/api/v1/boards/deleted";
    await clientFetch(board);
    await clientFetch(workspace);
    await clientFetch(`${board}/comments/old%20comment/restore`, {
      method: "POST",
    });
    await clientFetch(`${workspace}/old-board/restore`, { method: "POST" });
    await expect(
      clientFetch(`${board}/unknown/old/restore`, { method: "POST" }),
    ).rejects.toThrow();
    await expect(
      clientFetch(`${board}/comments/old%2Fcomment/restore`, {
        method: "POST",
      }),
    ).rejects.toThrow();
    await expect(
      clientFetch(`${workspace}/old-board/restore`),
    ).rejects.toThrow();
    await expect(clientFetch(`${board}?include=all`)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    close();
  }
});

it("refuses an untrusted bootstrap before starting a request", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  for (const invalid of [
    null,
    {},
    { ...session, port: 3850 },
    { ...session, port: "3848" },
    { ...session, accessToken: "\r\n" },
  ]) {
    expect(() => parseBootstrap(invalid)).toThrow();
  }
  await expect(clientFetch("/api/v1/boards")).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it("uses the bound port, ignores WAN state, and cancels in-flight reads at teardown", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("ok"));
  vi.stubGlobal("fetch", request);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const close = bindSession(session);
  try {
    await clientFetch("/api/v1/boards/b-1/summary?limit=20", {
      credentials: "include",
      redirect: "follow",
    });
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(
      "http://127.0.0.1:3848/api/v1/boards/b-1/summary?limit=20",
    );
    expect(init).toMatchObject({
      credentials: "omit",
      mode: "cors",
      redirect: "error",
      cache: "no-store",
    });
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer " + session.accessToken,
    );
    expect(init?.signal?.aborted).toBe(false);
    close();
    expect(init?.signal?.aborted).toBe(true);
    await expect(clientFetch("/api/v1/auth/me")).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
  } finally {
    close();
  }
});

it("posts commands to the bound board route while offline", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", request);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const close = bindSession(session);
  try {
    const url = "/api/v1/boards/board-1/commands";
    const body = JSON.stringify({
      commandId: "test",
      action: { type: "ADD_CARD" },
    });
    for (const path of [
      url + "/batch/extra",
      url + "/",
      url + "?other=1",
      "/api/v1/boards/b%2Fc/commands",
      "/api/v1/boards/b/cards",
    ]) {
      await expect(
        clientFetch(path, { method: "POST", body }),
      ).rejects.toThrow();
    }
    await expect(clientFetch(url)).rejects.toThrow();
    await clientFetch(url, { method: "POST", body });
    expect(request).toHaveBeenCalledOnce();
    const [target, init] = request.mock.calls[0];
    expect(target).toBe("http://127.0.0.1:3848" + url);
    expect(init).toMatchObject({
      method: "POST",
      body,
      credentials: "omit",
      redirect: "error",
    });
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer " + session.accessToken,
    );
  } finally {
    close();
  }
});

const board = "/api/v1/boards/board-1";
const card = board + "/cards/" + encodeURIComponent("план 17");

it("allows only scoped board events without presence and the owner's personal stream", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  const events = board + "/events";
  const personal = "/api/v1/users/me/events";
  const join = "?since=0&client=window_1-a&presence=0";
  try {
    for (const path of [
      events + join,
      events + "?since=9007199254740991&client=b&presence=0",
      personal,
    ]) {
      await clientFetch(path);
      await expect(clientFetch(path, { method: "POST" })).rejects.toThrow();
    }
    for (const path of [
      events,
      events + "?since=0&client=a",
      events + "?since=0&client=a&presence=1",
      events + "?since=-1&client=a&presence=0",
      events + "?since=9007199254740992&client=a&presence=0",
      events + "?since=0&client=%2F&presence=0",
      events + "?since=0&client=&presence=0",
      events + join + "&session=x",
      events + join + "&since=0",
      events + join + "&presence=0",
      "/api/v1/boards/a%2Fb/events" + join,
      board + "/commands?since=0",
      personal + "?",
      personal + "?token=x",
      "/api/v1/users/other/events",
    ])
      await expect(clientFetch(path)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    close();
  }
});

it.each([
  ["POST", "/api/v1/boards"],
  ["DELETE", board],
  ["GET", card + "/context"],
  ["PATCH", card],
  ["POST", card + "/move"],
  ["POST", board + "/commands/batch"],
  ["GET", board + "/cards/by-key/context"],
  ["POST", board + "/cards/by-key/move"],
])("allows only the exact local route for %s %s", async (method, path) => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  try {
    const body = method === "GET" ? undefined : "{}";
    for (const suffix of ["/", "?", "?x=1", "#fragment", "/../context"]) {
      await expect(
        clientFetch(path + suffix, { method, body }),
      ).rejects.toThrow();
    }
    await clientFetch(path, { method, body });
    expect(request).toHaveBeenCalledOnce();
    const [target, init] = request.mock.calls[0];
    expect(target).toBe("http://127.0.0.1:3848" + path);
    expect(init).toMatchObject({
      method,
      body,
      redirect: "error",
      credentials: "omit",
    });
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer " + session.accessToken,
    );
  } finally {
    close();
  }
});

it("rejects mismatched methods, unsafe IDs and unsupported intent routes before fetch", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  try {
    for (const [method, path] of [
      ["GET", board + "/commands/batch"],
      ["PATCH", board + "/commands/batch"],
      ["DELETE", "/api/v1/boards/ready"],
      ["DELETE", "/api/v1/boards/search"],
      ["DELETE", "/api/v1/boards/b%2Fc"],
      ["POST", board],
      ["POST", "/api/v1/boards/b%2Fc/commands/batch"],
      ["GET", card + "/move"],
      ["POST", card + "/context"],
      ["PATCH", card + "/move"],
      ["PATCH", card + "/context"],
      ["PATCH", board + "/cards"],
      ["PATCH", board + "/epics/x"],
      ["GET", board + "/epics/x/context"],
      ["POST", board + "/epics/x/move"],
      ["GET", card + "/claim"],
      ["POST", card + "/claim?unexpected=1"],
      ["GET", board + "/cards/a%2Fb/context"],
      ["PATCH", board + "/cards/%FF"],
      ["PATCH", board + "/cards/a%00b"],
      ["GET", board + "/cards/%61/context"],
      ["POST", board + "/cards/a%5Cb/move"],
      ["POST", board + "/cards/a/%2e%2e/b/move"],
      ["PATCH", board + "/cards/" + "a".repeat(129)],
    ]) {
      await expect(clientFetch(path, { method })).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("blocks server-only and external paths at the final network boundary", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  try {
    for (const input of [
      "/api/v1/auth/login",
      "/api/v1/auth/refresh",
      "/api/v1/admin",
      "/api/v1/boards/test/members",
      "/api/v1/boards/test/presence",
      "/api/v1/boards/test/invitations",
      "/api/v1/browser-diagnostics",
      "http://127.0.0.1:3847/api/v1/boards",
      "https://example.invalid/api/v1/boards",
      "//example.invalid/api/v1/boards",
      "/api/v1/auth/../boards",
      "/api/v1/boards/a%2Fmembers",
      "/api/v1/boards/b/cards/id%2Fcomments",
      "/api/v1/boards/b/cards/id%5Ccomments",
      "/api/v1/boards/b/cards/id/comments",
      "/api/v1/boards/b/cards/%FF",
      "/api/v1/boards/b/epics/x%2Fy",
      "/api/v1/boards/b/epics/x/report",
      "/api/v1/boards/b/cards/by-key/ABC-123%2Fdetail",
      "/api/v1/boards/b/cards/by-key/ABC-123/comments",
    ])
      await expect(clientFetch(input)).rejects.toThrow();
    await expect(
      clientFetch("/api/v1/boards", { method: "DELETE" }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it.each(["cards", "epics"])(
  "reads one URL-encoded id from %s on the active port",
  async (resource) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", request);
    const close = bindSession(session);
    try {
      const path =
        `/api/v1/boards/board-1/${resource}/` + encodeURIComponent("план 14");
      await clientFetch(path);
      await expect(clientFetch(path, { method: "POST" })).rejects.toThrow();
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0][0]).toBe("http://127.0.0.1:3848" + path);
    } finally {
      close();
    }
  },
);

it.each(["boards", "cards"])(
  "admits only history reads with bounded page parameters for %s",
  async (scope) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", request);
    const close = bindSession(session);
    try {
      const path = `/api/v1/${scope}/${encodeURIComponent("план 19")}/activity`;
      for (const suffix of [
        "",
        "?limit=1",
        "?cursor=123%3Ac%3A523&limit=100",
        "?cursor=123%3Aa%3Ak83gb",
        "?cursor=8:a:x:7",
        "?cursor=" + encodeURIComponent("8:a:план №3:🗓"),
      ])
        await clientFetch(path + suffix);
      for (const method of ["POST", "PATCH", "DELETE"])
        await expect(clientFetch(path, { method })).rejects.toThrow();
      for (const target of [
        path + "/extra",
        path + "?limit=0",
        path + "?limit=101",
        path + "?limit=50&limit=1",
        path + "?cursor=123:c:1&cursor=123:c:2",
        path + "?cursor=123:a:bad%2Fid",
        path + "?cursor=123:a:bad%5Cid",
        path + "?cursor=123:a:bad%0Aid",
        path + "?cursor=123:a:bad%C2%80id",
        path + "?cursor=123:a:",
        path + "?cursor=123:a:" + encodeURIComponent("📂".repeat(65)),
        path + "?boardId=other",
        "/api/v1/cards/a%5Cb/activity",
        "/api/v1/cards/a%2Fb/activity",
        "/api/v1/cards/x/comments/activity",
        "/api/v1/cards/x/attachments/activity",
        "/api/v1/boards/a%2Fb/activity",
        board + "/cards/x/activity",
      ])
        await expect(clientFetch(target)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(6);
    } finally {
      close();
    }
  },
);

it("limits attachment reads, uploads and deletion to the local API contract", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("ok"));
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  const files = "/api/v1/cards/x/attachments";
  const file = "/api/v1/attachments/att-1";
  try {
    for (const [method, path] of [
      ["GET", files + "?inline=1"],
      ["GET", files + "?detached=1&detached=1"],
      ["POST", files + "?detached=1"],
      ["POST", files + "?inline=1&description=1"],
      ["POST", files + "?description=0"],
      ["POST", files + "?"],
      ["DELETE", files],
      ["POST", "/api/v1/cards/a%2Fb/attachments"],
      ["GET", "/api/v1/attachments/a%5Cb/content"],
      ["GET", "/api/v1/attachments/a.mp4/content"],
      ["GET", "/api/v1/attachments/" + "a".repeat(129) + "/thumbnail"],
      ["GET", file + "/poster"],
      ["GET", file + "/thumbnail?path=x"],
      ["DELETE", file + "/content"],
      ["GET", file + "/content/extra"],
      ["DELETE", file + "?force=true"],
      ["DELETE", file + "?unused=0"],
      ["DELETE", file + "?unused=1&force=1"],
      ["DELETE", file + "?unused=1&unused=1"],
      ["GET", file + "/content?unused=1"],
    ])
      await expect(clientFetch(path, { method })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    for (const [method, path] of [
      ["GET", files],
      ["GET", files + "?detached=1"],
      ["POST", files],
      ["POST", files + "?inline=1"],
      ["POST", files + "?description=1"],
      ["GET", file + "/content"],
      ["GET", file + "/thumbnail"],
      ["DELETE", file],
      ["DELETE", file + "?unused=1"],
    ])
      await clientFetch(path, { method });
    expect(request).toHaveBeenCalledTimes(9);
  } finally {
    close();
  }
});

it("routes only comment, revision and inbox methods with their own filters", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  const comments = "/api/v1/cards/c%3A1/comments";
  const comment = "/api/v1/comments/q-1";
  const inbox = "/api/v1/users/me/notifications";
  try {
    const accepted = [
      ["GET", comments + "?cursor=42%3Aq-1&limit=50&kind=question"],
      ["POST", comments],
      ["PATCH", comment],
      ["DELETE", comment],
      ["GET", comment + "/revisions?limit=20&cursor=eyJjIjoidCJ9"],
      ["GET", comments + "/q-1/revisions?limit=20"],
      ["GET", inbox + "?limit=1"],
      ["GET", inbox + "?cursor=10%3Ax&category=mentions&unreadOnly=true"],
      ["POST", inbox + "/n/read"],
      ["POST", inbox + "/n/unread"],
      ["POST", inbox + "/read-all"],
    ];
    for (const [method, target] of accepted)
      await clientFetch(target, { method });
    for (const [method, target] of [
      ["GET", comments + "?kind=personal"],
      ["GET", comments + "?kind=note&kind=note"],
      ["GET", comments + "?cursor=bad"],
      ["GET", comments + "?category=system"],
      ["GET", comments + "/a%2Fb/revisions"],
      ["GET", comment + "/revisions?cursor=42:q"],
      ["GET", comment + "/revisions?kind=note"],
      ["GET", comment],
      ["PATCH", comment + "?kind=note"],
      ["DELETE", comment + "/revisions"],
      ["DELETE", "/api/v1/comments/%0A"],
      ["POST", comments + "?limit=1"],
      ["POST", comments + "/n/revisions"],
      ["POST", inbox + "/read-all?category=all"],
      ["POST", inbox + "/n%5Cn/read"],
      ["GET", inbox + "/n/unread"],
      ["GET", inbox + "?category=private"],
      ["GET", inbox + "?unreadOnly=2"],
      ["GET", inbox + "?cursor=10:bad%2Fid"],
      ["GET", inbox + "?limit=0"],
      ["GET", "/api/v1/invitations"],
      ["GET", "/api/v1/users/me/notification-settings"],
    ])
      await expect(clientFetch(target, { method })).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(accepted.length);
  } finally {
    close();
  }
});

it("limits issue-key lookup to a local read", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", request);
  const close = bindSession(session);
  try {
    const path = "/api/v1/boards/b/cards/by-key/JAN-013";
    await clientFetch(path);
    await expect(clientFetch(path, { method: "POST" })).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toBe("http://127.0.0.1:3848" + path);
  } finally {
    close();
  }
});

it("does not reconnect to a different address or send a stale token on error", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new TypeError("disconnected"));
  vi.stubGlobal("fetch", request);
  const old = bindSession(session);
  const current = bindSession({ port: 3849, accessToken: "b".repeat(43) });
  try {
    old();
    await expect(clientFetch("/api/v1/boards")).rejects.toThrow("disconnected");
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:3849/api/v1/boards");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer " + "b".repeat(43),
    );
  } finally {
    current();
  }
});

it("releases local subscriptions across ten window lifecycles", () => {
  const profile = new LocalTransport();
  const update = vi.fn();
  for (let i = 0; i < 10; i++) {
    const release = subscribeToTransport(update, profile);
    profile.setReady(true);
    expect(isTransportReady(profile)).toBe(true);
    window.dispatchEvent(new Event("offline"));
    release();
    profile.setReady(false);
  }
  expect(update).toHaveBeenCalledTimes(10);
});

it("shares only the active loopback MCP URL and clears it on unbind", () => {
  expect(desktopMcpUrl()).toBeNull();
  const closeFirst = bindSession(session);
  expect(desktopMcpUrl()).toBe("http://127.0.0.1:3848/mcp");
  const closeSecond = bindSession({ ...session, port: 3849 });
  closeFirst();
  expect(desktopMcpUrl()).toBe("http://127.0.0.1:3849/mcp");
  closeSecond();
  expect(desktopMcpUrl()).toBeNull();
});

it("limits owner key management to supported methods with no query or cross-client credential", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", send);
  const close = bindSession(session);
  const root = "/api/v1/users/me/tokens";
  const active = root + "/key_1-2";
  try {
    for (const [method, path] of [
      ["GET", root],
      ["POST", root],
      ["DELETE", active],
      ["PATCH", active],
      ["POST", active + "/replace"],
      ["POST", active + "/pause"],
      ["POST", active + "/resume"],
      ["POST", "/api/v1/agents/pause-all"],
      ["POST", "/api/v1/agents/resume-all"],
    ]) {
      await clientFetch(path, {
        method,
        headers: { Authorization: "Bearer agent" },
        cache: "force-cache",
      });
      const [url, init] = send.mock.calls.at(-1)!;
      expect(url).toBe("http://127.0.0.1:3848" + path);
      expect(init?.cache).toBe("no-store");
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer " + session.accessToken,
      );
      await expect(
        clientFetch(path + "?token=hidden", { method }),
      ).rejects.toThrow();
    }
    send.mockClear();
    for (const [method, path] of [
      ["POST", "/mcp"],
      ["POST", "/api/v1/mcp"],
      ["GET", active],
      ["GET", active + "/replace"],
      ["DELETE", root],
      ["POST", active],
      ["DELETE", active + "/permanent"],
      ["POST", root + "/a%2Fb/pause"],
      ["PATCH", root + "/" + "a".repeat(129)],
      ["GET", "/api/v1/agents/pause-all"],
      ["GET", "/api/v1/boards/board/members"],
      ["DELETE", active + "?"],
    ])
      await expect(clientFetch(path, { method })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

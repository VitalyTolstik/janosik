import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reports expired and evicted incidents while delivering retained occurrence times", async () => {
  vi.stubEnv("PROD", true);
  let now = Date.UTC(2026, 11, 11);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let online = false;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  const post = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(null, { status: 204 }),
  );
  vi.stubGlobal("fetch", post);
  const storageKey = "janosik-browser-diagnostics";
  sessionStorage.setItem(
    storageKey,
    JSON.stringify([
      {
        requestId: "web_00000000-0000-4000-8000-000000000001",
        event: "browser.network",
        release: "0.3.0",
        queuedAt: now - 86_400_001,
      },
    ]),
  );
  const { recordBrowserIncident } = await import("./browser-diagnostics");

  window.history.replaceState({}, "", "/board/private?card=secret");
  const firstTime = now;
  const ids = Array.from({ length: 17 }, () => {
    const code = recordBrowserIncident("browser.network");
    now += 11_000;
    return code;
  });
  expect(post).not.toHaveBeenCalled();
  window.history.replaceState({}, "", "/");
  online = true;
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(17));
  const sent = post.mock.calls.map(([, request]) =>
    JSON.parse(String(request.body)),
  );
  expect(JSON.stringify(sent)).not.toMatch(/secret|private/);
  expect(sent[0]).toMatchObject({ event: "journal.dropped", dropped: 2 });
  expect(sent[1]).toMatchObject({
    requestId: ids[1],
    section: "board",
    occurredAt: firstTime + 11_000,
  });
  await vi.waitFor(() => expect(sessionStorage.getItem(storageKey)).toBeNull());
});

it("shares an incident across boundaries for the same error and separates independent crashes", async () => {
  vi.resetModules();
  vi.stubEnv("PROD", true);
  vi.stubEnv("BASE_URL", "/app/");
  let online = false;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  const post = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(null, { status: 204 }),
  );
  vi.stubGlobal("fetch", post);
  const { recordBrowserIncident } = await import("./browser-diagnostics");
  window.history.replaceState({}, "", "/app/s/secret-token");
  const cardError = new Error("card");
  const attachmentError = new Error("attachment");
  const card = recordBrowserIncident("browser.react", { cause: cardError });
  const attachment = recordBrowserIncident("browser.react", {
    cause: attachmentError,
  });
  const primitive = recordBrowserIncident("browser.react", {
    cause: "unexpected",
    deduplicate: false,
  });
  window.history.replaceState({}, "", "/");
  expect(card).toMatch(/^web_/);
  expect(attachment).toMatch(/^web_/);
  expect(attachment).not.toBe(card);
  expect(primitive).toMatch(/^web_/);
  expect(primitive).not.toBe(attachment);
  expect(recordBrowserIncident("browser.react", { cause: cardError })).toBe(
    card,
  );
  online = true;
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(3));
  expect(JSON.parse(String(post.mock.calls[0][1].body)).section).toBe("share");
  expect(JSON.stringify(post.mock.calls)).not.toContain("secret-token");
  expect(
    post.mock.calls.map(
      ([, request]) => JSON.parse(String(request.body)).requestId,
    ),
  ).toEqual([card, attachment, primitive]);
  await vi.waitFor(() =>
    expect(sessionStorage.getItem("janosik-browser-diagnostics")).toBeNull(),
  );
});

it("keeps auth failures on root and profile links separate from a real profile update through offline delivery", async () => {
  vi.resetModules();
  vi.stubEnv("PROD", true);
  vi.stubEnv("BASE_URL", "/app/");
  let online = false;
  let now = Date.UTC(2026, 11, 12);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  const post = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(null, { status: 204 }),
  );
  vi.stubGlobal("fetch", post);
  const { ApiClient } = await import("@/api/client");
  const client = new ApiClient({
    fetchImpl: async () => {
      throw new TypeError("private-message");
    },
  });
  const login = () => client.login("private@example.com", "private-password");
  const profile = "/app/board/private-board?account=profile&card=private-card";
  const actions = [
    ["/", login],
    ["/app/", login],
    [
      "/app/?mode=register",
      () => client.register("private@example.com", "private-password"),
    ],
    [profile, login],
    [profile, () => client.requestPasswordReset("private@example.com")],
    [
      profile,
      () =>
        client.confirmPasswordReset(
          "private@example.com",
          "private-code",
          "private-password",
        ),
    ],
  ] as const;
  for (const [url, submit] of actions) {
    window.history.replaceState({}, "", url);
    await expect(submit()).rejects.toMatchObject({ offline: true });
    now += 11_000;
  }
  client.setAccessToken("private-token");
  await expect(
    client.updateProfile({ displayName: "private-name" }),
  ).rejects.toMatchObject({ offline: true });
  const queued = sessionStorage.getItem("janosik-browser-diagnostics");
  expect(queued).not.toMatch(/private|mode=|profile/);
  expect(post).not.toHaveBeenCalled();

  window.history.replaceState({}, "", "/app/s/private-link");
  online = true;
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() =>
    expect(post).toHaveBeenCalledTimes(actions.length + 1),
  );
  const sent = post.mock.calls.map(([, request]) =>
    JSON.parse(String(request.body)),
  );
  expect(sent.map((event) => event.section)).toEqual([
    ...actions.map(() => "auth"),
    "account",
  ]);
  expect(sent.every((event) => event.event === "browser.network")).toBe(true);
  expect(JSON.stringify(sent)).not.toMatch(/private|mode=|profile/);
  await vi.waitFor(() =>
    expect(sessionStorage.getItem("janosik-browser-diagnostics")).toBeNull(),
  );
  window.history.replaceState({}, "", "/");
});

it("reports uncaught runtime failures once per burst without exposing thrown data or duplicating React", async () => {
  vi.resetModules();
  vi.stubEnv("PROD", true);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const { installGlobalDiagnostics, recordBrowserIncident } =
    await import("./browser-diagnostics");
  const target = new EventTarget() as Window;
  const dispose = installGlobalDiagnostics(target);
  const caught = new Error("private-react");
  const fail = (error: unknown) =>
    target.dispatchEvent(
      new ErrorEvent("error", {
        error,
        message: "private-message",
        filename: "https://private-url",
        cancelable: true,
      }),
    );
  expect(fail(caught)).toBe(true);
  recordBrowserIncident("browser.react", { cause: caught });
  target.dispatchEvent(new Event("error"));
  const rejection = (reason: unknown) =>
    target.dispatchEvent(
      Object.assign(new Event("unhandledrejection", { cancelable: true }), {
        reason,
      }),
    );
  const cause = new Error("private-error");
  fail(cause);
  fail(new Error("private-other"));
  rejection(cause);
  await Promise.resolve();
  const events = () =>
    JSON.parse(sessionStorage.getItem("janosik-browser-diagnostics")!)
      .incidents;
  expect(events().map((i: { event: string }) => i.event)).toEqual([
    "browser.react",
    "browser.javascript",
  ]);
  expect(
    rejection(
      new Proxy(
        { secret: "private-reason" },
        {
          get() {
            throw new Error("never read");
          },
        },
      ),
    ),
  ).toBe(true);
  rejection("private-string");
  await Promise.resolve();
  expect(events()).toHaveLength(3);
  expect(events()[2].event).toBe("browser.unhandled_rejection");
  expect(JSON.stringify(events())).not.toContain("private");
  dispose();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11_000);
  fail(new Error());
  rejection("private");
  await Promise.resolve();
  expect(events()).toHaveLength(3);
});

it("freezes the document asset stamp at startup and rejects malformed build tags", async () => {
  const tag = document.createElement("meta");
  tag.name = "janosik-build";
  tag.content = "janosik-bce12004";
  document.head.appendChild(tag);
  try {
    vi.resetModules();
    const app = await import("./browser-diagnostics");
    tag.content = "janosik-secret-url";
    expect(app.clientRelease).toMatch(/-janosik-bce12004$/);
    vi.resetModules();
    const older = await import("./browser-diagnostics");
    expect(older.clientRelease).toMatch(/^\d+\.\d+\.\d+$/);
  } finally {
    tag.remove();
  }
});

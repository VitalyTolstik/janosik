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

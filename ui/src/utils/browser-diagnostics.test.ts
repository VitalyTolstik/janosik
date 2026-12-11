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

  const firstTime = now;
  const ids = Array.from({ length: 17 }, () => {
    const code = recordBrowserIncident("browser.network");
    now += 11_000;
    return code;
  });
  expect(post).not.toHaveBeenCalled();
  online = true;
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(17));
  const sent = post.mock.calls.map(([, request]) =>
    JSON.parse(String(request.body)),
  );
  expect(sent[0]).toMatchObject({ event: "journal.dropped", dropped: 2 });
  expect(sent[1]).toMatchObject({
    requestId: ids[1],
    occurredAt: firstTime + 11_000,
  });
  await vi.waitFor(() => expect(sessionStorage.getItem(storageKey)).toBeNull());
});

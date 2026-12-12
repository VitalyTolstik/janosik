import { afterEach, expect, it, vi } from "vitest";
import { JournalTransport } from "./log-journal";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retries a loss report after an outage without waiting for another event", async () => {
  vi.useFakeTimers();
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("connection refused"))
    .mockRejectedValueOnce(new Error("response lost after commit"))
    .mockResolvedValueOnce(new Response("{}"));
  vi.stubGlobal("fetch", send);
  const logger = new JournalTransport(
    new URL("http://log.test/records"),
    "mcp",
  );

  logger.push({ level: "warn", event: "tool_call", requestId: "failed" });
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(send).toHaveBeenCalledTimes(3);
  const first = send.mock.calls[1][1]?.body;
  expect(first).toBe(send.mock.calls[2][1]?.body);
  expect(JSON.parse(String(first))).toEqual([
    {
      source: "mcp",
      level: "warn",
      event: "journal.dropped",
      dropped: 1,
      lossId: expect.any(String),
    },
  ]);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(send).toHaveBeenCalledTimes(3);
  await logger.flush();
});

it("splits by encoded byte size and isolates an oversized record", async () => {
  const bodies: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
    bodies.push(String(options.body));
    return new Response("{}");
  });
  const transport = new JournalTransport(
    new URL("http://log.test/records"),
    "api",
  );
  const ids = Array.from({ length: 64 }, (_, i) => String(i));
  transport.push({ event: "x".repeat(25000), level: "warn" });
  for (const requestId of ids)
    transport.push({
      event: "cards.get",
      requestId,
      level: "warn",
      status: 404,
      code: "not_found",
      owner: "a".repeat(64),
      commandId: "a".repeat(64),
      context: {
        boardId: "c".repeat(25),
        actor: "agent",
        cardLookup: { reason: "key_as_id", key: "JC-129" },
      },
      runId: "c".repeat(25),
      upstreamRequestId: "ю".repeat(220),
    });
  await transport.flush();
  expect(bodies.length).toBeGreaterThan(2);
  for (const body of bodies) {
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(
      24 * 1024,
    );
    expect(JSON.parse(body).length).toBeLessThanOrEqual(32);
  }
  const rows = bodies.flatMap((body) => JSON.parse(body));
  expect(
    rows.filter((row) => row.requestId).map((row) => row.requestId),
  ).toEqual(ids);
  expect(
    rows
      .filter((row) => row.event === "journal.dropped")
      .map((row) => row.dropped),
  ).toEqual([1]);
});

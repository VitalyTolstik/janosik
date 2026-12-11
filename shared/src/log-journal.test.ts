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

import { afterEach, expect, it, vi } from "vitest";
import { journalAcknowledgement, JournalTransport } from "./log-journal";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retries the same queue item after an outage without waiting for another event", async () => {
  vi.useFakeTimers();
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("connection refused"))
    .mockRejectedValueOnce(new Error("response lost after commit"))
    .mockResolvedValueOnce(Response.json({ accepted: 1 }));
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
  expect(first).toBe(send.mock.calls[0][1]?.body);
  expect(first).toBe(send.mock.calls[2][1]?.body);
  expect(JSON.parse(String(first))).toEqual([
    {
      source: "mcp",
      level: "warn",
      event: "tool_call",
      requestId: "failed",
      transportId: expect.any(String),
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
    return Response.json({ accepted: JSON.parse(String(options.body)).length });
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

it.each([{ accepted: 1 }, { accepted: 1, rejectedIndices: [1] }])(
  "counts a definitive partial refusal once, independent of transport drops (%j)",
  async (receipt) => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(receipt));
    vi.stubGlobal("fetch", send);
    const notify = vi.fn();
    const logger = new JournalTransport(
      new URL("http://log.test/records"),
      "mcp",
      undefined,
      notify,
    );
    for (const event of ["ok", "rejected"])
      logger.push({ event, level: "info" });
    await logger.flush();
    expect(logger.rejected).toBe(1);
    expect(notify).toHaveBeenCalledWith(1);
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it("retains a bounded queue and retries a lost loss-report receipt without changing its ID", async () => {
  vi.useFakeTimers();
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(Error("lost"))
    .mockImplementation(async (_target, init) =>
      Response.json({ accepted: JSON.parse(String(init?.body)).length }),
    );
  vi.stubGlobal("fetch", send);
  const logger = new JournalTransport(
    new URL("http://log.test/records"),
    "mcp",
  );
  for (let i = 0; i < 257; i++)
    logger.push({ event: "tool_call", level: "info", requestId: String(i) });
  await vi.advanceTimersByTimeAsync(5000);
  await logger.flush();
  expect(send.mock.calls[0][1]?.body).toBe(send.mock.calls[1][1]?.body);
  const all = send.mock.calls
    .slice(1)
    .flatMap(([, init]) => JSON.parse(String(init?.body)));
  expect(all[0]).toMatchObject({
    event: "journal.dropped",
    lossId: expect.any(String),
    dropped: 1,
  });
  expect(all).toHaveLength(257);
  expect(new Set(all.slice(1).map((row) => row.transportId)).size).toBe(256);
  expect(logger.rejected).toBe(0);
});

it("checks receipt cardinality and rejects malformed or contradictory positions", () => {
  expect(journalAcknowledgement({ accepted: 0 }, 2).rejected).toEqual([0, 1]);
  expect(journalAcknowledgement({ accepted: 2 }, 2).rejected).toEqual([]);
  for (const receipt of [
    {},
    null,
    { accepted: -1 },
    { accepted: 1.5 },
    { accepted: 3 },
    { accepted: 1, rejectedIndices: [2] },
    { accepted: 0, rejectedIndices: [1, 1] },
    { accepted: 2, rejectedIndices: [0] },
  ]) {
    expect(() => journalAcknowledgement(receipt, 2)).toThrow();
  }
});

it("retries an unparseable response without acknowledging the batch", async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ accepted: 1 }));
  vi.stubGlobal("fetch", fetch);
  const transport = new JournalTransport(
    new URL("http://log.test/records"),
    "mcp",
  );
  transport.push({ level: "info", event: "tool_call" });
  await vi.advanceTimersByTimeAsync(5000);
  await transport.flush();
  expect(fetch.mock.calls[0][1]?.body).toBe(fetch.mock.calls[1][1]?.body);
  expect(transport.rejected).toBe(0);
});

it("a refused overflow report cannot strand healthy entries", async () => {
  const logger = new JournalTransport(
    new URL("http://log.test/records"),
    "mcp",
  );
  const delivered: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const rows = JSON.parse(String(init.body));
    if (rows[0].event === "journal.dropped")
      return Response.json({ accepted: 0, rejectedIndices: [0] });
    for (const row of rows) delivered.push(row.event);
    return Response.json({ accepted: rows.length });
  });
  logger.push({ event: "x".repeat(30000), level: "info" });
  logger.push({ event: "after", level: "info" });
  await logger.flush();
  expect(delivered).toEqual(["after"]);
  expect(logger.rejected).toBe(1);
});

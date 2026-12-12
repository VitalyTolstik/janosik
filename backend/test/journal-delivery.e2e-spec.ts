import { randomUUID } from "node:crypto";
import { JournalDelivery } from "@/common/journal-delivery";
import { JournalCheckpoint } from "@/common/journal-checkpoint";
import { PrismaService } from "@/common/prisma/prisma.service";
import { collector } from "../../scripts/ci/journal-contract";
import { wipeAll } from "./support/wipe";

describe("Journal outbox acknowledgements", () => {
  const db = new PrismaService();
  let sink: Awaited<ReturnType<typeof collector>>;
  const registry = () =>
    db.journalRegistry.findUniqueOrThrow({ where: { id: 1 } });
  beforeAll(async () => {
    await wipeAll(db);
    sink = await collector();
    process.env.JANOSIK_JOURNAL_WRITE_TOKEN_FILE = sink.files.write;
    process.env.JANOSIK_JOURNAL_READ_TOKEN_FILE = sink.files.read;
  });
  afterAll(async () => {
    delete process.env.JANOSIK_JOURNAL_WRITE_TOKEN_FILE;
    delete process.env.JANOSIK_JOURNAL_READ_TOKEN_FILE;
    await sink?.stop();
    await db.$disconnect();
  });
  afterEach(() => jest.restoreAllMocks());
  const worker = () => {
    const delivery = new JournalDelivery(db);
    Object.defineProperty(delivery, "endpoint", {
      value: new URL("/records", sink.url),
    });
    return delivery;
  };
  const enqueue = async (event: string) => {
    const id = randomUUID();
    await db.journalAttempt.create({
      data: {
        attempt: id,
        requestId: id,
        event: "boards.get",
        delivery: "pending",
        queued: {
          create: {
            record: {
              event,
              source: "api",
              level: "info",
              requestId: id,
              eventId: id,
            },
          },
        },
      },
    });
    return id;
  };
  const status = async (id: string) =>
    (await db.journalAttempt.findUniqueOrThrow({ where: { attempt: id } }))
      .delivery;
  it("releases accepted UUIDs and isolates one rejection after a lost response and restart", async () => {
    const before = await registry();
    const first = await enqueue("boards.get");
    const bad = await enqueue("bad event");
    const last = await enqueue("boards.get");
    const request = globalThis.fetch;
    const spy = jest
      .spyOn(global, "fetch")
      .mockImplementationOnce(async (input, init) => {
        const response = await request(input, init);
        await response.text();
        throw Error("Lost receipt");
      });
    let job = worker();
    await job.drain();
    await job.stop();
    expect((await registry()).queued).toBe(3);
    expect(await status(first)).toBe("pending");
    await db.journalDelivery.updateMany({ data: { due: new Date(0) } });
    job = worker();
    await job.drain();
    await job.stop();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await registry()).toMatchObject({
      queued: 0,
      rejected: before.rejected + 1n,
    });
    expect(await status(first)).toBe("sent");
    expect(await status(last)).toBe("sent");
    expect(await status(bad)).toBe("failed");
    expect(await sink.records(first)).toHaveLength(1);
    expect(await sink.records(last)).toHaveLength(1);
    expect(await sink.records(bad)).toHaveLength(0);
    const page = (await (
      await request(sink.url + "/records", { headers: sink.headers("read") })
    ).json()) as { rejected: number };
    expect(page.rejected).toBe(1);
    await db.journalRegistry.update({
      where: { id: 1 },
      data: { rejected: before.rejected },
    });
  });

  it("isolates old count-only partial acknowledgements and still delivers the next job", async () => {
    const before = await registry();
    const good = await enqueue("boards.get");
    const bad = await enqueue("invalid event");
    const request = globalThis.fetch;
    const spy = jest
      .spyOn(global, "fetch")
      .mockImplementationOnce(async (input, init) => {
        const result = (await (await request(input, init)).json()) as {
          accepted: number;
        };
        return Response.json({ accepted: result.accepted });
      });
    const job = worker();
    await job.drain();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await status(good)).toBe("sent");
    expect(await status(bad)).toBe("failed");
    const next = await enqueue("boards.get");
    await job.drain();
    await job.stop();
    expect(await status(next)).toBe("sent");
    expect(await sink.records(good)).toHaveLength(1);
    expect(await registry()).toMatchObject({
      queued: 0,
      rejected: before.rejected + 1n,
    });
    await db.journalRegistry.update({
      where: { id: 1 },
      data: { rejected: before.rejected },
    });
  });

  it("replays a mismatched checkpoint without duplicating a browser incident or a prior legacy index entry", async () => {
    const before = await registry();
    const requestId = "web_" + randomUUID();
    const legacy = "web_" + randomUUID();
    await db.journalAttempt.create({
      data: {
        attempt: randomUUID(),
        requestId: legacy,
        event: "browser.chunk",
        source: "browser",
      },
    });
    const post = () =>
      fetch(sink.url + "/records", {
        method: "POST",
        headers: sink.headers("write"),
        body: JSON.stringify(
          [requestId, legacy].map((id) => ({
            source: "browser",
            requestId: id,
            event: "browser.chunk",
            level: "warn",
          })),
        ),
      });
    const sync = new JournalCheckpoint(db, new URL(sink.url));
    try {
      expect((await post()).status).toBe(200);
      await db.journalRegistry.update({
        where: { id: 1 },
        data: { checkpoint: "0:0:0", gap: false },
      });
      await sync.advance();
      const checkpoint = await registry();
      expect(checkpoint.gap).toBe(false);
      expect(checkpoint.checkpoint).toMatch(/:[\w-]{22}$/);
      await db.journalRegistry.update({
        where: { id: 1 },
        data: {
          checkpoint: checkpoint.checkpoint.replace(
            /[\w-]{22}$/,
            "x".repeat(22),
          ),
        },
      });
      await sync.advance();
      expect((await registry()).gap).toBe(true);
      for (const id of [requestId, legacy])
        expect(
          await db.journalAttempt.count({
            where: { requestId: id, source: "browser" },
          }),
        ).toBe(1);
    } finally {
      await sync.stop();
      await db.journalRegistry.update({
        where: { id: 1 },
        data: { checkpoint: before.checkpoint, gap: before.gap },
      });
    }
  });
});

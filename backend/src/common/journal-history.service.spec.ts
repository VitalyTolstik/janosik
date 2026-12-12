import type { PrismaService } from "./prisma/prisma.service";
import { JournalHistoryService } from "./journal-history.service";

describe("JournalHistoryService short keys", () => {
  function history(aliases: { boardId: string; ref: string }[], gap = false) {
    return new JournalHistoryService({
      journalRelation: { groupBy: async () => aliases },
      card: { findUnique: async () => null },
      journalRegistry: {
        findUniqueOrThrow: async () => ({
          queued: 20,
          rejected: gap ? 42n : 0n,
          gap,
        }),
      },
    } as unknown as PrismaService);
  }
  const query = { kind: "card", value: "JC-129" };
  it("reports delivery gaps even when the key is unknown", async () => {
    await expect(history([], true).list(query)).resolves.toMatchObject({
      records: [],
      boards: [],
      incomplete: true,
      pendingDeliveries: 20,
      rejectedDeliveries: 42,
    });
    await expect(history([]).list(query)).resolves.toMatchObject({
      records: [],
      boards: [],
      incomplete: false,
      pendingDeliveries: 20,
      rejectedDeliveries: 0,
    });
  });
  it("reports incomplete results when multiple references share the same board and key", async () => {
    await expect(
      history([
        { boardId: "a", ref: "b" },
        { boardId: "a", ref: "c" },
      ]).list(query),
    ).resolves.toMatchObject({
      records: [],
      incomplete: true,
    });
  });
  it("includes delivery state in the board disambiguation prompt", async () => {
    await expect(
      history(
        [
          { boardId: "a", ref: "b" },
          { boardId: "c", ref: "d" },
        ],
        true,
      ).list(query),
    ).resolves.toMatchObject({
      records: [],
      boards: ["a", "c"],
      incomplete: true,
      rejectedDeliveries: 42,
    });
  });
});

describe("JournalHistoryService registry startup", () => {
  function instance(findUniqueOrThrow: jest.Mock) {
    return new JournalHistoryService({
      journalRegistry: { findUniqueOrThrow },
    } as unknown as PrismaService);
  }
  it("retries before enabling collection on this replica", async () => {
    const read = jest
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValue({
        namespace: "replica-test",
        startedAt: new Date(1000),
      });
    const service = instance(read);
    try {
      await service.onModuleInit();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await service.onModuleDestroy();
    }
  });
  it("fails startup instead of deriving account IDs with the wrong secret", async () => {
    const read = jest.fn().mockRejectedValue(new Error("private diagnostic"));
    await expect(instance(read).onModuleInit()).rejects.toThrow(
      "Cannot initialize journal namespace",
    );
    expect(read).toHaveBeenCalledTimes(3);
  });
});

it("keeps a verified export administrator separate from the data owner", () => {
  const history = new JournalHistoryService({} as PrismaService);
  const finish = jest.spyOn(history, "finish").mockResolvedValue(undefined);
  const event = {
    source: "api",
    level: "info",
    event: "queue.exports",
    context: { actor: "admin" },
  } as const;
  const owner = { kind: "user", role: "target", id: "owner" } as const;
  history.external(event, [
    owner,
    { kind: "admin", role: "actor", id: "master" },
  ]);
  history.external(event, [owner]);
  expect(finish.mock.calls.map(([, entry]) => entry.actorType)).toEqual([
    "admin",
    "anonymous",
  ]);
});

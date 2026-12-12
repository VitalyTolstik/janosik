import { JournalCapacityService } from "./journal-capacity.service";
import { env } from "@/config/env";

afterEach(() => {
  jest.useRealTimers();
});
it("coalesces reads, measures growth and recovers after a measurement failure", async () => {
  jest.useFakeTimers();
  const db = {
    $queryRaw: jest
      .fn()
      .mockResolvedValueOnce([{ history: 10n, queue: 5n }])
      .mockResolvedValueOnce([{ history: 22n, queue: 3n }])
      .mockRejectedValueOnce(Error("offline"))
      .mockResolvedValueOnce([{ history: 33n, queue: 1n }]),
  };
  const service = new JournalCapacityService(db as never);
  const [first, again] = await Promise.all([service.read(), service.read()]);
  expect(first).toEqual(again);
  expect(first).toMatchObject({
    historyBytes: 10,
    queueBytes: 5,
    change: null,
    budgetBytes: env.JANOSIK_JOURNAL_HISTORY_BUDGET_MIB * 1048576,
  });
  await service.read();
  expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(300000);
  expect((await service.read())?.change).toEqual({
    bytes: 10,
    since: first!.sampledAt,
  });
  jest.advanceTimersByTime(300000);
  expect(await service.read()).toBeNull();
  jest.advanceTimersByTime(86400000);
  expect(await service.read()).toMatchObject({
    change: null,
    historyBytes: 33,
  });
});

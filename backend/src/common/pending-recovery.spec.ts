import { PendingRecovery } from "./pending-recovery";

const interval = 5 * 60_000;

afterEach(() => {
  jest.useRealTimers();
});

it("runs one sweep at a time and cannot reschedule after shutdown", async () => {
  jest.useFakeTimers();
  const recovery = new PendingRecovery();
  let release!: () => void;
  const sweep = jest.fn().mockReturnValue(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const onError = jest.fn();
  recovery.start(sweep, onError);
  recovery.start(sweep, onError);
  await jest.advanceTimersByTimeAsync(interval * 2);
  expect(sweep).toHaveBeenCalledTimes(1);
  expect(sweep).toHaveBeenCalledWith(undefined);
  recovery.stop();
  release();
  await jest.advanceTimersByTimeAsync(interval);
  expect(sweep).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

it("retries after a failed scan and supplies an age cutoff", async () => {
  jest.useFakeTimers();
  const recovery = new PendingRecovery();
  const sweep = jest
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(undefined);
  const onError = jest.fn();
  const cutoff = new Date();
  recovery.start(sweep, onError);
  await jest.advanceTimersByTimeAsync(interval);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(sweep).toHaveBeenCalledTimes(2);
  expect(sweep).toHaveBeenLastCalledWith(cutoff);
  recovery.stop();
});

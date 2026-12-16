import { ExecutionContextHost } from "@nestjs/core/helpers/execution-context-host";
import { ThrottlerStorageService } from "@nestjs/throttler";
import { RedisThrottlerStorage } from "@/common/redis-throttler-storage";
import { env } from "@/config/env";
import { ShareController } from "./share.controller";
import type { ShareRow } from "./share.service";
import { ShareTrafficGuard } from "./share-traffic.guard";

jest.mock("@/config/env", () => ({
  env: { ...jest.requireActual("@/config/env").env },
}));

function request(ip: string, path: string, method = "GET") {
  const headers = new Map<string, string>();
  const setHeader = jest.fn((name: string, value: string) =>
    headers.set(name, value),
  );
  const response = {
    setHeader,
    hasHeader: (name: string) => headers.has(name),
    send: jest.fn(),
  };
  const context = new ExecutionContextHost([{ ip, path, method }, response]);
  return { context, setHeader, headers };
}

describe("ShareTrafficGuard", () => {
  let storage: ThrottlerStorageService;
  let guard: ShareTrafficGuard;
  beforeEach(() => {
    jest.useFakeTimers({ now: 20_000 });
    Object.assign(env, {
      SHARE_INSTANCE_RATE_LIMIT: 0,
      SHARE_SOURCE_RATE_LIMIT: 0,
    });
    storage = new ThrottlerStorageService();
    guard = new ShareTrafficGuard(storage);
  });
  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  it("skips disabled limits and methods other than GET or HEAD", async () => {
    const redis = { eval: jest.fn() };
    const shared = new ShareTrafficGuard(
      new RedisThrottlerStorage(redis, storage),
    );
    await expect(
      shared.canActivate(request("192.0.2.1", "/share/a").context),
    ).resolves.toBe(true);
    Object.assign(env, { SHARE_INSTANCE_RATE_LIMIT: 1 });
    const post = request("192.0.2.1", "/share/a", "POST");
    await expect(shared.canActivate(post.context)).resolves.toBe(true);
    expect(redis.eval).not.toHaveBeenCalled();
    expect(post.setHeader).not.toHaveBeenCalled();
  });

  it.each([
    [0, 0, "public, max-age=300"],
    [1, 0, "private, no-store"],
    [0, 1, "private, no-store"],
  ] as const)(
    "sets the OG cache header with instance=%i, source=%i",
    async (instance, source, expected) => {
      Object.assign(env, {
        SHARE_INSTANCE_RATE_LIMIT: instance,
        SHARE_SOURCE_RATE_LIMIT: source,
      });
      const { context, headers } = request("192.0.2.1", "/share/a/og.png");
      await guard.canActivate(context);
      await ShareController.prototype.og.call(
        { shares: { ogImage: async () => Buffer.alloc(0) } },
        {} as ShareRow,
        context.switchToHttp().getResponse(),
      );
      expect(headers.get("Cache-Control")).toBe(expected);
    },
  );

  it("checks total traffic first, before allocating another source bucket", async () => {
    Object.assign(env, {
      SHARE_INSTANCE_RATE_LIMIT: 2,
      SHARE_SOURCE_RATE_LIMIT: 1,
    });
    const redis = { eval: jest.fn().mockResolvedValue([1, 40_000, 0, 0]) };
    const shared = new ShareTrafficGuard(
      new RedisThrottlerStorage(redis, storage),
    );
    await shared.canActivate(request("192.0.2.1", "/share/a/og.png").context);
    await shared.canActivate(request("192.0.2.2", "/share/b").context);
    redis.eval.mockResolvedValueOnce([3, 40_000, 1, 40_000]);
    const denied = request("192.0.2.3", "/share/c/events");
    await expect(shared.canActivate(denied.context)).rejects.toMatchObject({
      status: 429,
    });
    expect(denied.setHeader).toHaveBeenCalledWith("Retry-After", "40");
    expect(redis.eval).toHaveBeenCalledTimes(5);
    expect(redis.eval.mock.calls[4]).toEqual(redis.eval.mock.calls[0]);
    expect(JSON.stringify(redis.eval.mock.calls)).not.toMatch(
      /192\.0\.2|og\.png|\/share\//,
    );
  });

  it("shares one private source key across links and keeps other IPs independent", async () => {
    Object.assign(env, { SHARE_SOURCE_RATE_LIMIT: 1 });
    const path = "/share/example/attachments/file/content";
    await guard.canActivate(request("192.0.2.1", path).context);
    const denied = request("192.0.2.1", "/share/another/og.png", "HEAD");
    await expect(guard.canActivate(denied.context)).rejects.toMatchObject({
      status: 429,
    });
    await guard.canActivate(request("192.0.2.2", path).context);
    expect(storage.storage.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("shares overflow capacity without evicting current sources and clears it next minute", async () => {
    Object.assign(env, { SHARE_SOURCE_RATE_LIMIT: 1 });
    const read = (ip: string) =>
      guard.canActivate(request(ip, "/share/a").context);
    for (let i = 0; i < 10_000; i++) await read(`source-${i}`);
    await read("extra");
    await expect(read("another")).rejects.toMatchObject({ status: 429 });
    await expect(read("source-0")).rejects.toMatchObject({ status: 429 });
    jest.advanceTimersByTime(40_000);
    await read("extra");
    await read("another");
    expect(storage.storage.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("isolates both Redis keys by request minute even across a delayed reply", async () => {
    Object.assign(env, {
      SHARE_INSTANCE_RATE_LIMIT: 1,
      SHARE_SOURCE_RATE_LIMIT: 1,
    });
    const redis = {
      eval: jest
        .fn()
        .mockResolvedValue([1, 60_000, 0, 0])
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(40_000);
          return [1, 40_000, 0, 0];
        }),
    };
    const shared = new ShareTrafficGuard(
      new RedisThrottlerStorage(redis, storage),
    );
    const { context } = request("192.0.2.1", "/share/example");
    await shared.canActivate(context);
    await shared.canActivate(context);
    const keys = redis.eval.mock.calls.map((call) => call[2]);
    expect(keys).toEqual([
      expect.stringContaining("public-share:0:instance:"),
      expect.stringContaining("public-share:0:source:"),
      expect.stringContaining("public-share:1:instance:"),
      expect.stringContaining("public-share:1:source:"),
    ]);
  });

  it("uses the same bounded local counter when Redis is unavailable", async () => {
    Object.assign(env, { SHARE_SOURCE_RATE_LIMIT: 1 });
    const redis = { eval: jest.fn().mockRejectedValue(new Error("offline")) };
    const shared = new ShareTrafficGuard(
      new RedisThrottlerStorage(redis, storage),
    );
    const { context } = request("192.0.2.1", "/share/a");
    await shared.canActivate(context);
    await expect(shared.canActivate(context)).rejects.toMatchObject({
      status: 429,
    });
    jest.advanceTimersByTime(40_000);
    await shared.canActivate(context);
    expect(storage.storage.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("releases a block at the minute boundary even after a late refusal", async () => {
    Object.assign(env, { SHARE_INSTANCE_RATE_LIMIT: 1 });
    const { context, setHeader } = request("192.0.2.1", "/share/a");
    await guard.canActivate(context);
    jest.advanceTimersByTime(39_500);
    await expect(guard.canActivate(context)).rejects.toMatchObject({
      status: 429,
    });
    expect(setHeader).toHaveBeenCalledWith("Retry-After", "1");
    jest.advanceTimersByTime(500);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });
});

import { createHash } from "node:crypto";
import {
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from "@nestjs/common";
import {
  InjectThrottlerStorage,
  ThrottlerException,
  type ThrottlerStorage,
} from "@nestjs/throttler";
import type { Request, Response } from "express";
import { RATE_LIMIT_WINDOW_MS } from "@/common/rate-limit";
import { RedisThrottlerStorage } from "@/common/redis-throttler-storage";
import { env } from "@/config/env";

const MAX_SOURCES = 10_000;

/** One local window, including requests that fall back after a Redis outage. */
class ShareMinute implements ThrottlerStorage {
  private readonly sources = new Map<string, number>();
  private instance = 0;
  private overflow = 0;

  constructor(readonly index: number) {}

  private count(key: string): number {
    if (key === "instance") return ++this.instance;
    const previous = this.sources.get(key);
    // Keep existing limits intact. Extra sources share one remaining budget.
    if (previous === undefined && this.sources.size >= MAX_SOURCES) {
      return ++this.overflow;
    }
    const hits = (previous ?? 0) + 1;
    this.sources.set(key, hits);
    return hits;
  }

  async increment(key: string, ttl: number, limit: number) {
    const totalHits = this.count(key);
    const timeToExpire = Math.ceil(ttl / 1000);
    const isBlocked = totalHits > limit;
    return {
      totalHits,
      timeToExpire,
      isBlocked,
      timeToBlockExpire: isBlocked ? timeToExpire : 0,
    };
  }
}

/** Count public traffic before resolving a link or reading any board data. */
@Injectable()
export class ShareTrafficGuard implements CanActivate {
  private minute?: ShareMinute;

  constructor(
    @InjectThrottlerStorage() private readonly storage: ThrottlerStorage,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const instance = env.SHARE_INSTANCE_RATE_LIMIT;
    const source = env.SHARE_SOURCE_RATE_LIMIT;
    if (!instance && !source) return true;
    const http = context.switchToHttp();
    const { method, ip } = http.getRequest<Request>();
    if (method !== "GET" && method !== "HEAD") return true;
    const response = http.getResponse<Response>();
    response.setHeader("Cache-Control", "private, no-store");

    // Capture one window for both checks. A late Redis reply may still use the
    // old local counters, but can never reset or block the next minute.
    const now = Date.now();
    const index = Math.floor(now / RATE_LIMIT_WINDOW_MS);
    const ttl = RATE_LIMIT_WINDOW_MS - (now % RATE_LIMIT_WINDOW_MS);
    if (this.minute?.index !== index) this.minute = new ShareMinute(index);
    const local = this.minute;
    const check = async (key: string, limit: number) => {
      const result =
        this.storage instanceof RedisThrottlerStorage
          ? await this.storage.increment(
              key,
              ttl,
              limit,
              ttl,
              `public-share:${index}`,
              local,
            )
          : await local.increment(key, ttl, limit);
      if (!result.isBlocked) return;
      response.setHeader("Retry-After", String(Math.ceil(ttl / 1000)));
      throw new ThrottlerException();
    };
    if (instance > 0) {
      await check("instance", instance);
    }
    if (source > 0) {
      const digest = createHash("sha256")
        .update(ip ?? "unknown")
        .digest("hex");
      await check(`source:${digest}`, source);
    }
    return true;
  }
}

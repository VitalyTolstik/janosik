import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import type { HistoryCapacity } from "@janosik/shared";
import { PrismaService } from "@/common/prisma/prisma.service";
import { env } from "@/config/env";

const interval = 5 * 60_000;
const day = 24 * 60 * 60_000;

@Injectable()
export class JournalCapacityService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(JournalCapacityService.name);
  private timer?: ReturnType<typeof setInterval>;
  private reading?: Promise<HistoryCapacity | null>;
  private cacheUntil = 0;
  private latest: HistoryCapacity | null = null;
  private observations: { time: number; bytes: number }[] = [];
  private state = "normal";

  constructor(private readonly db: PrismaService) {}

  onApplicationBootstrap() {
    if (env.NODE_ENV === "test") return;
    void this.read();
    this.timer = setInterval(() => void this.read(), interval);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  read(): Promise<HistoryCapacity | null> {
    if (Date.now() < this.cacheUntil) return Promise.resolve(this.latest);
    return (this.reading ??= this.sample().finally(() => {
      this.reading = undefined;
    }));
  }

  private async sample(): Promise<HistoryCapacity | null> {
    const now = Date.now();
    const budgetBytes = env.JANOSIK_JOURNAL_HISTORY_BUDGET_MIB * 1048576;
    try {
      // Fixed regclass names, no row scans and no query values from the caller.
      const [size] = await this.db.$queryRaw<
        { history: bigint; queue: bigint }[]
      >`
        SELECT (pg_total_relation_size('"JournalAttempt"'::regclass)
              + pg_total_relation_size('"JournalRelation"'::regclass)
              + pg_total_relation_size('"JournalRegistry"'::regclass))::bigint AS history,
               pg_total_relation_size('"JournalDelivery"'::regclass)::bigint AS queue`;
      const historyBytes = Number(size.history),
        queueBytes = Number(size.queue);
      const bytes = historyBytes + queueBytes;
      if (!Number.isSafeInteger(bytes) || historyBytes < 0 || queueBytes < 0)
        throw Error("Invalid size");
      this.observations = this.observations.filter(
        (v) => v.time >= now - day && v.time < now,
      );
      const first = this.observations[0];
      this.observations.push({ time: now, bytes });
      this.latest = {
        historyBytes,
        queueBytes,
        budgetBytes,
        sampledAt: now,
        change: first
          ? { bytes: bytes - first.bytes, since: first.time }
          : null,
      };
      const state =
        bytes >= budgetBytes
          ? "over"
          : bytes >= budgetBytes * 0.8
            ? "warning"
            : "normal";
      if (state !== this.state) {
        this.state = state;
        const event = {
          event: "journal_history_capacity",
          state,
          bytes,
          budgetBytes,
        };
        if (state === "normal") this.logger.log(event);
        else this.logger.warn(event);
      }
    } catch {
      this.latest = null;
      if (this.state !== "unavailable")
        this.logger.warn({ event: "journal_history_size_unavailable" });
      this.state = "unavailable";
    }
    this.cacheUntil = now + interval;
    return this.latest;
  }
}

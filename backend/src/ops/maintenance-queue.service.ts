import { outsideRequest } from "@/common/request-context";
import { JournalService } from "@/common/journal.service";
import { jobTrace, enqueueJob, runJob, type JobTrace } from "./queue-journal";
import {
  Injectable,
  Logger,
  Optional,
  type OnModuleInit,
  type OnModuleDestroy,
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { env } from "@/config/env";
import {
  DEFAULT_JOB_OPTIONS,
  QUEUE_NAMES,
  redisQueueStats,
  type QueueStats,
} from "./queue-core";
import {
  MaintenanceService,
  type MaintenanceJobName,
  type MaintenanceRunResult,
} from "./maintenance.service";
import { ReconcileLoop } from "./reconcile-loop";
import {
  reconcileScheduler,
  SCHEDULE_RECONCILE_MS,
} from "./recurring-schedule";
import { OpsSettingsService } from "./ops-settings.service";

/**
 * TASK-68 — the `maintenance` queue and its schedule. On Redis a BullMQ
 * **Job Scheduler** runs `all` sweeps on a configurable interval (Ops panel),
 * surviving restarts; "run now" enqueues the same job. Without Redis it runs
 * the sweeps inline (and a plain unref'd timer stands in for the scheduler),
 * so a self-host still cleans up — it just loses the schedule on restart.
 */
export const MAINTENANCE_QUEUE = QUEUE_NAMES.maintenance;
export const MAINTENANCE_JOB = "sweep";
export const MAINTENANCE_SCHEDULER_ID = "maintenance-all";

/** Default cadence when nothing is configured: once an hour. */
const DEFAULT_INTERVAL_MINUTES = 60;

export function maintenanceOutcome(results: MaintenanceRunResult[]) {
  return results.some((result) => result.detail?.startsWith("failed:"))
    ? ("job_partial_failure" as const)
    : ("job_completed" as const);
}

export interface MaintenanceJob {
  job: MaintenanceJobName;
  trace?: JobTrace;
}

@Injectable()
export class MaintenanceQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaintenanceQueueService.name);
  private readonly schedules = new ReconcileLoop(
    this.logger,
    () => this.applySchedule(),
    "maintenance",
  );
  private timer?: { interval: number; handle: NodeJS.Timeout };

  constructor(
    private readonly maintenance: MaintenanceService,
    private readonly ops: OpsSettingsService,
    @Optional()
    @InjectQueue(MAINTENANCE_QUEUE)
    private readonly queue?: Queue<MaintenanceJob>,
    @Optional() private readonly journal?: JournalService,
  ) {}

  get usingRedis(): boolean {
    return this.queue !== undefined;
  }

  onModuleInit(): void {
    this.schedules.start(SCHEDULE_RECONCILE_MS);
  }

  async onModuleDestroy(): Promise<void> {
    await this.schedules.stop();
    if (this.timer) clearInterval(this.timer.handle);
  }

  /** Enqueue (Redis) or run inline (fallback) one sweep / all sweeps. */
  async runNow(job: MaintenanceJobName): Promise<{
    queued: boolean;
    results: MaintenanceRunResult[];
  }> {
    if (this.queue) {
      const trace = jobTrace();
      try {
        await this.queue.add(
          MAINTENANCE_JOB,
          { job, trace },
          DEFAULT_JOB_OPTIONS,
        );
      } catch (error) {
        enqueueJob(
          this.journal,
          MAINTENANCE_QUEUE,
          trace,
          "redis",
          "job_enqueue_failed",
        );
        throw error;
      }
      enqueueJob(this.journal, MAINTENANCE_QUEUE, trace, "redis");
      return { queued: true, results: [] };
    }
    return { queued: false, results: await this.runInline(job) };
  }

  /** Executes a job (worker entry point + inline fallback). */
  async process(job: MaintenanceJobName): Promise<MaintenanceRunResult[]> {
    return this.maintenance.run(job);
  }

  private runInline(job: MaintenanceJobName): Promise<MaintenanceRunResult[]> {
    return runJob(
      this.journal,
      MAINTENANCE_QUEUE,
      jobTrace(),
      () => this.process(job),
      false,
      maintenanceOutcome,
    );
  }

  refreshSchedule(): void {
    void this.schedules.refresh();
  }

  /**
   * (Re)installs the recurring sweep from the configured interval. On Redis
   * this is `upsertJobScheduler`; without Redis it is a plain timer (skipped
   * in tests so the process has no dangling handle).
   */
  async applySchedule(): Promise<void> {
    const minutes =
      (await this.ops.maintenanceIntervalMinutes()) ?? DEFAULT_INTERVAL_MINUTES;
    if (this.queue) {
      await reconcileScheduler<MaintenanceJob>(
        this.queue,
        MAINTENANCE_SCHEDULER_ID,
        minutes * 60_000,
        {
          name: MAINTENANCE_JOB,
          data: { job: "all" },
        },
      );
      return;
    }
    if (env.NODE_ENV === "test") return;
    const interval = minutes * 60_000;
    if (this.timer?.interval === interval) return;
    if (this.timer) clearInterval(this.timer.handle);
    this.timer = undefined;
    if (interval <= 0) return;
    const handle = setInterval(() => {
      void outsideRequest(() => this.runInline("all")).catch(() => undefined);
    }, interval);
    handle.unref();
    this.timer = { interval, handle };
  }

  async stats(): Promise<QueueStats> {
    if (this.queue) return redisQueueStats(this.queue);
    return { pending: 0, processed: 0, failed: 0, backend: "memory" };
  }
}

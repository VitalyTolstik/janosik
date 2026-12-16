import { JournalService } from "@/common/journal.service";
import {
  jobTrace,
  wireTrace,
  enqueueJob,
  jobTarget,
  runJob,
  type JobTrace,
  type JobOutcome,
} from "@/ops/queue-journal";
import { spawn } from "node:child_process";
import { rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  Injectable,
  Logger,
  Optional,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import ffmpegPath from "ffmpeg-static";

import { PrismaService } from "@/common/prisma/prisma.service";
import { PendingRecovery } from "@/common/pending-recovery";
import { RealtimeService } from "@/realtime/realtime.service";
import {
  DEFAULT_JOB_OPTIONS,
  jobAttribution,
  logQueueJob,
  QUEUE_NAMES,
  redisQueueStats,
  type AttributedJob,
  type JobAttribution,
  type QueueStats,
} from "@/ops/queue-core";
import { StorageService } from "./storage.service";
import {
  canStartMedia,
  LIVE_MEDIA_WHERE,
  MediaCommit,
  MEDIA_SOURCE,
} from "./media-commit";
import { MediaAttempts } from "./recover-media";

/**
 * TASK-50 — the video "ужиматор". Every video upload is re-encoded in the
 * background to a compact, universally playable H.264/AAC MP4 (the way top
 * resources do it): same `<id>/content` URL keeps serving the file, but
 * after a successful job it streams the MP4 — typically 50–80% smaller for
 * phone/screen recordings. The original is removed only after the encode
 * succeeds; on failure the original stays and plays as-is (`failed`).
 *
 * TASK-66 — the queue is now BullMQ (Redis) when `REDIS_URL` is set: jobs
 * survive a restart, `failed` encodes retry with backoff, and encodes can be
 * scaled across worker processes/nodes (ffmpeg is CPU-bound, so this is real
 * throughput). A deterministic `jobId` (= the attachment id) makes a repeat
 * `enqueue` a no-op. Without Redis it falls back to the original in-process
 * FIFO (one encode at a time), which is what self-host/tests use. Either way
 * `pending` rows are re-queued on boot, so a crash mid-encode loses nothing.
 */

/** Where the encode lands: ≤1080p, x264 CRF 25 — visually transparent for
 * recordings, fast enough for a 25 MB clip, `+faststart` for streaming. */
export function buildTranscodeArgs(input: string, output: string): string[] {
  return [
    "-y",
    "-i",
    input,
    "-vf",
    "scale='min(1920,iw)':-2",
    "-c:v",
    "libx264",
    "-crf",
    "25",
    "-preset",
    "medium",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    output,
  ];
}

/** Hard cap per job — a stuck encode must not hold the queue forever. */
const ENCODE_TIMEOUT_MS = 10 * 60 * 1000;

export const TRANSCODE_QUEUE = QUEUE_NAMES.transcode;
export const TRANSCODE_JOB = "transcode";

export interface TranscodeJob extends AttributedJob {
  attachmentId: string;
  trace?: JobTrace;
}

@Injectable()
export class TranscodeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TranscodeService.name);
  private readonly recovery = new PendingRecovery();
  private readonly attempts = new MediaAttempts("transcodeStatus");
  /** In-process fallback: one encode at a time, the rest wait in line. */
  private chain: Promise<void> = Promise.resolve();
  /** Ids already queued (dedupes boot-recovery vs. upload enqueue). */
  private readonly queued = new Set<string>();
  private processed = 0;
  private failed = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly realtime: RealtimeService,
    private readonly commits: MediaCommit,
    @Optional()
    @InjectQueue(TRANSCODE_QUEUE)
    private readonly queue?: Queue<TranscodeJob>,
    @Optional() private readonly journal?: JournalService,
  ) {}

  /** True when the BullMQ/Redis backend is active. */
  get usingRedis(): boolean {
    return this.queue !== undefined;
  }

  onModuleInit(): void {
    this.recovery.start(
      (cutoff) =>
        this.attempts.recover(
          this.prisma,
          cutoff,
          this.queue,
          (id) => this.recovery.active && !this.queued.has(id),
          (id) => this.enqueue(id),
        ),
      () => this.logger.error({ event: "transcode_recovery_failed" }),
    );
  }

  onModuleDestroy(): void {
    this.recovery.stop();
  }

  /** Queue one attachment for encoding; safe to call twice for the same id. */
  enqueue(attachmentId: string, source?: JobAttribution): void {
    const attribution = jobAttribution(source);
    const trace = jobTrace();
    trace.refs = [
      {
        kind: "attachment",
        id: attachmentId,
        role: "target",
        boardId: source?.boardId,
      },
    ];
    logQueueJob(TRANSCODE_QUEUE, TRANSCODE_JOB, attribution);
    if (this.queue) {
      // Deterministic id: a second enqueue for the same attachment is a no-op
      // even across processes (BullMQ dedupes by jobId while it is pending).
      void this.queue
        .add(
          TRANSCODE_JOB,
          {
            attachmentId,
            trace: wireTrace(trace),
            ...(attribution !== undefined ? { attribution } : {}),
          },
          { ...DEFAULT_JOB_OPTIONS, jobId: attachmentId },
        )
        .then(
          async () => {
            // BullMQ returns the submitted data even if jobId already existed.
            // Compare against the accepted trace before reporting a duplicate.
            const existing = await this.queue
              ?.getJob?.(attachmentId)
              .catch(() => undefined);
            const accepted = existing?.data.trace?.runId;
            if (accepted && accepted !== trace.runId) {
              trace.refs?.push({ kind: "run", id: accepted, role: "parent" });
              enqueueJob(
                this.journal,
                TRANSCODE_QUEUE,
                trace,
                "redis",
                "job_duplicate",
              );
            } else enqueueJob(this.journal, TRANSCODE_QUEUE, trace, "redis");
          },
          () => {
            enqueueJob(
              this.journal,
              TRANSCODE_QUEUE,
              trace,
              "fallback",
              "job_fallback",
            );
            this.logger.warn({ event: "transcode_queue_fallback" });
            this.enqueueInProcess(attachmentId, trace);
          },
        );
      return;
    }
    this.enqueueInProcess(attachmentId, trace);
  }

  private enqueueInProcess(attachmentId: string, trace: JobTrace): void {
    if (this.queued.has(attachmentId)) {
      enqueueJob(
        this.journal,
        TRANSCODE_QUEUE,
        trace,
        trace.context?.backend ?? "memory",
        "job_duplicate",
      );
      return;
    }
    this.queued.add(attachmentId);
    enqueueJob(
      this.journal,
      TRANSCODE_QUEUE,
      trace,
      trace.context?.backend ?? "memory",
    );
    this.chain = this.chain
      .then(async () => {
        await runJob(
          this.journal,
          TRANSCODE_QUEUE,
          trace,
          () => this.process(attachmentId),
          false,
          (outcome) => outcome,
        );
      })
      .catch(() => {
        this.logger.error({ event: "transcode_job_failed" });
      })
      .finally(() => {
        this.queued.delete(attachmentId);
      });
  }

  /**
   * Encode one attachment. Shared by the BullMQ worker and the in-process
   * fallback, so both backends run the exact same code. Rejections propagate
   * so the worker retries (TASK-87); the row is marked `failed` only once no
   * attempt is left, so the retry's `pending` guard passes.
   */
  async process(
    attachmentId: string,
    retry?: { attemptsMade: number; attempts: number },
  ): Promise<JobOutcome> {
    return this.attempts.run(attachmentId, () =>
      this.transcodeOnce(attachmentId, retry),
    );
  }

  private async transcodeOnce(
    attachmentId: string,
    retry?: { attemptsMade: number; attempts: number },
  ): Promise<JobOutcome> {
    const row = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, ...LIVE_MEDIA_WHERE },
      select: MEDIA_SOURCE,
    });
    if (row)
      jobTarget(
        { kind: "board", id: row.boardId, role: "scope" },
        { kind: "card", id: row.cardId, role: "parent", boardId: row.boardId },
        {
          kind: "attachment",
          id: row.id,
          role: "target",
          boardId: row.boardId,
        },
      );
    // Deleted (or already finished by a previous boot's queue) meanwhile.
    if (!row || row.transcodeStatus !== "pending") return "job_skipped";
    if (!(await canStartMedia(this.prisma, row))) return "job_skipped";

    const original = this.storage.attachmentPath(row.storedName);
    const tmpOutput = path.join(
      path.dirname(original),
      `.tmp-${randomUUID()}.mp4`,
    );
    let replace: { name: string; path: string; size: number } | undefined;
    try {
      await this.encode(original, tmpOutput);

      const [encoded, source] = await Promise.all([
        stat(tmpOutput),
        stat(original),
      ]);
      if (row.mimeType !== "video/mp4" || encoded.size < source.size) {
        const name = `${randomUUID()}.mp4`;
        replace = {
          name,
          path: this.storage.attachmentPath(name),
          size: encoded.size,
        };
        await rename(tmpOutput, replace.path);
      }
    } catch (error) {
      // TASK-87: while BullMQ still has attempts left, leave the row
      // `pending` so the next attempt's guard does not no-op it. Only the
      // final attempt — or the in-process fallback, which never retries —
      // settles on `failed`.
      const willRetry =
        retry !== undefined && retry.attemptsMade + 1 < retry.attempts;
      if (!willRetry) {
        if (!(await this.commits.finish(row, { transcodeStatus: "failed" })))
          return "job_skipped";
        this.failed += 1;
        this.publish(row);
      }
      throw error;
    } finally {
      await rm(tmpOutput, { force: true }).catch(() => undefined);
    }

    // Finalization errors must never turn a committed transcode into "failed".
    const candidate = replace;
    const published = candidate
      ? await this.commits.finish(
          row,
          {
            transcodeStatus: "done",
            storedName: candidate.name,
            mimeType: "video/mp4",
            mimeFamily: "video",
            sizeBytes: candidate.size,
          },
          () => rm(candidate.path, { force: true }),
        )
      : await this.commits.finish(row, { transcodeStatus: "done" });
    if (!published) return "job_skipped";
    if (candidate) await rm(original, { force: true }).catch(() => undefined);
    this.processed += 1;
    this.publish(row);
    return candidate ? "job_completed" : "job_skipped";
  }

  /** Queue counts for observability (DB counts live in ObservabilityService). */
  async stats(): Promise<QueueStats> {
    if (this.queue) return redisQueueStats(this.queue);
    return {
      pending: this.queued.size,
      processed: this.processed,
      failed: this.failed,
      backend: "memory",
    };
  }

  /** Spawn ffmpeg once; rejects on non-zero exit or the timeout. */
  private encode(input: string, output: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath ?? "ffmpeg", [
        ...buildTranscodeArgs(input, output),
        "-hide_banner",
        "-loglevel",
        "error",
      ]);
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`encode timed out after ${ENCODE_TIMEOUT_MS} ms`));
      }, ENCODE_TIMEOUT_MS);
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      child.on("error", (error: Error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code: number | null) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`));
        }
      });
    });
  }

  /** Live frame so open dialogs re-read the (new) size/status. */
  private publish(row: { cardId: string; boardId: string }): void {
    this.realtime.publish(row.boardId, {
      type: "activity",
      id: randomUUID(),
      boardId: row.boardId,
      cardId: row.cardId,
      actorId: "",
      at: Date.now(),
      kind: "attachment_updated",
      detail: row.cardId,
    });
  }
}

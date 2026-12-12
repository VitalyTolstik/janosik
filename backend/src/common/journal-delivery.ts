import { dependencyState } from "./journal-runtime";
import { Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { journalAcknowledgement, journalEndpoint } from "@janosik/shared";
import { env } from "@/config/env";
import { journalCredentials } from "./journal-credentials";
import type { PrismaService } from "./prisma/prisma.service";

type Job = { id: string; record: Prisma.JsonValue; tries: number };
const MAX_BYTES = 24 * 1024;
const BATCH = 32;

/** Acknowledge individual outcomes by outbox ID. A lost response keeps the
 * same event UUID and leases survive restarts. */
export class JournalDelivery {
  readonly endpoint = journalEndpoint(env.JANOSIK_JOURNAL_URL);
  private readonly credentials = journalCredentials("WRITE");
  private readonly logger = new Logger("JournalDelivery");
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private requested = false;
  private closed = false;
  private unhealthy = false;
  constructor(private readonly db: PrismaService) {}
  wake(delay = 10) {
    if (this.closed || !this.endpoint) return;
    if (this.running) {
      this.requested = true;
      return;
    }
    if (this.timer) {
      if (delay > 10 || this.requested) return;
      clearTimeout(this.timer);
    }
    this.requested = delay <= 10;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.requested = false;
      this.running = this.drain()
        .catch(() => this.warn())
        .finally(() => {
          this.running = undefined;
          this.wake(this.requested ? 10 : 2000);
        });
    }, delay);
    this.timer.unref();
  }
  private warn(started = Date.now()) {
    if (this.unhealthy) return;
    this.unhealthy = true;
    this.logger.warn({ event: "journal_unavailable" });
    dependencyState("journal", true, started);
  }
  async stop() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.running;
  }
  private async settle(ids: string[], refused: number[]) {
    const rejected = new Set(refused);
    const outcomes = Prisma.join(
      ids.map(
        (id, i) =>
          Prisma.sql`(${id}::uuid,${rejected.has(i) ? "failed" : "sent"}::text)`,
      ),
    );
    // Count only rows this worker actually released. Another replica might
    // have acknowledged an expired lease while this request was in flight.
    await this.db.$executeRaw`
      WITH ack AS (
        DELETE FROM "JournalDelivery" q USING (VALUES ${outcomes}) AS v(id,delivery)
        WHERE q.id=v.id RETURNING q.id,v.delivery
      ), settled AS (
        UPDATE "JournalAttempt" a SET delivery=ack.delivery FROM ack
        WHERE a.attempt=ack.id RETURNING a.delivery
      )
      UPDATE "JournalRegistry" SET rejected=rejected+(
        SELECT count(*) FROM settled WHERE delivery='failed'
      ) WHERE id=1 AND EXISTS(SELECT 1 FROM settled WHERE delivery='failed')`;
    if (rejected.size)
      this.logger.warn({ event: "journal_rejected", count: rejected.size });
  }

  private async deliver(ids: string[], batch: string[]): Promise<void> {
    const response = await fetch(this.endpoint!, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(await this.credentials()),
      },
      body: "[" + batch.join(",") + "]",
      signal: AbortSignal.timeout(2000),
      redirect: "error",
    });
    let refused: number[] | undefined;
    if (response.ok) {
      refused = journalAcknowledgement(
        await response.json(),
        ids.length,
      ).rejected;
    } else if (
      response.status === 400 &&
      ((await response.json()) as { code?: unknown })?.code ===
        "invalid_journal_batch"
    ) {
      if (ids.length === 1) refused = [0];
    } else {
      await response.body?.cancel();
      throw Error("Journal unavailable");
    }
    if (refused) return this.settle(ids, refused);
    // A legacy partial count or an invalid envelope gives no positions.
    // Probe once per UUID. Commit each result before attempting the next.
    for (const [i, id] of ids.entries()) await this.deliver([id], [batch[i]]);
  }

  async drain() {
    if (!this.endpoint) return;
    for (let turn = 0; turn < 8; turn++) {
      // Only the lease claim runs under a DB lock, never the HTTP request.
      const rows = await this.db.$queryRaw<Job[]>`
     WITH jobs AS (
       SELECT id FROM "JournalDelivery" WHERE due<=CURRENT_TIMESTAMP
       ORDER BY due,id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
     )
     UPDATE "JournalDelivery" AS q SET due=CURRENT_TIMESTAMP+interval '30 seconds',tries=q.tries+1
     FROM jobs WHERE q.id=jobs.id RETURNING q.id,q.record,q.tries`;
      if (!rows.length) return;
      let index = 0;
      while (index < rows.length) {
        const ids: string[] = [];
        const batch: string[] = [];
        let size = 2;
        while (index < rows.length) {
          const row = rows[index];
          const data = JSON.stringify(row.record);
          const n = Buffer.byteLength(data) + (ids.length ? 1 : 0);
          if (size + n > MAX_BYTES) break;
          size += n;
          ids.push(row.id);
          batch.push(data);
          index++;
        }
        if (!ids.length) {
          // Mark an undeliverable detail explicitly without stranding a queue slot.
          const id = rows[index++].id;
          await this.settle([id], [0]);
          continue;
        }
        const started = Date.now();
        // A transition must never generate another transition about its own
        // delivery, even if a collector alternates between failure and success.
        const realWork = rows
          .slice(index - ids.length, index)
          .some(({ record }) => {
            const row = record as {
              event?: string;
              context?: { dependency?: string };
            } | null;
            return (
              row?.event !== "runtime.dependency" ||
              row.context?.dependency !== "journal"
            );
          });
        try {
          await this.deliver(ids, batch);
          if (this.unhealthy && realWork) {
            this.unhealthy = false;
            this.logger.log({ event: "journal_recovered" });
            dependencyState("journal", false, started);
          }
        } catch {
          const due = new Date(
            Date.now() +
              Math.min(60000, 500 * 2 ** Math.min(7, rows[index - 1].tries)),
          );
          const remaining = ids.concat(rows.slice(index).map((r) => r.id));
          await this.db.journalDelivery.updateMany({
            where: { id: { in: remaining } },
            data: { due },
          });
          if (realWork) this.warn(started);
          return;
        }
      }
      if (rows.length < BATCH) return;
    }
    this.requested = true;
  }
}

import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Test } from "@nestjs/testing";
import { performance } from "node:perf_hooks";
import request from "supertest";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { JournalHistoryService } from "@/common/journal-history.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

const dir = process.env.EP16_LOAD_DIR;
const exercise = dir ? it : it.skip;
exercise(
  "accounts for committed, offline and retried operations under concurrent traffic",
  async () => {
    if (
      !dir ||
      !process.env.TEST_DATABASE_URL ||
      !new URL(process.env.TEST_DATABASE_URL).pathname.endsWith("_test")
    )
      throw Error("Use scripts/journal-load.mjs");
    const boot = async () => {
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      const app = module.createNestApplication();
      setupApp(app);
      await app.listen(0, "127.0.0.1");
      return app;
    };
    let app = await boot();
    const api = () => request(app.getHttpServer());
    const db = () => app.get(PrismaService);
    const history = () => app.get(JournalHistoryService);
    const sent: string[] = [];
    async function waitForDelivery() {
      await history().flush();
      for (let i = 0; i < 240; i++) {
        if (!(await db().journalDelivery.count())) return;
        await delay(250);
      }
      throw Error("Delivery backlog did not clear");
    }
    try {
      await waitForDelivery();
      await wipeAll(db());
      await db().journalRegistry.update({
        where: { id: 1 },
        data: { checkpoint: "0:0:0", gap: false, queued: 0, rejected: 0 },
      });
      const token = (
        await api()
          .post("/api/v1/auth/register")
          .send({
            email: "ep16-load@example.test",
            displayName: "Measure",
            password: randomUUID(),
          })
          .expect(201)
      ).body.accessToken;
      const auth = { Authorization: "Bearer " + token };
      const { id: boardId } = (
        await api()
          .post("/api/v1/boards")
          .set(auth)
          .send({ title: "Measure" })
          .expect(201)
      ).body;
      const board = "/api/v1/boards/" + boardId;
      const columnId = randomUUID();
      const wrap = (fields: Record<string, unknown>) => ({
        commandId: randomUUID(),
        action: { ...fields, boardId, at: Date.now() },
      });
      await api()
        .post(board + "/commands")
        .set(auth)
        .send(
          wrap({ type: "ADD_COLUMN", newColumnId: columnId, title: "Queue" }),
        )
        .expect(200);
      const cards = Array.from({ length: 200 }, () => randomUUID());
      for (let i = 0; i < cards.length; i += 25) {
        const batch = cards
          .slice(i, i + 25)
          .map((id) =>
            wrap({ type: "ADD_CARD", newCardId: id, title: "Work", columnId }),
          );
        const res = await api()
          .post(board + "/commands/batch")
          .set(auth)
          .send({ commands: batch })
          .expect(200);
        sent.push(res.headers["x-request-id"]);
      }
      await waitForDelivery();
      async function run(n: number, threads: number, baseline = false) {
        const times: number[] = [];
        const start = performance.now(),
          cpu = process.cpuUsage();
        let peak = 0,
          maxRss = 0;
        await Promise.all(
          Array.from({ length: threads }, async (_, thread) => {
            for (let i = thread; i < n; i += threads) {
              const t = performance.now();
              const path =
                i % 10 === 0
                  ? board
                  : i % 2 === 0
                    ? board + "/cards/" + cards[i % cards.length]
                    : "/api/v1/health/ready";
              const r = await api().get(path).set(auth).expect(200);
              times.push(performance.now() - t);
              if (!baseline) sent.push(r.headers["x-request-id"]);
              if (i % 8 === 0)
                peak = Math.max(peak, await db().journalDelivery.count());
              maxRss = Math.max(maxRss, process.memoryUsage().rss);
            }
          }),
        );
        await history().flush();
        const usage = process.cpuUsage(cpu);
        times.sort((a, b) => a - b);
        return {
          n,
          threads,
          p95: +times[Math.ceil(0.95 * n) - 1].toFixed(1),
          p99: +times[Math.ceil(0.99 * n) - 1].toFixed(1),
          ms: Math.round(performance.now() - start),
          peak,
          maxRss,
          cpuMs: Math.round((usage.user + usage.system) / 1000),
        };
      }
      // Only the PostgreSQL history and outbox are disabled in this baseline.
      const startSpy = jest
        .spyOn(history(), "begin")
        .mockResolvedValue(undefined);
      const finishSpy = jest
        .spyOn(history(), "finish")
        .mockResolvedValue(undefined);
      await run(10, 2, true);
      const baseline = await run(60, 3, true);
      const peakBaseline = await run(120, 12, true);
      startSpy.mockRestore();
      finishSpy.mockRestore();
      const regular = await run(60, 3);
      const busy = await run(120, 12);
      await waitForDelivery();
      writeFileSync(join(dir, "down"), "1");
      const offline = await run(36, 6);
      expect(await db().journalDelivery.count()).toBeGreaterThanOrEqual(36);
      await app.close();
      writeFileSync(join(dir, "ack"), "1");
      unlinkSync(join(dir, "down"));
      app = await boot();
      await waitForDelivery();
      expect(existsSync(join(dir, "lost"))).toBe(true);
      const mirror = process.env.EP16_MIRROR_ID!;
      for (
        let i = 0;
        i < 60 &&
        !(await db().journalAttempt.count({ where: { requestId: mirror } }));
        i++
      )
        await delay(100);
      expect(
        (await history().list({ kind: "request", value: mirror })).records,
      ).toMatchObject([{ source: "mcp", event: "upstream_response" }]);
      const byCard = await history().list({
        kind: "card",
        value: process.env.EP16_MIRROR_CARD,
        mode: "reads",
        source: "mcp",
      });
      expect(byCard.records).toMatchObject([
        { requestId: mirror, outcome: "read" },
      ]);
      expect(
        (await db().journalRegistry.findUniqueOrThrow({ where: { id: 1 } }))
          .queued,
      ).toBe(0);

      expect(new Set(sent).size).toBe(sent.length);
      const rows = await db().journalAttempt.findMany({
        where: { requestId: { in: sent } },
        select: {
          requestId: true,
          delivery: true,
          _count: { select: { links: true } },
        },
      });
      expect(rows).toHaveLength(sent.length);
      expect(rows.every((r) => r.delivery === "sent")).toBe(true);
      const target = [...cards].sort().at(-1)!;
      const largeRead = (
        await history().list({ kind: "card", value: target, mode: "reads" })
      ).records.find((r) => r.event === "boards.get")!;
      expect(largeRead.entities).toHaveLength(80);
      expect(largeRead.entities[0]).toMatchObject({
        kind: "card",
        ref: target,
      });
      expect(largeRead.entities).toContainEqual(
        expect.objectContaining({ role: "actor", kind: "user" }),
      );
      const links = rows.reduce((n, r) => n + r._count.links, 0);
      const [stats] = await db().$queryRaw<
        Array<{ bytes: bigint }>
      >`SELECT pg_total_relation_size('"JournalAttempt"')+pg_total_relation_size('"JournalRelation"')+pg_total_relation_size('"JournalDelivery"') AS bytes`;
      writeFileSync(
        join(dir, "metrics"),
        JSON.stringify({
          baseline,
          peakBaseline,
          regular,
          busy,
          offline,
          links,
          postgresBytes: Number(stats.bytes),
          ids: sent,
        }),
      );
    } finally {
      await app.close();
    }
  },
  180000,
);

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { createRuntime, type RuntimeHost } from "@janosik/runtime";
import { login, setupBoard, watch } from "./board";
import { counter, extended } from "./policy";

const db = new PrismaClient();

async function snapshot(boardId: string) {
  const [cards, commands, keys, activity, usage] = await Promise.all([
    db.card.count({ where: { column: { boardId } } }),
    db.command.count({ where: { boardId } }),
    db.commandKey.count({ where: { boardId } }),
    db.activity.count({ where: { boardId } }),
    db.$queryRaw<
      { used: number }[]
    >`SELECT used FROM "TestUsage" WHERE "boardId" = ${boardId}`,
  ]);
  return { cards, commands, keys, activity, used: usage[0]?.used ?? 0 };
}

async function exercise(host: RuntimeHost) {
  const server = await createRuntime(host);
  const stop = new AbortController();
  const base = server.url + "/api/v1";
  const calls = counter.calls.length;
  try {
    const owner = await login(db, base);
    const board = await setupBoard(base, owner.token);
    const { boardId, send, batch, card } = board;
    const fence = board.column();
    const readEvents = await watch(
      board,
      fence.commandId,
      AbortSignal.any([stop.signal, AbortSignal.timeout(20000)]),
    );
    const events = readEvents();
    // An earlier assertion may abort the stream before the final await.
    events.catch(() => undefined);

    const empty = await snapshot(boardId);
    const stranger = await login(db, base);
    const first = card("First");
    assert.equal((await send(first, stranger.token)).status, 403);
    assert.equal(counter.calls.length, calls);
    assert.deepEqual(await snapshot(boardId), empty);

    const saved = await send(first);
    assert.equal(saved.status, 200);
    assert.ok(Number.isSafeInteger(saved.body.seq));
    const one = await snapshot(boardId);
    assert.equal(one.cards, 1);
    assert.equal(one.commands, empty.commands + 1);
    assert.equal(one.keys, empty.keys + 1);
    assert.equal(one.used, host.mode === "extended" ? 1 : 0);
    if (host.mode === "extended") {
      const { intent } = counter.calls[calls];
      assert.equal(intent.boardId, boardId);
      assert.equal(intent.actorId, owner.id);
      assert.equal(intent.apiTokenId, null);
      assert.equal(intent.commands[0].commandId, first.commandId);
      assert.ok(
        Object.isFrozen(intent.commands) && Object.isFrozen(intent.commands[0]),
      );
      assert.equal(intent.before.cards, 0);
      assert.equal(intent.after.cards, 1);
      assert.ok(
        Object.isFrozen(intent.before) && Object.isFrozen(intent.after),
      );
      assert.equal(intent.commands[0].operation, "ADD_CARD");
      assert.ok(Object.isFrozen(intent));
    }

    const beforeRetry = counter.calls.length;
    const replay = await send(first);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.seq, saved.body.seq);
    const conflict = await send({
      ...first,
      action: { ...first.action, title: "Changed" },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "idempotency_conflict");
    assert.equal(counter.calls.length, beforeRetry);
    assert.deepEqual(await snapshot(boardId), one);

    // The test-only unique constraint fails at commit, after policy evaluation.
    const rejected = card("First");
    const error = await send(rejected);
    assert.equal(error.status, 500);
    assert.deepEqual(await snapshot(boardId), one);
    if (host.mode === "extended") {
      const attempt = counter.calls.at(-1);
      assert.equal(attempt?.intent.commands[0].commandId, rejected.commandId);
      assert.equal(attempt?.used, 2);
      assert.equal(attempt?.decision.kind, "allow");
      const refused = await batch([card("Provisional"), card("Over limit")]);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, "limit_exceeded");
      assert.deepEqual(refused.body.details, {
        quota: {
          version: 1,
          metric: "cards",
          scope: "board",
          unit: "cards/board",
          used: 1,
          limit: 2,
          requested: 2,
          remaining: 1,
        },
      });
      assert.deepEqual(
        counter.calls
          .at(-1)
          ?.intent.commands.map((command) => command.before.cards),
        [1, 2],
      );
      const archive = {
        commandId: randomUUID(),
        action: {
          type: "ARCHIVE_CARD",
          boardId,
          cardId: first.action.newCardId,
          at: Date.now(),
        },
      };
      const beforeMixed = counter.calls.length;
      const fresh = card("Mixed");
      const mixed = await batch([first, fresh, archive]);
      assert.equal(mixed.status, 409);
      assert.equal(mixed.body.code, "test_archive");
      const calls = counter.calls.slice(beforeMixed);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].intent.freshCommands, 2);
      assert.deepEqual(
        calls[0].intent.commands.map((command) => command.commandId),
        [fresh.commandId, archive.commandId],
      );
      assert.equal(
        (
          await db.card.findUniqueOrThrow({
            where: { id: first.action.newCardId },
          })
        ).archivedAt,
        null,
      );
    }
    assert.deepEqual(await snapshot(boardId), one);

    const beforeRace = counter.calls.length;
    const contenders = [card("A"), card("B")];
    const results = await Promise.all(
      contenders.map((candidate) => send(candidate)),
    );
    const limited = host.mode === "extended";
    assert.deepEqual(
      results.map((r) => r.status).sort(),
      limited ? [200, 409] : [200, 200],
    );
    if (limited) {
      const refusal = results.find((r) => r.status === 409)?.body;
      assert.ok(refusal);
      assert.equal(refusal.code, "limit_exceeded");
      assert.equal(refusal.retryable, false);
      assert.deepEqual(refusal.details, {
        quota: {
          version: 1,
          metric: "cards",
          scope: "board",
          unit: "cards/board",
          used: 2,
          limit: 2,
          requested: 1,
          remaining: 0,
        },
      });
      assert.deepEqual(
        counter.calls
          .slice(beforeRace)
          .map(({ intent }) => intent.before.cards),
        [1, 2],
      );
    } else assert.equal(counter.calls.length, calls);

    const winners = contenders.filter(
      (_, index) => results[index].status === 200,
    );
    const final = await snapshot(boardId);
    assert.equal(final.used, limited ? 2 : 0);
    assert.equal(final.cards, one.cards + winners.length);
    assert.equal(final.commands, one.commands + winners.length);
    assert.equal(final.keys, one.keys + winners.length);
    const committed = [first, ...winners];
    const ids = committed.map((c) => c.commandId).sort();
    const cards = await db.card.findMany({
      where: { column: { boardId } },
      select: { id: true },
    });
    assert.deepEqual(
      cards.map((c) => c.id).sort(),
      committed.map((c) => c.action.newCardId).sort(),
    );
    const where = { boardId, id: { in: ids } };
    assert.equal(await db.command.count({ where }), ids.length);
    assert.equal(await db.commandKey.count({ where }), ids.length);
    assert.equal((await send(fence)).status, 200);
    assert.deepEqual((await events).sort(), ids);
  } finally {
    stop.abort();
    await server.close();
  }
}

test("installed packages enforce the write contract without a source checkout", async (t) => {
  assert.equal(
    process.env.DATABASE_URL,
    "postgresql://consumer:local-test-only@127.0.0.1:5432/consumer_test",
  );
  process.env.JWT_SECRET = randomBytes(48).toString("hex");
  for (const path of [
    "@janosik/runtime/dist/bootstrap",
    "@janosik/sdk/dist/capabilities",
  ]) {
    assert.throws(() => require.resolve(path), {
      code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
    });
  }
  execFileSync("./node_modules/.bin/prisma", ["migrate", "deploy"]);
  t.after(() => db.$disconnect());
  await db.$executeRaw`CREATE TABLE "TestUsage" ("boardId" text PRIMARY KEY, used integer NOT NULL)`;
  await db.$executeRaw`ALTER TABLE "Card" ADD CONSTRAINT test_failure UNIQUE ("columnId", title) DEFERRABLE INITIALLY DEFERRED`;
  await t.test("extended mode", () => exercise(extended));
  await t.test("standalone mode", () => exercise({ mode: "standalone" }));
});

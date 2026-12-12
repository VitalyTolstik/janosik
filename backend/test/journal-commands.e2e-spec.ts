import { randomUUID } from "node:crypto";
import { hash } from "argon2";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { JournalHistoryService } from "@/common/journal-history.service";
import { entityRef } from "@/common/journal-entities";
import { DemoService } from "@/admin/demo.service";
import { inWorker, workerTrace } from "@/ops/queue-journal";
import { wipeAll } from "./support/wipe";

describe("Journal command boundaries", () => {
  let app: INestApplication;
  let db: PrismaService;
  let history: JournalHistoryService;
  let admin: string, adminId: string, user: string, userId: string;
  const server = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: "Bearer " + token });
  const board = async () => {
    const { body } = await server()
      .post("/api/v1/boards")
      .set(bearer(user))
      .send({ title: "Journal" })
      .expect(201);
    return body.id as string;
  };
  async function seed(issueKey?: string) {
    const boardId = await board(),
      columnId = randomUUID();
    await db.column.create({
      data: { boardId, id: columnId, title: "private", position: 0 },
    });
    const cards = [randomUUID(), randomUUID(), randomUUID()];
    await db.card.createMany({
      data: cards.map((id, position) => ({
        id,
        columnId,
        title: "private",
        position,
        issueKey: position === 0 ? issueKey : undefined,
      })),
    });
    return { boardId, cards, columnId };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    db = app.get(PrismaService);
    history = app.get(JournalHistoryService);
    await wipeAll(db);
    const email = "command-master@example.test",
      password = "test journal command boundaries";
    adminId = (
      await db.adminUser.create({
        data: { email, passwordHash: await hash(password), role: "OWNER" },
      })
    ).id;
    admin = (
      await server()
        .post("/api/v1/admin/auth/login")
        .send({ email, password })
        .expect(200)
    ).body.accessToken;
    const { body } = await server()
      .post("/api/v1/auth/register")
      .send({
        email: "board-owner@example.test",
        password,
        displayName: "Owner",
      })
      .expect(201);
    user = body.accessToken;
    userId = body.user.id;
  });
  afterAll(async () => {
    if (history) await history.flush();
    if (db) await wipeAll(db);
    await app?.close();
  });

  it("finds early move and patch refusals by key and ID only on the confirmed board", async () => {
    const key = "JC-407";
    const {
      boardId,
      cards: [id],
      columnId,
    } = await seed(key);
    const other = await board();
    await db.card.update({ where: { id }, data: { archivedAt: new Date() } });
    const route = (scope: string, target: string) =>
      "/api/v1/boards/" + scope + "/cards/" + target;
    const move = (scope: string, target: string) =>
      server()
        .post(route(scope, target) + "/move")
        .set(bearer(user))
        .send({});
    const failed = await move(boardId, id).expect(400);
    const refusedAdmin = await server()
      .post("/api/v1/admin/boards/" + boardId + "/commands")
      .set(bearer(admin))
      .send({
        commandId: randomUUID(),
        action: {
          type: "MOVE_CARD",
          cardId: id,
          fromColumnId: columnId,
          fromIndex: 0,
          toColumnId: columnId,
          toIndex: 1,
          at: Date.now(),
        },
      })
      .expect(409);
    const conflict = await server()
      .patch(route(boardId, id))
      .set(bearer(user))
      .send({ description: "private", expectedDescription: "mismatch" })
      .expect(409);
    await move(other, id).expect(404);
    const missing = randomUUID();
    await move(boardId, missing).expect(404);
    await history.flush();
    for (const value of [id, key]) {
      const result = await history.list({
        kind: "card",
        value,
        mode: "failures",
      });
      expect(result.records.map((r) => r.requestId).sort()).toEqual(
        [failed, conflict, refusedAdmin]
          .map((r) => r.headers["x-request-id"])
          .sort(),
      );
      expect(JSON.stringify(result)).not.toContain("private");
      expect(
        (await history.list({ kind: "card", value, mode: "changes" })).records,
      ).toHaveLength(0);
    }
    expect(
      (await history.list({ kind: "card", value: missing })).records,
    ).toHaveLength(0);
  });

  it("indexes only the board rows returned by assignments and recently deleted", async () => {
    const {
      boardId,
      cards: [first, second, deleted],
    } = await seed();
    const foreign = await seed();
    const labelId = randomUUID();
    await db.label.create({
      data: { id: labelId, boardId, name: "private", color: "red" },
    });
    await db.cardLabel.createMany({
      data: [first, second, foreign.cards[0]].map((cardId) => ({
        cardId,
        labelId,
      })),
    });
    const deletedAt = new Date();
    await db.card.update({ where: { id: deleted }, data: { deletedAt } });
    const column = await db.column.create({
      data: {
        id: randomUUID(),
        boardId,
        title: "private",
        position: 1,
        deletedAt,
      },
    });
    const comment = await db.comment.create({
      data: { cardId: first, authorId: userId, text: "private", deletedAt },
    });
    const attachment = await db.attachment.create({
      data: {
        boardId,
        cardId: second,
        uploadedById: userId,
        fileName: "private.zip",
        storedName: randomUUID(),
        mimeType: "application/zip",
        sizeBytes: 10,
        deletedAt,
      },
    });
    const read = async (path: string) =>
      (
        await server()
          .get("/api/v1/boards/" + boardId + path)
          .set(bearer(user))
          .expect(200)
      ).headers["x-request-id"] as string;
    const assignments = await read("/labels/" + labelId + "/assignments");
    const trash = await read("/deleted");
    await history.flush();
    for (const [kind, value, requestId] of [
      ["card", first, assignments],
      ["card", second, assignments],
      ["card", deleted, trash],
      ["column", column.id, trash],
      ["comment", comment.id, trash],
      ["attachment", attachment.id, trash],
    ]) {
      const result = await history.list({
        kind,
        value,
        mode: "reads",
        boardId,
      });
      expect(result.records.map((r) => r.requestId)).toContain(requestId);
      expect(JSON.stringify(result)).not.toContain("private");
    }
    const other = await history.list({
      kind: "card",
      value: foreign.cards[0],
      mode: "reads",
    });
    expect(other.records).toHaveLength(0);
  });

  it("preserves the first bulk commit through further changes, no-ops and partial failure", async () => {
    const {
      cards: [first, second, third],
    } = await seed();
    const archive = (ids: string[]) =>
      server()
        .post("/api/v1/admin/entities/cards/bulk")
        .set(bearer(admin))
        .send({ action: "archive", ids })
        .expect(201);
    const both = await archive([first, second]);
    const missing = randomUUID();
    const partial = await archive([third, first, missing]);
    expect(partial.body.failed).toEqual([missing]);
    await history.flush();
    for (const [response, outcomes] of [
      [both, ["changed", "changed"]],
      [partial, ["changed", "unchanged"]],
    ] as const) {
      const page = await history.list({
        kind: "request",
        value: response.headers["x-request-id"],
        mode: "changes",
      });
      expect(page.records).toHaveLength(1);
      expect(page.records[0].steps?.map((step) => step.outcome)).toEqual(
        outcomes,
      );
      expect(page.records[0].context?.actor).toBe("admin");
      expect(page.records[0].entities).toContainEqual(
        expect.objectContaining({
          kind: "admin",
          role: "actor",
          ref: entityRef("admin", adminId),
        }),
      );
      expect(page.records[0].entities).not.toContainEqual(
        expect.objectContaining({ kind: "user", role: "actor" }),
      );
    }
  });

  it("commits the authenticated principal before HTTP finish and recovers without duplicate writes", async () => {
    const boardId = await board(),
      commandId = randomUUID();
    const apply = () =>
      server()
        .post("/api/v1/boards/" + boardId + "/commands")
        .set(bearer(user))
        .send({
          commandId,
          action: {
            type: "RENAME_BOARD",
            boardId,
            at: Date.now(),
            title: "renamed",
          },
        })
        .expect(200);
    const finish = history.finish.bind(history);
    const held: Parameters<typeof finish>[] = [];
    const spy = jest.spyOn(history, "finish").mockImplementation((...args) => {
      if (args[1].commandId !== commandId) return finish(...args);
      held.push(args);
      return Promise.resolve();
    });
    const query = () => history.list({ kind: "command", value: commandId });
    try {
      await apply();
      await history.flush();
      expect(held).toHaveLength(1);
      const pending = await query();
      expect(pending.incomplete).toBe(true);
      expect(pending.records).toMatchObject([
        {
          event: "http.pending",
          outcome: "changed",
          context: { actor: "human" },
        },
      ]);
      expect(pending.records[0].entities).toContainEqual(
        expect.objectContaining({
          kind: "user",
          ref: entityRef("user", userId),
          role: "actor",
          boardId,
        }),
      );
    } finally {
      spy.mockRestore();
    }
    await finish(...held[0]);
    await finish(...held[0]);
    await apply();
    await history.flush();
    const recovered = await query();
    expect(recovered.incomplete).toBe(false);
    expect(recovered.records.map((r) => r.outcome)).toEqual([
      "replayed",
      "changed",
    ]);
    expect(recovered.records.map((r) => r.steps?.length)).toEqual([1, 1]);
  });

  it("finds old, unscoped HTTP and current scoped principals without borrowing other boards or targets", async () => {
    const first = await board(),
      second = await board();
    const { body } = await server()
      .post("/api/v1/users/me/tokens")
      .set(bearer(user))
      .send({ name: "history", readOnly: true })
      .expect(201);
    const read = async (id: string) =>
      (
        await server()
          .get("/api/v1/boards/" + id)
          .set(bearer(body.token))
          .expect(200)
      ).headers["x-request-id"] as string;
    const current = await read(first);
    const other = await read(second);
    await history.flush();
    for (const [kind, id] of [
      ["user", userId],
      ["token", body.apiToken.id as string],
    ] as const) {
      const ref = entityRef(kind, id);
      const old = async (scoped: boolean, role: string) => {
        const requestId = randomUUID();
        await db.journalAttempt.create({
          data: {
            requestId,
            attempt: randomUUID(),
            event: scoped ? "legacy.command" : "boards.get",
            outcome: "read",
            links: {
              create: [
                { kind: "board", ref: first, boardId: first, role: "scope" },
                { kind, ref, boardId: scoped ? first : "", role },
              ],
            },
          },
        });
        return requestId;
      };
      const historical = await old(true, "actor");
      const intermediate = await old(false, "actor");
      const target = await old(false, "target");
      const viaBoard = await history.list({ kind: "board", value: first });
      expect(
        viaBoard.records.find((r) => r.requestId === intermediate)?.entities,
      ).toContainEqual(
        expect.objectContaining({ kind, ref, boardId: first, role: "actor" }),
      );
      const distinct = await old(true, "actor");
      const attempt = await db.journalAttempt.findFirstOrThrow({
        where: { requestId: distinct },
      });
      await db.journalRelation.create({
        data: { seq: attempt.seq, kind, ref, role: "actor", boardId: "" },
      });
      const byRequest = await history.list({
        kind: "request",
        value: distinct,
      });
      expect(
        byRequest.records[0].entities.filter(
          (e) => e.kind === kind && e.role === "actor",
        ),
      ).toEqual([expect.objectContaining({ kind, ref, boardId: first })]);
      for (const value of [id, ref]) {
        const rows = await history.list({
          kind,
          value,
          boardId: first,
          mode: "reads",
        });
        const ids = rows.records.map((r) => r.requestId);
        expect(ids).toEqual(
          expect.arrayContaining([historical, intermediate, current]),
        );
        expect(
          rows.records.find((r) => r.requestId === intermediate)?.entities,
        ).toContainEqual(
          expect.objectContaining({ kind, ref, boardId: first, role: "actor" }),
        );
        expect(ids).not.toContain(target);
        expect(ids).not.toContain(other);
      }
    }
  });

  it("isolates parallel demo commands, their manifest workers and the shared job on redelivery", async () => {
    const started = await server()
      .post("/api/v1/admin/demo/start")
      .set(bearer(admin))
      .send({ users: 2, cards: 2, run: false })
      .expect(201);
    await history.flush();
    const provision = await history.list({
      kind: "request",
      value: started.headers["x-request-id"],
      mode: "changes",
    });
    expect(
      provision.records[0].steps?.filter((step) => step.type === "ADD_CARD"),
    ).toHaveLength(2);
    const demo = await db.demoRun.findFirstOrThrow({
      where: { boardId: started.body.boardId },
    });
    const { specs } = demo.manifest as unknown as {
      specs: { cardId: string; worker: string }[];
    };
    const run = () =>
      inWorker(workerTrace({ runId: demo.id }, "redis"), () =>
        app.get(DemoService).executeRun(demo.id),
      );
    expect(await run()).toBe("job_completed");
    const rows = () =>
      db.journalAttempt.findMany({
        where: { event: "demo.command" },
        include: { links: true },
      });
    const commands = await rows();
    expect(commands.length).toBeGreaterThan(2);
    expect(new Set(commands.map((c) => c.requestId)).size).toBe(1);
    expect(new Set(commands.map((c) => c.attempt)).size).toBe(commands.length);
    const workers = new Set<string>();
    for (const command of commands) {
      expect(command.actor).toBe("agent");
      expect(command.steps).toHaveLength(1);
      expect(command.links).toContainEqual(
        expect.objectContaining({ kind: "demo", role: "parent", ref: demo.id }),
      );
      const cards = command.links.filter(
        (link) => link.kind === "card" && link.role === "target",
      );
      expect(cards).toHaveLength(1);
      const spec = specs.find(
        (s) => entityRef("card", s.cardId) === cards[0].ref,
      )!;
      workers.add(spec.worker);
      expect(
        command.links.filter((link) => link.role === "actor"),
      ).toMatchObject([{ kind: "user", ref: entityRef("user", spec.worker) }]);
    }
    expect(workers.size).toBe(2);
    expect(await run()).toBe("job_skipped");
    expect(await rows()).toHaveLength(commands.length);
    await server()
      .post("/api/v1/admin/demo/stop")
      .set(bearer(admin))
      .expect(201);
  });
});

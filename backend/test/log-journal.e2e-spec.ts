import { projectHistory } from "../src/common/journal-checkpoint";
import { randomBytes, randomUUID } from "node:crypto";
import {
  ServiceUnavailableException,
  type INestApplication,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { hash } from "argon2";
import request from "supertest";
import { backfillJournal } from "@/scripts/backfill-journal";
import { JournalHistoryService } from "@/common/journal-history.service";
import {
  JOURNAL_ROUTES,
  type JournalHistoryRecord,
  JOURNAL_SESSION_HEADER,
} from "@janosik/shared";
import { RealtimeService } from "@/realtime/realtime.service";
import { PresenceService } from "@/realtime/presence.service";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { JournalService } from "@/common/journal.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

describe("Diagnostic journal HTTP contracts", () => {
  const updateRetention = jest.fn().mockResolvedValue({ ok: true });
  const recordBrowserLoss = jest.fn().mockResolvedValue(true);
  const listOwn = jest.fn();
  const push = jest.fn();
  const recordBrowser = jest.fn();
  const writeBrowserRecord = jest.fn().mockResolvedValue(true);
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: string;
  let operator: string;
  let user: string;
  let pat: string;
  let keyId: string;
  const password = "test password for journal";
  const requestId = "web_" + randomUUID();
  const first = randomBytes(32).toString("base64url");
  const second = randomBytes(32).toString("base64url");

  const server = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JournalService)
      .useValue({
        updateRetention,
        listOwn,
        push,
        recordBrowser,
        recordBrowserLoss,
        writeBrowserRecord,
      })
      .compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    await wipeAll(prisma);

    const email = "journal-admin@example.test";
    await prisma.adminUser.create({
      data: { email, role: "OWNER", passwordHash: await hash(password) },
    });
    admin = (
      await server()
        .post("/api/v1/admin/auth/login")
        .send({ email, password })
        .expect(200)
    ).body.accessToken;
    const operatorEmail = "journal-operator@example.test";
    await prisma.adminUser.create({
      data: {
        email: operatorEmail,
        role: "OPERATOR",
        passwordHash: await hash(password),
      },
    });
    operator = (
      await server()
        .post("/api/v1/admin/auth/login")
        .send({ email: operatorEmail, password })
        .expect(200)
    ).body.accessToken;
    user = (
      await server()
        .post("/api/v1/auth/register")
        .send({
          email: "journal-user@example.test",
          password,
          displayName: "Journal User",
        })
        .expect(201)
    ).body.accessToken;
    const token = (
      await server()
        .post("/api/v1/users/me/tokens")
        .set(bearer(user))
        .send({ name: "journal", readOnly: true })
        .expect(201)
    ).body;
    pat = token.token;
    keyId = token.apiToken.id;
  });

  afterAll(async () => {
    if (prisma) await wipeAll(prisma);
    await app?.close();
  });

  it("describes scoped card misses without changing public errors or logging raw input", async () => {
    const { body: board } = await server()
      .post("/api/v1/boards")
      .set(bearer(user))
      .send({ title: "Journal board" })
      .expect(201);
    const id = randomUUID();
    for (const [path, lookup, conditional] of [
      ["JC-129", { reason: "key_as_id", key: "JC-129" }, false],
      ["JC-129", { reason: "key_as_id", key: "JC-129" }, true],
      [id, { reason: "id_not_found", id }, false],
      ["jnk_private", { reason: "id_not_found" }, false],
      ["by-key/jc-129", { reason: "key_not_found", key: "JC-129" }, false],
      [
        "by-key/JC-00000000000000000000000129",
        { reason: "key_not_found" },
        false,
      ],
      ["by-key/jnk_private", { reason: "invalid_key" }, false],
    ] as const) {
      const req = server()
        .get(`/api/v1/boards/${board.id}/cards/${path}`)
        .set(bearer(user));
      if (conditional) req.set("If-None-Match", "*");
      const { body } = await req.expect(404);
      expect(body.code).toBe("not_found");
      expect(body).not.toHaveProperty("context");
      expect(JSON.stringify(body)).not.toMatch(/JC-129|jnk_private|key_as_id/);
      const event = push.mock.calls.find(
        ([row]) => row.requestId === body.requestId,
      )?.[0];
      expect(event).toMatchObject({
        event: "cards.get",
        status: 404,
        code: "not_found",
        context: { actor: "human", boardId: board.id, cardLookup: lookup },
      });
      expect(JSON.stringify(event)).not.toContain("jnk_private");
    }
    const { body } = await server()
      .get("/api/v1/boards/missing/cards/JC-129")
      .set(bearer(user))
      .expect(404);
    const denied = push.mock.calls.find(
      ([row]) => row.requestId === body.requestId,
    )?.[0];
    expect(denied.context).not.toHaveProperty("cardLookup");
    expect(denied.context).not.toHaveProperty("boardId", "missing");
  });

  it("records only committed children on cascade delete and restore", async () => {
    const boardId = (
      await server()
        .post("/api/v1/boards")
        .set(bearer(user))
        .send({ title: "Cascade history" })
        .expect(201)
    ).body.id as string;
    const columnId = randomUUID(),
      live = randomUUID(),
      old = randomUUID();
    await prisma.column.create({
      data: { boardId, id: columnId, title: "Column", position: 0 },
    });
    await prisma.card.createMany({
      data: [
        { columnId, id: live, title: "Current", position: 0 },
        {
          columnId,
          id: old,
          title: "Prior",
          position: 1,
          deletedAt: new Date(1000),
        },
      ],
    });
    const remove = await server()
      .delete("/api/v1/boards/" + boardId)
      .set(bearer(user))
      .expect(200);
    const restore = await server()
      .post("/api/v1/admin/entities/boards/" + boardId + "/restore")
      .set(bearer(admin))
      .expect(201);
    const adminRemove = () =>
      server()
        .delete("/api/v1/admin/boards/" + boardId)
        .set(bearer(admin));
    const bulk = (action: string) =>
      server()
        .post("/api/v1/admin/entities/boards/bulk")
        .set(bearer(admin))
        .send({ ids: [boardId], action })
        .expect(201);
    const removedByAdmin = await adminRemove().expect(200);
    const stamp = async () =>
      (await prisma.board.findUniqueOrThrow({ where: { id: boardId } }))
        .deletedAt;
    const original = await stamp();
    expect(original).not.toBeNull();
    await adminRemove().expect(409);
    expect((await bulk("delete")).body.affected).toBe(0);
    expect(await stamp()).toEqual(original);
    const restoredByAdmin = await bulk("restore");
    const removedBulk = await bulk("delete");
    const restoredBulk = await bulk("restore");
    expect(
      (await prisma.card.findUniqueOrThrow({ where: { id: live } })).deletedAt,
    ).toBeNull();
    const history = app.get(JournalHistoryService);
    await history.flush();
    const ids = [
      restore,
      remove,
      removedByAdmin,
      restoredByAdmin,
      removedBulk,
      restoredBulk,
    ].map((r) => r.headers["x-request-id"]);
    for (const [kind, value] of [
      ["card", live],
      ["column", columnId],
    ] as const) {
      const rows = await history.list({ kind, value, mode: "changes" });
      expect(rows.records.map((r) => r.requestId).sort()).toEqual(
        [...ids].sort(),
      );
    }
    expect(
      (await history.list({ kind: "card", value: old })).records,
    ).toHaveLength(0);
  });

  it("separates active SSE from presence in the admin snapshot", async () => {
    const realtime = app.get(RealtimeService);
    const presence = jest
      .spyOn(app.get(PresenceService), "totalSessions")
      .mockReturnValue(7);
    const stream = realtime.reserveUserSubscriber("snapshot");
    try {
      expect(stream.ok).toBe(true);
      const snapshot = () =>
        server()
          .get("/api/v1/admin/observability")
          .set(bearer(admin))
          .expect(200);
      const live = await snapshot();
      expect(live.body.jobs.realtime).toMatchObject({
        clients: 1,
        presenceSessions: 7,
        sampledAt: expect.any(Number),
        samples: expect.any(Array),
      });
      if (stream.ok) stream.release();
      expect((await snapshot()).body.jobs.realtime.clients).toBe(0);
    } finally {
      if (stream.ok) stream.release();
      presence.mockRestore();
    }
  });

  it("measures PostgreSQL history independently of the SQLite collector", async () => {
    const { JournalCapacityService } =
      await import("@/admin/journal-capacity.service");
    const result = await app.get(JournalCapacityService).read();
    expect(result?.historyBytes).toBeGreaterThan(0);
    expect(result?.queueBytes).toBeGreaterThan(0);
  });

  it("keeps a single history across card creation, reads and a move, with a separate request per attempt", async () => {
    const timeline = "/api/v1/admin/observability/logs/history";
    const boardId = (
      await server()
        .post("/api/v1/boards")
        .set(bearer(user))
        .send({ title: "History test" })
        .expect(201)
    ).body.id as string;
    const boardUrl = "/api/v1/boards/" + boardId;
    const cardId = randomUUID(),
      source = randomUUID(),
      destination = randomUUID();
    const apply = (
      action: Record<string, unknown>,
      commandId: string = randomUUID(),
      versions?: Record<string, number>,
    ) =>
      server()
        .post(boardUrl + "/commands")
        .set(bearer(user))
        .send({
          commandId,
          action: { ...action, boardId, at: Date.now() },
          ifMatchVersions: versions,
        });
    for (const newColumnId of [source, destination]) {
      await apply({
        type: "ADD_COLUMN",
        newColumnId,
        title: "private column",
      }).expect(200);
    }
    const created = await apply(
      {
        type: "ADD_CARD",
        newCardId: cardId,
        columnId: source,
        title: "private title",
      },
      "sync:12",
    ).expect(200);
    const key = created.body.issueKeys[cardId] as string;
    const move = {
      type: "MOVE_CARD",
      cardId,
      fromColumnId: source,
      toColumnId: destination,
      fromIndex: 0,
      toIndex: 0,
      at: Date.now(),
    };
    const command = randomUUID();
    const operationId = randomUUID();
    const read = await server()
      .get(boardUrl + "/cards/" + cardId)
      .set("X-Operation-Id", operationId)
      .set(bearer(user))
      .expect(200);
    const conflict = await apply(move, randomUUID(), {
      ["card:" + cardId]: 999,
    }).expect(409);
    const moved = await apply(move, command).expect(200);
    const list = await server()
      .get(boardUrl + "/cards")
      .query({ columnId: destination })
      .set(bearer(user))
      .expect(200);
    const ids = [created, read, conflict, moved, list].map(
      (r) => r.headers["x-request-id"],
    );
    expect(new Set(ids).size).toBe(5);
    await app.get(JournalHistoryService).flush();
    const query = (kind: string, value: string, mode?: string) =>
      server().get(timeline).set(bearer(admin)).query({ kind, value, mode });
    const { body } = await query("card", key).expect(200);
    const rows: JournalHistoryRecord[] = body.records;
    expect(rows.map((r) => r.requestId)).toEqual(ids.slice().reverse());
    expect(rows.map((r) => r.outcome)).toEqual([
      "read",
      "changed",
      "failed",
      "read",
      "changed",
    ]);
    expect(rows[1].steps).toMatchObject([
      { type: "MOVE_CARD", outcome: "changed", command },
    ]);
    expect(rows[1].entities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "column",
          role: "source",
          ref: source,
        }),
        expect.objectContaining({
          kind: "column",
          role: "destination",
          ref: destination,
        }),
        expect.objectContaining({ kind: "command", ref: command }),
      ]),
    );
    expect(JSON.stringify(body)).not.toMatch(/private title|private column/);
    for (const value of [source, destination]) {
      const page = await query("column", value).expect(200);
      expect(page.body.records).toContainEqual(
        expect.objectContaining({ requestId: ids[3] }),
      );
    }
    expect((await query("card", cardId, "changes")).body.records).toHaveLength(
      2,
    );
    expect((await query("request", ids[2])).body.records).toHaveLength(1);
    const operation = rows[3].entities.find((r) => r.kind === "operation")!;
    expect(operation.ref).toMatch(/^ref_[0-9a-f]{40}$/);
    await server()
      .get(boardUrl + "/cards/" + cardId)
      .set("X-Operation-Id", operationId)
      .set(bearer(admin))
      .expect(401);
    await app.get(JournalHistoryService).flush();
    expect(
      (await query("operation", operation.ref)).body.records.map(
        (r: JournalHistoryRecord) => r.requestId,
      ),
    ).toEqual([ids[1]]);
    const delta = await server()
      .get(boardUrl + "/commands")
      .query({ since: 0 })
      .set(bearer(user))
      .expect(200);
    const search = await server()
      .get(boardUrl + "/search")
      .query({ q: key, includeMatches: "0" })
      .set(bearer(user))
      .expect(200);
    const summary = await server()
      .get(boardUrl + "/summary")
      .set(bearer(user))
      .expect(200);
    const faces = await server()
      .get(boardUrl + "/search/cards")
      .query({ cardId })
      .set(bearer(user))
      .expect(200);
    const details = await server()
      .get(boardUrl + "/cards")
      .query({ ids: cardId, detail: "full" })
      .set(bearer(user))
      .expect(200);
    await app.get(JournalHistoryService).flush();
    const reads = (await query("card", key, "reads")).body.records;
    for (const r of [delta, search, summary, faces, details])
      expect(reads).toContainEqual(
        expect.objectContaining({ requestId: r.headers["x-request-id"] }),
      );
    const replay = await apply(move, command).expect(200);
    await app.get(JournalHistoryService).flush();
    const history = await query("card", key).expect(200);
    expect(history.body.records[0]).toMatchObject({
      outcome: "replayed",
      requestId: replay.headers["x-request-id"],
    });
    expect((await query("card", key, "changes")).body.records).toHaveLength(2);
    await server()
      .get(timeline)
      .set(bearer(user))
      .query({ kind: "card", value: key })
      .expect(401);
    await server()
      .get(timeline)
      .set(bearer(pat))
      .query({ kind: "card", value: key })
      .expect(401);
    await query("card", "jnk_private").expect(400);
    const commandRef = push.mock.calls.find(
      ([row]) => row.requestId === ids[0],
    )?.[0].commandId;
    expect(commandRef).toMatch(/^cmd:[0-9a-f]{40}$/);
    for (const id of ["sync:12", commandRef]) {
      const matches = await query("command", id).expect(200);
      expect(
        matches.body.records.map((r: JournalHistoryRecord) => r.requestId),
      ).toEqual([delta.headers["x-request-id"], ids[0]]);
      expect(JSON.stringify(matches.body)).not.toContain("sync:12");
    }
    const share = (
      await server()
        .post(boardUrl + "/shares")
        .set(bearer(user))
        .send({ mode: "snapshot", includeComments: true })
        .expect(201)
    ).body;
    const publicRead = await server()
      .get("/api/v1/share/" + share.token + "/cards/" + cardId + "/comments")
      .expect(200);
    const masterRead = await server()
      .get("/api/v1/admin/cards/" + cardId + "/detail")
      .set(bearer(admin))
      .expect(200);
    const masterArchive = await server()
      .post("/api/v1/admin/cards/" + cardId + "/archive")
      .set(bearer(admin))
      .expect(201);
    await app.get(JournalHistoryService).flush();
    const publicId = publicRead.headers["x-request-id"];
    const updated = await query("card", key).expect(200);
    const latest: JournalHistoryRecord[] = updated.body.records;
    expect(latest.map((r) => r.requestId)).toEqual(
      expect.arrayContaining([
        publicId,
        masterRead.headers["x-request-id"],
        masterArchive.headers["x-request-id"],
      ]),
    );
    expect(
      latest.find((r) => r.requestId === publicId)?.entities,
    ).toContainEqual(
      expect.objectContaining({ kind: "share", ref: share.id, boardId }),
    );
    expect(JSON.stringify(updated.body)).not.toContain(share.token);
    expect(
      (await query("request", publicId).query({ boardId: randomUUID() })).body
        .records,
    ).toHaveLength(0);
    expect(
      (await query("request", publicId).query({ boardId })).body.records,
    ).toHaveLength(1);
    expect(
      (await query("request", "trace.123").expect(200)).body.records,
    ).toHaveLength(0);
    const literal = await apply(
      {
        type: "ADD_CARD",
        newCardId: "JC-007",
        columnId: source,
        title: "Other",
      },
      "sync.12",
    ).expect(200);
    await app.get(JournalHistoryService).flush();
    for (const [kind, value] of [
      ["card", "id:JC-007"],
      ["command", "sync.12"],
    ]) {
      const result = await query(kind, value).expect(200);
      expect(
        result.body.records.map((r: JournalHistoryRecord) => r.requestId),
      ).toEqual([literal.headers["x-request-id"]]);
    }
  });

  it("replays links against the original destination even after removal and reuse", async () => {
    const { body: board } = await server()
      .post("/api/v1/boards")
      .set(bearer(user))
      .send({ title: "Link history" })
      .expect(201);
    const url = "/api/v1/boards/" + board.id;
    const apply = (action: object, commandId: string = randomUUID()) =>
      server()
        .post(url + "/commands")
        .set(bearer(user))
        .send({
          commandId,
          action: { ...action, boardId: board.id, at: Date.now() },
        })
        .expect(200);
    const [columnId, nextColumn, cardId, original, other, linkId] = Array.from(
      { length: 6 },
      () => randomUUID(),
    );
    for (const newColumnId of [columnId, nextColumn])
      await apply({ type: "ADD_COLUMN", newColumnId, title: "List" });
    for (const newCardId of [cardId, original, other])
      await apply({ type: "ADD_CARD", newCardId, columnId, title: "Card" });
    const add = {
      type: "ADD_CARD_LINK",
      cardId,
      linkId,
      targetCardId: original,
      linkType: "relates_to",
    };
    const remove = { ...add, type: "REMOVE_CARD_LINK", targetCardId: other };
    const createId = randomUUID(),
      removeId = randomUUID();
    await apply(add, createId);
    const deletion = await apply(remove, removeId);
    await apply({ ...add, targetCardId: other });
    const replayAdd = await apply(add, createId);
    const replayRemove = await apply(remove, removeId);
    const commandId = randomUUID();
    const move = () =>
      server()
        .post(url + "/cards/" + cardId + "/move")
        .set(bearer(user))
        .send({ commandId, toColumnId: nextColumn })
        .expect(200);
    await move();
    const replayMove = await move();
    await app.get(JournalHistoryService).flush();
    const history = async (value: string) => {
      const { body } = await server()
        .get("/api/v1/admin/observability/logs/history")
        .set(bearer(admin))
        .query({ kind: "request", value })
        .expect(200);
      expect(JSON.stringify(body)).not.toContain("removedLink");
      return body.records[0] as JournalHistoryRecord;
    };
    for (const response of [deletion, replayAdd, replayRemove]) {
      const item = await history(response.headers["x-request-id"]);
      expect(item.outcome).toBe(response === deletion ? "changed" : "replayed");
      expect(item.entities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "card", ref: cardId }),
          expect.objectContaining({
            kind: "card",
            role: "destination",
            ref: original,
          }),
          expect.objectContaining({ kind: "link", ref: linkId }),
        ]),
      );
      expect(item.entities.some((r) => r.ref === other)).toBe(false);
    }
    const moved = await history(replayMove.headers["x-request-id"]);
    expect(moved).toMatchObject({
      outcome: "replayed",
      steps: [{ command: commandId, type: "MOVE_CARD", outcome: "replayed" }],
    });
    expect(moved.entities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "column",
          role: "source",
          ref: columnId,
        }),
        expect.objectContaining({
          kind: "column",
          role: "destination",
          ref: nextColumn,
        }),
      ]),
    );
  });

  it("indexes membership and profile writes only after a confirmed change", async () => {
    const registration = await server()
      .post("/api/v1/auth/register")
      .send({
        email: "ep16-check@example.test",
        password,
        displayName: "History member",
      })
      .expect(201);
    const {
      user: { id: userId },
      accessToken,
    } = registration.body;
    const owner = bearer(user),
      member = bearer(accessToken);
    const boardId = (
      await server()
        .post("/api/v1/boards")
        .set(owner)
        .send({ title: "Lifecycle" })
        .expect(201)
    ).body.id as string;
    const path = "/api/v1/boards/" + boardId + "/members/";
    const add = () =>
      prisma.boardMember.create({
        data: { boardId, userId, acceptedAt: new Date() },
      });
    await add();
    const left = await server()
      .delete(path + "me")
      .set(member)
      .expect(200);
    const repeated = await server()
      .delete(path + "me")
      .set(member)
      .expect(200);
    await add();
    const removed = await server()
      .delete(path + userId)
      .set(owner)
      .expect(200);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lskAAAAASUVORK5CYII=",
      "base64",
    );
    const avatar = await server()
      .patch("/api/v1/users/me/avatar")
      .set(member)
      .attach("file", png, "sensitive.png")
      .expect(200);
    const view = await server()
      .get("/api/v1/users/" + userId + "/avatar")
      .set(owner)
      .expect(200);
    const updated = await server()
      .post("/api/v1/auth/password")
      .set(member)
      .send({
        currentPassword: password,
        newPassword: "replacement password 29",
      })
      .expect(200);
    await app.get(JournalHistoryService).flush();
    const get = (r: { headers: Record<string, string> }) =>
      prisma.journalAttempt.findFirstOrThrow({
        where: { requestId: r.headers["x-request-id"] },
        include: { links: true },
      });
    for (const result of [left, removed]) {
      const row = await get(result);
      expect(row.outcome).toBe("changed");
      expect(row.links).toContainEqual(
        expect.objectContaining({ kind: "board", ref: boardId }),
      );
    }
    expect((await get(repeated)).outcome).not.toBe("changed");
    const write = await get(avatar);
    expect(write.outcome).toBe("changed");
    const ref = write.links.find((link) => link.kind === "avatar")?.ref;
    expect(ref).toMatch(/^ref_/);
    expect((await get(view)).links).toContainEqual(
      expect.objectContaining({ kind: "avatar", ref }),
    );
    expect((await get(updated)).outcome).toBe("changed");
  });

  it("joins delayed API evidence to browser failures only for the same attempt", async () => {
    const attempt = randomUUID();
    const res = await server()
      .get("/api/v1/auth/me")
      .set(bearer(user))
      .set("X-Attempt-Id", attempt)
      .expect(200);
    const history = app.get(JournalHistoryService);
    await history.flush();
    const requestId = res.headers["x-request-id"] as string;
    const api = await prisma.journalAttempt.findFirstOrThrow({
      where: { requestId, source: "api" },
    });
    expect(api.clientPair).toBeTruthy();
    await prisma.journalAttempt.update({
      where: { seq: api.seq },
      data: { clientPair: null },
    });
    const incidents = ["web_" + randomUUID(), "web_" + randomUUID()];
    for (const [index, id] of incidents.entries()) {
      const projection = projectHistory({
        time: Date.now(),
        id: "1:2:3",
        requestId: id,
        source: "browser",
        event: "browser.network",
        level: "warn",
        status: 200,
        attemptId: index ? randomUUID() : attempt,
        responseRequestId: requestId,
      });
      await prisma.journalAttempt.create({
        data: {
          requestId: id,
          attempt: randomUUID(),
          clientPair: projection.pair,
          source: "browser",
          event: "browser.network",
          level: "warn",
          outcome: "failed",
        },
      });
    }
    const query = { kind: "request", value: requestId, mode: "failures" };
    expect((await history.list(query)).records).toHaveLength(0);
    await prisma.journalAttempt.update({
      where: { seq: api.seq },
      data: { clientPair: api.clientPair, status: null },
    });
    expect((await history.list(query)).records).toHaveLength(0);
    await prisma.journalAttempt.update({
      where: { seq: api.seq },
      data: { status: api.status },
    });
    const result = await history.list(query);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      requestId: incidents[0],
      source: "browser",
      upstreamRequestId: requestId,
    });
    expect(JSON.stringify(result)).not.toContain(api.clientPair);
    const gatewayId = randomUUID(),
      webId = "web_" + randomUUID();
    const browser = projectHistory({
      time: Date.now(),
      id: "1:2:3",
      requestId: webId,
      source: "browser",
      event: "browser.network",
      level: "warn",
      status: 200,
      attemptId: attempt,
      responseRequestId: gatewayId,
    });
    await prisma.journalAttempt.create({
      data: {
        requestId: webId,
        attempt: randomUUID(),
        clientPair: browser.pair,
        source: "browser",
        event: "browser.network",
        level: "warn",
        outcome: "failed",
      },
    });
    const clientQuery = { ...query, value: gatewayId };
    expect((await history.list(clientQuery)).records).toHaveLength(0);
    await prisma.journalAttempt.create({
      data: {
        attempt: randomUUID(),
        requestId: gatewayId,
        parentRequestId: requestId,
        source: "proxy",
        event: "proxy.gateway",
        status: 200,
        outcome: "read",
      },
    });
    expect(
      (await history.list(clientQuery)).records.map((r) => r.requestId),
    ).toEqual([webId]);
  });

  it("disambiguates the same epic key on two boards", async () => {
    const boards: string[] = [];
    for (const name of ["Alpha", "Beta"]) {
      const { body } = await server()
        .post("/api/v1/boards")
        .set(bearer(user))
        .send({ title: name })
        .expect(201);
      boards.push(body.id);
      await prisma.epic.create({
        data: { id: randomUUID(), boardId: body.id, title: "First" },
      });
      await server()
        .get("/api/v1/boards/" + body.id)
        .set(bearer(user))
        .expect(200);
    }
    await app.get(JournalHistoryService).flush();
    const find = () =>
      server()
        .get("/api/v1/admin/observability/logs/history")
        .set(bearer(admin))
        .query({ kind: "epic", value: "EP-1" });
    const choices = await find().expect(200);
    expect(choices.body.records).toEqual([]);
    expect(choices.body.boards).toEqual(expect.arrayContaining(boards));
    for (const boardId of boards) {
      const result = await find().query({ boardId }).expect(200);
      expect(result.body.records).toHaveLength(1);
      expect(result.body.records[0].entities).toContainEqual(
        expect.objectContaining({ kind: "epic", key: "EP-1", boardId }),
      );
    }
  });

  it("keeps both dry-run aliases out of the history of imported boards", async () => {
    const source = await server()
      .post("/api/v1/boards")
      .set(bearer(user))
      .send({ title: "Import preview" })
      .expect(201);
    const exported = await server()
      .get("/api/v1/boards/" + source.body.id + "/export")
      .set(bearer(user))
      .expect(200);
    const envelope =
      exported.body?.app === "janosik"
        ? exported.body
        : JSON.parse(exported.text);
    const count = await prisma.board.count();
    const previews = [];
    for (const dryRun of ["1", "true"]) {
      const res = await server()
        .post("/api/v1/boards/import")
        .set(bearer(user))
        .query({ dryRun })
        .send(envelope)
        .expect(200);
      const requestId = res.headers["x-request-id"];
      previews.push(requestId);
      const matched = push.mock.calls.filter(
        ([row]) => row.requestId === requestId,
      );
      expect(matched).toHaveLength(1);
      expect(matched[0][0]).toMatchObject({
        event: "boards.import_preview",
        context: { mode: "preview", count: 1, withinLimit: true },
      });
    }
    expect(await prisma.board.count()).toBe(count);
    const actual = await server()
      .post("/api/v1/boards/import")
      .set(bearer(user))
      .send(envelope)
      .expect(201);
    expect(await prisma.board.count()).toBe(count + 1);
    await app.get(JournalHistoryService).flush();
    const rows = await prisma.journalAttempt.findMany({
      where: { requestId: { in: previews } },
      include: { links: true },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.outcome).toBe("preview");
      expect(row.links.some((l) => l.kind === "board")).toBe(false);
    }
    const change = await prisma.journalAttempt.findFirstOrThrow({
      where: { requestId: actual.headers["x-request-id"] },
      include: { links: true },
    });
    expect(change.outcome).not.toBe("preview");
    expect(change.links).toContainEqual(
      expect.objectContaining({ kind: "board", ref: actual.body[0].id }),
    );
  });

  it("accounts for successful health probes, early parser failures, unknown routes, HEAD and OPTIONS", async () => {
    const replies = [
      await server().get("/api/v1/health/ready"),
      await server().head("/api/v1/health/ready"),
      await server().options("/api/v1/health/ready"),
      await server()
        .post("/api/v1/auth/login")
        .set("Content-Type", "application/json")
        .send("{")
        .expect(400),
      await server().get("/api/v1/not-a-route").expect(404),
      await server().get("/api/v1/admin/users").expect(401),
      await server().get("/unmatched-static-path"),
    ];
    await app.get(JournalHistoryService).flush();
    const ids = replies.map((r) => r.headers["x-request-id"]);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(replies.length);
    for (const response of replies) {
      const requestId = response.headers["x-request-id"];
      expect(
        push.mock.calls.filter(([r]) => r.requestId === requestId),
      ).toHaveLength(1);
      const rows = await prisma.journalAttempt.findMany({
        where: { requestId },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe(response.status);
      expect(rows[0].actor).toBe("anonymous");
    }
  });

  it("uses safe route templates and links only an accepted board restore", async () => {
    const owner = bearer(user);
    const title = "Private board trash marker";
    const created = await server()
      .post("/api/v1/boards")
      .set(owner)
      .send({ title })
      .expect(201);
    const id: string = created.body.id;
    await server()
      .delete("/api/v1/boards/" + id)
      .set(owner)
      .expect(200);
    const list = await server()
      .get("/api/v1/boards/deleted")
      .set(owner)
      .expect(200);
    const { revision } = list.body.items.find(
      (item: { id: string }) => item.id === id,
    );
    const restore = (value: number) =>
      server()
        .post("/api/v1/boards/deleted/" + id + "/restore")
        .set(owner)
        .send({ revision: value });
    const rejected = await restore(revision + 1).expect(409);
    const restored = await restore(revision).expect(200);
    await app.get(JournalHistoryService).flush();
    const get = (response: { headers: Record<string, string> }) =>
      prisma.journalAttempt.findFirstOrThrow({
        where: { requestId: response.headers["x-request-id"] },
        include: { links: true },
      });
    const [listed, stale, success] = await Promise.all(
      [list, rejected, restored].map(get),
    );
    expect(listed).toMatchObject({
      route: "boards/deleted",
      event: "boards.get",
    });
    for (const row of [stale, success]) {
      expect(row).toMatchObject({
        route: "boards/deleted/:id/restore",
        event: "boards.post",
      });
    }
    expect(stale.links.some((link) => link.kind === "board")).toBe(false);
    expect(success.links).toContainEqual(
      expect.objectContaining({ kind: "board", ref: id, role: "scope" }),
    );
    for (const { requestId } of [listed, stale, success]) {
      const entries = push.mock.calls.filter(
        ([row]) => row.requestId === requestId,
      );
      expect(entries).toHaveLength(1);
      expect(JSON.stringify(entries)).not.toContain(title);
    }
  });

  it("matches the registered templates in the running Express router", () => {
    const router = app.getHttpAdapter().getInstance().router as {
      stack: Array<{
        route?: { path: string | string[]; methods: Record<string, boolean> };
      }>;
    };
    const registered = new Set<string>();
    for (const layer of router.stack) {
      const route = layer.route;
      if (!route) continue;
      for (const path of [route.path].flat()) {
        if (!path.startsWith("/api/v1/")) continue;
        for (const [method, active] of Object.entries(route.methods))
          if (active)
            registered.add(method.toUpperCase() + " " + path.slice(8));
      }
    }
    expect([...registered].sort()).toEqual([...JOURNAL_ROUTES].sort());
  });

  it("indexes available pre-migration facts once without fabricating a request or copying content", async () => {
    const board = (
      await server()
        .post("/api/v1/boards")
        .set(bearer(user))
        .send({ title: "Legacy" })
        .expect(201)
    ).body;
    const owner = await prisma.user.findUniqueOrThrow({
      where: { email: "journal-user@example.test" },
    });
    const marker = await prisma.journalRegistry.findUniqueOrThrow({
      where: { id: 1 },
    });
    const base = {
      boardId: board.id,
      actorId: owner.id,
      createdAt: new Date(marker.startedAt.getTime() - 2000),
    };
    const legacy = await prisma.activity.create({
      data: {
        ...base,
        type: "member_invited",
        actorType: "agent",
        details: { text: "legacy private" },
      },
    });
    const id = randomUUID();
    await prisma.command.create({
      data: {
        ...base,
        id,
        type: "ADD_CARD",
        actorType: "admin",
        payload: { title: "legacy private" },
        result: {},
        touches: ["card:private-legacy-id"],
      },
    });
    const report = await backfillJournal(prisma);
    expect(report.commands).toBeGreaterThan(0);
    const history = app.get(JournalHistoryService);
    expect(
      (await history.list({ kind: "command", value: id })).records,
    ).toHaveLength(0);
    await backfillJournal(prisma, true);
    const indexed = await history.list({ kind: "command", value: id });
    expect(indexed.records[0].entities).not.toContainEqual(
      expect.objectContaining({ kind: "admin", role: "actor" }),
    );
    const master = await prisma.adminUser.findUniqueOrThrow({
      where: { email: "journal-admin@example.test" },
    });
    const { seq } = await prisma.command.findFirstOrThrow({ where: { id } });
    const audit = {
      action: "board.command",
      targetType: "board",
      targetId: board.id,
      adminId: master.id,
      adminEmail: master.email,
      details: { commandId: id, seq: Number(seq) },
    };
    await prisma.adminAuditLog.create({ data: audit });
    await backfillJournal(prisma, true);
    await backfillJournal(prisma, true);
    const commands = await history.list({
      kind: "card",
      value: "private-legacy-id",
    });
    expect(commands.records).toMatchObject([
      {
        schemaVersion: 0,
        event: "legacy.command",
        context: { actor: "admin" },
        outcome: "changed",
        steps: [{ type: "ADD_CARD", command: id }],
      },
    ]);
    expect(commands.records[0].requestId).toBeUndefined();
    expect(
      commands.records[0].entities.filter(
        (r) => r.kind === "admin" && r.role === "actor",
      ),
    ).toHaveLength(1);
    await prisma.adminAuditLog.create({ data: audit });
    await backfillJournal(prisma, true);
    expect(
      (await history.list({ kind: "command", value: id })).records[0].entities,
    ).not.toContainEqual(
      expect.objectContaining({ kind: "admin", role: "actor" }),
    );
    expect(commands.records[0].entities).not.toContainEqual(
      expect.objectContaining({ kind: "user", role: "actor" }),
    );
    const activities = await history.list({
      kind: "activity",
      value: legacy.id,
    });
    expect(activities.records).toMatchObject([
      {
        schemaVersion: 0,
        event: "legacy.activity",
        context: { actor: "agent" },
      },
    ]);
    expect(JSON.stringify({ commands, activities })).not.toMatch(
      /legacy private|private-legacy-id/,
    );
  });
  it("preserves the ledger at the outbox boundary and counts exhausted slots across retries", async () => {
    const db = app.get(PrismaService);
    await db.$transaction(async (tx) => {
      const before = await tx.journalRegistry.findUniqueOrThrow({
        where: { id: 1 },
      });
      await tx.journalRegistry.update({
        where: { id: 1 },
        data: { queued: 65535 },
      });
      const attempts = [randomUUID(), randomUUID()];
      for (const attempt of attempts) {
        await tx.journalAttempt.create({
          data: {
            requestId: attempt,
            attempt,
            event: "http.pending",
            delivery: "pending",
          },
        });
        await tx.journalDelivery.createMany({
          data: [{ id: attempt, record: {} }],
          skipDuplicates: true,
        });
      }
      await tx.journalDelivery.createMany({
        data: [{ id: attempts[0], record: {} }],
        skipDuplicates: true,
      });
      expect(
        await tx.journalRegistry.findUnique({ where: { id: 1 } }),
      ).toMatchObject({ queued: 65536, rejected: before.rejected + 1n });
      expect(
        await tx.journalAttempt.findUnique({ where: { attempt: attempts[1] } }),
      ).toMatchObject({ delivery: "failed" });
      await tx.journalAttempt.deleteMany({
        where: { attempt: { in: attempts } },
      });
      expect(
        (await tx.journalRegistry.findUniqueOrThrow({ where: { id: 1 } }))
          .queued,
      ).toBe(65535);
      await tx.journalRegistry.update({
        where: { id: 1 },
        data: { queued: before.queued, rejected: before.rejected },
      });
    });
  });
  it("only exposes retention changes to instance admins", async () => {
    const url = "/api/v1/admin/observability/logs/retention";
    await server()
      .put(url)
      .set(bearer(user))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 })
      .expect(401);
    await server()
      .put(url)
      .set(bearer(pat))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 })
      .expect(401);
    await server()
      .put(url)
      .set(bearer(operator))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 })
      .expect(403);
    expect(updateRetention).not.toHaveBeenCalled();
    await server()
      .put(url)
      .set(bearer(admin))
      .send({ segmentMiB: 200, expectedSegmentMiB: 100 })
      .expect(200);
    expect(updateRetention).toHaveBeenCalledWith(
      200,
      100,
      expect.any(String),
      undefined,
    );
  });

  it("keeps a durable audit intent when the collector reply is lost", async () => {
    const operationId = randomUUID();
    const url = "/api/v1/admin/observability/logs/retention";
    const apply = () =>
      server().put(url).set(bearer(admin)).send({
        segmentMiB: 200,
        expectedSegmentMiB: 100,
        operationId,
      });
    const check = () =>
      prisma.adminAuditLog.findUniqueOrThrow({ where: { id: operationId } });

    updateRetention.mockImplementationOnce(async () => {
      expect((await check()).details).toMatchObject({ status: "pending" });
      throw new ServiceUnavailableException("Journal unavailable");
    });
    await apply().expect(503);
    expect((await check()).details).toMatchObject({ status: "pending" });
    await apply().expect(200);
    expect((await check()).details).toMatchObject({ status: "applied" });
    const count = updateRetention.mock.calls.length;
    await apply().expect(200);
    expect(updateRetention).toHaveBeenCalledTimes(count);
  });

  it("requires a fresh owner grant and isolates two connections sharing a key", async () => {
    const url = "/api/v1/agent-diagnostics/logs";
    const own = (session: string, code = "first-code", cursor?: string) =>
      server()
        .get(url)
        .query({ requestId: code, owner: "ignored", cursor })
        .set(bearer(pat))
        .set(JOURNAL_SESSION_HEADER, session);
    await own(first).expect(403);
    expect(listOwn).not.toHaveBeenCalled();
    const updateUrl = `/api/v1/users/me/tokens/${keyId}`;
    await server()
      .patch(updateUrl)
      .set(bearer(pat))
      .send({ journalRead: true })
      .expect(403);
    await server()
      .patch(updateUrl)
      .set(bearer(user))
      .send({ journalRead: true })
      .expect(200);
    const me = await server()
      .get("/api/v1/auth/me")
      .set(bearer(pat))
      .set(JOURNAL_SESSION_HEADER, first)
      .expect(200);
    const code = me.headers["x-request-id"] as string;
    const event = push.mock.calls.find(
      ([entry]) => entry.requestId === code,
    )?.[0];
    expect(event.owner).toMatch(/^[a-f0-9]{64}$/);
    listOwn.mockImplementation((id, owner) =>
      Promise.resolve({
        records:
          id === code && owner === event.owner ? [{ event: "auth.get" }] : [],
      }),
    );
    await own(first, code).expect(200, { records: [{ event: "auth.get" }] });
    await own(second, code).expect(200, { records: [] });
    await own(second, "unknown").expect(200, { records: [] });
    listOwn.mockResolvedValueOnce({
      records: [{ event: "upstream_response" }],
      nextCursor: "7:4321",
    });
    const page = await own(first, code).expect(200);
    const cursor = page.body.nextCursor as string;
    expect(cursor).toMatch(/^[a-zA-Z0-9_-]{66}$/);
    await own(first, code, cursor).expect(200, {
      records: [{ event: "auth.get" }],
    });
    expect(listOwn).toHaveBeenLastCalledWith(code, event.owner, "7:4321");
    const calls = listOwn.mock.calls.length;
    await own(first, code, "7:4321").expect(400);
    await own(second, code, cursor).expect(400);
    await own(first, "another-code", cursor).expect(400);
    expect(listOwn).toHaveBeenCalledTimes(calls);
    await server()
      .get(url)
      .query({ requestId: code })
      .set(bearer(user))
      .set(JOURNAL_SESSION_HEADER, first)
      .expect(403);
    await server()
      .patch(updateUrl)
      .set(bearer(user))
      .send({ journalRead: false })
      .expect(200);
    await own(first, code).expect(403);
    await own(first, code, cursor).expect(403);
    expect(listOwn).toHaveBeenCalledTimes(calls);
    await server()
      .get("/api/v1/Agent-Diagnostics/Logs/")
      .query({ requestId: code })
      .set(bearer(pat))
      .set(JOURNAL_SESSION_HEADER, first)
      .expect(403);
  });

  it("attributes a scope refusal for a valid key", async () => {
    const res = await server()
      .post("/api/v1/boards/import")
      .set(bearer(pat))
      .set(JOURNAL_SESSION_HEADER, first)
      .send({})
      .expect(403);
    const code = res.headers["x-request-id"];
    const event = push.mock.calls.find(
      ([entry]) => entry.requestId === code,
    )?.[0];
    expect(event).toMatchObject({
      owner: expect.stringMatching(/^[a-f0-9]{64}$/),
      status: 403,
    });
  });

  it("accepts only safe fields in a browser incident", async () => {
    const body = {
      requestId,
      event: "browser.chunk",
      release: "0.3.0",
      url: "https://example.test/secret?token=private",
      section: "admin",
      stack: "private details",
    };
    const endpoint = "/api/v1/browser-diagnostics";
    await server()
      .post(endpoint)
      .set("Sec-Fetch-Site", "cross-site")
      .send(body)
      .expect(400);
    expect(writeBrowserRecord).not.toHaveBeenCalled();
    await server()
      .post(endpoint)
      .set("Sec-Fetch-Site", "same-origin")
      .send(body)
      .expect(204);
    expect(writeBrowserRecord).toHaveBeenCalledWith({
      requestId,
      event: "browser.chunk",
      release: "0.3.0",
      context: { section: "admin" },
      level: "warn",
    });
    await server()
      .post(endpoint)
      .set("Host", "lan.example.test:3000")
      .set("Origin", "http://lan.example.test:3001")
      .send(body)
      .expect(400);
    await server()
      .post(endpoint)
      .set("Host", "lan.example.test:3000")
      .set("Origin", "http://lan.example.test:3000")
      .send(body)
      .expect(204);
    expect(writeBrowserRecord).toHaveBeenCalledTimes(2);
  });
  it("only acknowledges an early startup incident after the collector accepts it", async () => {
    const event = { requestId, event: "browser.startup", release: "0.3.0" };
    writeBrowserRecord.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await server()
      .post("/api/v1/browser-diagnostics")
      .set("Sec-Fetch-Site", "same-origin")
      .send(event)
      .expect(503);
    await server()
      .post("/api/v1/browser-diagnostics")
      .set("Sec-Fetch-Site", "same-origin")
      .send(event)
      .expect(204);
    expect(writeBrowserRecord).toHaveBeenLastCalledWith({
      ...event,
      level: "warn",
    });
  });
});

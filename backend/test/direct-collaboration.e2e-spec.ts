import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  Decision,
  DirectIntent,
  SqlPort,
  WritePolicy,
} from "@janosik/sdk";
import request from "supertest";
import { AppModule } from "@/app.module";
import { StorageService } from "@/attachments/storage.service";
import { BoardsService } from "@/boards/boards.service";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { RealtimeService } from "@/realtime/realtime.service";
import { CommandAdmissions } from "./support/command-admissions";
import { wipeAll } from "./support/wipe";

class Probe extends CommandAdmissions implements WritePolicy {
  readonly calls: DirectIntent[] = [];
  deny?: DirectIntent["operation"];
  async check(): Promise<Decision> {
    return { kind: "allow" };
  }
  async provision(): Promise<Decision> {
    return { kind: "allow" };
  }
  async createBoards(): Promise<Decision> {
    return { kind: "allow" };
  }

  async direct(port: SqlPort, intent: DirectIntent): Promise<Decision> {
    expect(Object.isFrozen(intent)).toBe(true);
    this.calls.push(intent);
    await port.query`INSERT INTO "CollaborationProbe" (operation) VALUES (${intent.operation})`;
    if (intent.operation !== this.deny) return { kind: "allow" };
    if (intent.operation === "share.capture")
      return { kind: "deny", code: "capture_disabled", status: 403 };
    return { kind: "deny", code: "collaboration_denied" };
  }
}

class Extension {}
let app: INestApplication;
let db: PrismaService;
let policy: Probe;
let owner: Awaited<ReturnType<typeof register>>;
let guest: typeof owner;
let writer: typeof owner;
let otherWriter: typeof owner;
let boardId: string;
let cardId: string;
const api = () => request(app.getHttpServer());

async function register(email: string) {
  const { body } = await api()
    .post("/api/v1/auth/register")
    .send({ email, password: "correct horse battery" })
    .expect(201);
  return {
    id: body.user.id as string,
    headers: { Authorization: `Bearer ${body.accessToken}` },
  };
}

async function createWriter(name: string) {
  const { body } = await api()
    .post("/api/v1/users/me/tokens")
    .set(owner.headers)
    .send({ name, scopePreset: "worker", expiresAt: null, trustedCi: false })
    .expect(201);
  return {
    id: body.apiToken.id as string,
    headers: { Authorization: `Bearer ${body.token}` },
  };
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [
      AppModule.register({
        mode: "extended",
        extension: { module: Extension, providers: [Probe], exports: [Probe] },
        policy: Probe,
      }),
    ],
  }).compile();
  app = moduleRef.createNestApplication();
  setupApp(app);
  await app.init();
  db = app.get(PrismaService);
  policy = app.get(Probe);
  await wipeAll(db);
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS "CollaborationProbe" (id serial PRIMARY KEY, operation text NOT NULL)`;
  owner = await register("owner@example.com");
  guest = await register("member@example.com");
  writer = await createWriter("Writer");
  otherWriter = await createWriter("Other writer");
});

afterAll(async () => {
  await db.$executeRaw`DROP TABLE "CollaborationProbe"`;
  await app.close();
});

beforeEach(async () => {
  const { body } = await api()
    .post("/api/v1/boards")
    .set(owner.headers)
    .send({ title: "Collaboration", template: "starter" })
    .expect(201);
  boardId = body.id;
  cardId = Object.keys(body.cards)[0];
  await db.$executeRaw`TRUNCATE "CollaborationProbe"`;
  policy.calls.length = 0;
  policy.deny = undefined;
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function committed() {
  const rows = await db.$queryRaw<{ operation: string }[]>`
    SELECT operation FROM "CollaborationProbe" ORDER BY id`;
  return rows.map(({ operation }) => operation);
}

it("keeps two tokens of the same author separate when editing comments", async () => {
  const create = (headers: typeof owner.headers) =>
    api()
      .post(`/api/v1/cards/${cardId}/comments`)
      .set(headers)
      .send({ text: "Original" })
      .expect(201);
  const { body } = await create(writer.headers);
  const url = `/api/v1/comments/${body.id}`;
  const events = jest.spyOn(app.get(RealtimeService), "publish");
  const denied = await api()
    .patch(url)
    .set(otherWriter.headers)
    .send({ text: "Other token" })
    .expect(403);
  expect(denied.body.code).toBe("scope_denied");
  expect(
    await db.commentRevision.count({ where: { commentId: body.id } }),
  ).toBe(0);
  expect(
    (await db.comment.findUniqueOrThrow({ where: { id: body.id } })).text,
  ).toBe("Original");
  expect(events).not.toHaveBeenCalled();
  expect(policy.calls.map(({ operation }) => operation)).toEqual([
    "comment.create",
  ]);

  await api()
    .patch(url)
    .set(writer.headers)
    .send({ text: "Same token" })
    .expect(200);
  await api()
    .patch(url)
    .set(owner.headers)
    .send({ text: "Browser edit" })
    .expect(200);
  const human = await create(owner.headers);
  await api()
    .patch(`/api/v1/comments/${human.body.id}`)
    .set(otherWriter.headers)
    .send({ text: "Previously unattributed to a token" })
    .expect(200);
});

it("reports only stored code point counts across text and kind edits", async () => {
  const commentId = randomUUID();
  const identity = {
    boardId,
    cardId,
    commentId,
    actorId: owner.id,
    apiTokenId: writer.id,
  };
  await api()
    .post(`/api/v1/cards/${cardId}/comments`)
    .set(writer.headers)
    .send({ text: "  🚀e\u0301  ", commandId: commentId })
    .expect(201);
  const edit = (body: { text?: string; kind?: string }) =>
    api()
      .patch(`/api/v1/comments/${commentId}`)
      .set(writer.headers)
      .send(body)
      .expect(200);
  await edit({ text: "  🌍  " });
  await edit({ kind: "evidence" });
  await edit({ text: "🌍", kind: "evidence" });
  expect(policy.calls).toEqual([
    { ...identity, operation: "comment.create", characters: 3 },
    {
      ...identity,
      operation: "comment.update",
      previousCharacters: 3,
      characters: 1,
      textChanged: true,
    },
    {
      ...identity,
      operation: "comment.update",
      previousCharacters: 1,
      characters: 1,
      textChanged: false,
    },
  ]);
  expect(await db.commentRevision.count({ where: { commentId } })).toBe(1);
});

it("keeps activity, revisions, events and counters atomic across comment retries", async () => {
  const { headers } = writer;
  const id = randomUUID();
  const key = randomUUID();
  const path = `/api/v1/comments/${id}`;
  const create = (retryKey: string) =>
    api()
      .post(`/api/v1/cards/${cardId}/comments`)
      .set(headers)
      .set("Idempotency-Key", retryKey)
      .send({ text: "  Private  ", commandId: id });
  const events = jest.spyOn(app.get(RealtimeService), "publish");
  policy.deny = "comment.create";
  await create(key).expect(409);
  expect(policy.calls).toEqual([
    {
      operation: "comment.create",
      boardId,
      cardId,
      commentId: id,
      actorId: owner.id,
      apiTokenId: writer.id,
      characters: 7,
    },
  ]);
  expect(await db.comment.count({ where: { id } })).toBe(0);
  expect(await db.activity.count({ where: { commentId: id } })).toBe(0);
  expect(events).not.toHaveBeenCalled();
  expect(await committed()).toEqual([]);

  policy.deny = "comment.update";
  await create(key).expect(201);
  await create(key).expect(201);
  await create(randomUUID()).expect(201);
  const edit = () => api().patch(path).set(headers).send({ text: "Edited" });
  await edit().expect(409);
  expect((await db.comment.findUniqueOrThrow({ where: { id } })).text).toBe(
    "Private",
  );
  expect(await db.commentRevision.count({ where: { commentId: id } })).toBe(0);
  expect(events).toHaveBeenCalledTimes(1);
  policy.deny = undefined;
  await edit().expect(200);
  await edit().expect(200);
  await api().delete(path).set(headers).expect(200);
  const restore = () =>
    api()
      .post(`/api/v1/boards/${boardId}/deleted/comments/${id}/restore`)
      .set(owner.headers);
  policy.deny = "comment.restore";
  await restore().expect(409);
  expect(
    (await db.comment.findUniqueOrThrow({ where: { id } })).deletedAt,
  ).not.toBeNull();
  policy.deny = undefined;
  await restore().expect(200);
  await restore().expect(200);
  expect(await committed()).toEqual([
    "comment.create",
    "comment.update",
    "comment.delete",
    "comment.restore",
  ]);
  expect(events).toHaveBeenCalledTimes(4);
});

it.each(["accept", "decline"] as const)(
  "checks only the invitee's winning %s and rolls back mail cancellation",
  async (action) => {
    const { id } = await db.boardMember.create({
      data: { boardId, userId: guest.id },
    });
    await db.notificationMail.create({
      data: {
        id,
        kind: "invitation",
        userId: guest.id,
        boardIds: [boardId],
        nextAttemptAt: new Date(Date.now() + 60_000),
      },
    });
    const resolve = (headers = guest.headers) =>
      api().post(`/api/v1/invitations/${id}/${action}`).set(headers);
    const events = jest.spyOn(app.get(RealtimeService), "publishUser");
    await resolve(owner.headers).expect(404);
    expect(policy.calls).toEqual([]);
    const operation = `invitation.${action}` as const;
    policy.deny = operation;
    await resolve().expect(409);
    expect(policy.calls).toEqual([
      { operation, actorId: guest.id, boardId, invitationId: id },
    ]);
    expect(
      (await db.boardMember.findUniqueOrThrow({ where: { id } })).acceptedAt,
    ).toBeNull();
    expect(await db.notificationMail.count({ where: { id } })).toBe(1);
    expect(events).not.toHaveBeenCalled();
    policy.deny = undefined;
    const attempts = await Promise.all([resolve(), resolve()]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([200, 404]);
    expect(await db.notificationMail.count({ where: { id } })).toBe(0);
    expect(await committed()).toEqual([operation]);
    expect(events).toHaveBeenCalledTimes(1);
  },
);

it("guards live shares, releases a denied key and skips repeated updates", async () => {
  const path = `/api/v1/boards/${boardId}/shares`;
  const key = randomUUID();
  const create = (headers = owner.headers) =>
    api()
      .post(path)
      .set(headers)
      .set("Idempotency-Key", key)
      .send({ mode: "live", title: "Private title" });
  await create(guest.headers).expect(403);
  expect(policy.calls).toEqual([]);
  policy.deny = "share.create";
  await create().expect(409);
  expect(await db.boardShare.count({ where: { boardId } })).toBe(0);
  expect(await db.boardShareAuditLog.count({ where: { boardId } })).toBe(0);
  policy.deny = undefined;
  const {
    body: { id },
  } = await create().expect(201);
  await create().expect(201);
  expect(policy.calls[1]).toEqual({
    operation: "share.create",
    actorId: owner.id,
    apiTokenId: null,
    boardId,
    shareId: id,
    kind: "live",
  });
  const url = `${path}/${id}`;
  const patch = () =>
    api().patch(url).set(owner.headers).send({ title: "Renamed" });
  await patch().expect(200);
  await patch().expect(200);
  expect(await committed()).toEqual(["share.create", "share.update"]);
  expect(policy.calls.at(-1)).toMatchObject({
    operation: "share.update",
    kind: "live",
    previousExpiry: null,
    accessExpanded: false,
    accessReduced: false,
    titleChanged: true,
  });
});

it("reports access changes from locked snapshot metadata and distinguishes refresh", async () => {
  const path = `/api/v1/boards/${boardId}/shares`;
  const {
    body: { id },
  } = await api()
    .post(path)
    .set(owner.headers)
    .send({ mode: "snapshot" })
    .expect(201);
  const url = `${path}/${id}`;
  const actor = { actorId: owner.id, apiTokenId: null, boardId };
  const update = {
    ...actor,
    operation: "share.update",
    kind: "snapshot",
    shareId: id,
  };
  const patch = async (
    body: Record<string, unknown>,
    previousExpiry: number | null,
    change: "wider" | "narrower" | "mixed",
    titleChanged = false,
  ) => {
    const calls = policy.calls.length;
    await api().patch(url).set(owner.headers).send(body).expect(200);
    expect(policy.calls.slice(calls)).toEqual([
      {
        ...update,
        previousExpiry,
        accessExpanded: change !== "narrower",
        accessReduced: change !== "wider",
        titleChanged,
      },
    ]);
  };
  // A raw flag can change even when the previous capture omitted the content.
  await patch({ includeComments: true }, null, "wider");
  await patch(
    { includeComments: false, includeAttachments: true },
    null,
    "mixed",
  );
  await patch(
    { includeAttachments: false, title: "Revised" },
    null,
    "narrower",
    true,
  );
  const soon = Date.now() + 60_000;
  const later = soon + 60_000;
  await patch(
    { expiresAt: new Date(soon).toISOString(), title: "  Revised  " },
    null,
    "narrower",
  );
  await patch({ expiresAt: new Date(later).toISOString() }, soon, "wider");
  await patch({ expiresAt: new Date(soon).toISOString() }, later, "narrower");
  await patch({ expiresAt: null }, soon, "wider");
  await api().post(`${url}/refresh`).set(owner.headers).expect(201);
  expect(policy.calls.slice(-2)).toEqual([
    { ...actor, operation: "share.capture", shareId: id },
    update,
  ]);
});

it("lets only the owner revoke a live share when the policy is unavailable", async () => {
  const path = `/api/v1/boards/${boardId}/shares`;
  const {
    body: { id, token },
  } = await api()
    .post(path)
    .set(owner.headers)
    .send({ mode: "live" })
    .expect(201);
  const url = `${path}/${id}`;
  const publicUrl = `/api/v1/share/${token}`;
  const direct = jest
    .spyOn(policy, "direct")
    .mockRejectedValue(new Error("Policy unavailable"));
  await api().delete(url).set(guest.headers).expect(403);
  await api().get(publicUrl).expect(200);
  const revoke = () => api().delete(url).set(owner.headers).expect(200);
  const [first, second] = await Promise.all([revoke(), revoke()]);
  expect(first.body.revokedAt).toEqual(expect.any(Number));
  expect(second.body.revokedAt).toBe(first.body.revokedAt);
  await api().get(publicUrl).expect(404);
  expect(
    await db.boardShareAuditLog.count({
      where: { shareId: id, action: "revoked" },
    }),
  ).toBe(1);
  await api()
    .delete(url + "/permanent")
    .set(owner.headers)
    .expect(204);
  expect(direct).not.toHaveBeenCalled();
  expect(await committed()).toEqual(["share.create"]);
});

it("checks capture before reading a board and cleans up copies on a later refusal", async () => {
  const storage = app.get(StorageService);
  await storage.ensureDirs();
  const storedName = storage.storedName("sample.txt");
  const file = storage.attachmentPath(storedName);
  const copies: string[] = [];
  const copy = storage.copyForSnapshot.bind(storage);
  jest.spyOn(storage, "copyForSnapshot").mockImplementation(async (source) => {
    const name = await copy(source);
    copies.push(storage.attachmentPath(name));
    return name;
  });
  try {
    await writeFile(file, "abc");
    await db.attachment.create({
      data: {
        boardId,
        cardId,
        uploadedById: owner.id,
        storedName,
        fileName: "sample.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
      },
    });
    const path = `/api/v1/boards/${boardId}/shares`;
    const aggregate = jest.spyOn(app.get(BoardsService), "getAggregateWithSeq");
    const create = () =>
      api()
        .post(path)
        .set(owner.headers)
        .send({ mode: "snapshot", includeAttachments: true });
    const capture = {
      operation: "share.capture",
      actorId: owner.id,
      apiTokenId: null,
      boardId,
    };
    policy.deny = "share.capture";
    const refusal = await create().expect(403);
    expect(refusal.body).toMatchObject({
      code: "capture_disabled",
      retryable: false,
    });
    expect(refusal.headers["retry-after"]).toBeUndefined();
    expect(policy.calls).toEqual([{ ...capture, shareId: null }]);
    expect(aggregate).not.toHaveBeenCalled();
    expect(copies).toHaveLength(0);
    expect(await db.boardShare.count({ where: { boardId } })).toBe(0);
    expect(await committed()).toEqual([]);
    policy.deny = undefined;
    const {
      body: { id },
    } = await create().expect(201);
    const previous = await db.boardShareSnapshotBlob.findFirstOrThrow({
      where: { shareId: id },
    });
    aggregate.mockClear();
    policy.deny = "share.capture";
    await api().post(`${path}/${id}/refresh`).set(owner.headers).expect(403);
    expect(policy.calls.at(-1)).toEqual({ ...capture, shareId: id });
    expect(aggregate).not.toHaveBeenCalled();
    expect(copies).toHaveLength(1);
    policy.deny = "share.update";
    await api().post(`${path}/${id}/refresh`).set(owner.headers).expect(409);
    expect(
      await db.boardShareSnapshotBlob.findMany({ where: { shareId: id } }),
    ).toEqual([previous]);
    expect(
      await readFile(storage.attachmentPath(previous.storedName), "utf8"),
    ).toBe("abc");
    expect(copies).toHaveLength(2);
    await expect(readFile(copies[1])).rejects.toMatchObject({ code: "ENOENT" });
    expect(await committed()).toEqual(["share.capture", "share.create"]);
  } finally {
    await storage.remove(file);
    for (const path of copies) await storage.remove(path);
  }
});

it("commits one profile admission for concurrent identical edits and rolls back a refusal", async () => {
  const change = (displayName: string) =>
    api().patch("/api/v1/users/me").set(owner.headers).send({ displayName });
  await Promise.all([change("Ada").expect(200), change("Ada").expect(200)]);
  expect(policy.calls).toEqual([
    { operation: "profile.update", actorId: owner.id },
  ]);
  policy.deny = "profile.update";
  await change("Grace").expect(409);
  expect(await committed()).toEqual(["profile.update"]);
  const user = await db.user.findUniqueOrThrow({ where: { id: owner.id } });
  expect(user.displayName).toBe("Ada");
});

it("rolls back a rejected board policy together with its version and activity", async () => {
  const path = `/api/v1/boards/${boardId}/agent-policy`;
  const { body: initial } = await api()
    .get(path)
    .set(owner.headers)
    .expect(200);
  const save = () =>
    api()
      .patch(path)
      .set(owner.headers)
      .send({
        version: initial.version,
        policy: { ...initial.effective, maxCardsPerRun: 7 },
      });
  policy.deny = "board.agent-policy.update";
  await save().expect(409);
  expect(policy.calls).toEqual([
    {
      operation: "board.agent-policy.update",
      actorId: owner.id,
      boardId,
      apiTokenId: null,
    },
  ]);
  expect(await committed()).toEqual([]);
  const { body: after } = await api().get(path).set(owner.headers).expect(200);
  expect(after).toEqual(initial);
  policy.deny = undefined;
  await save().expect(200);
  expect(await committed()).toEqual(["board.agent-policy.update"]);
});

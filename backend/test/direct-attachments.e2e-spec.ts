import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { CommandAdmissions } from "./support/command-admissions";
import { wipeAll } from "./support/wipe";

// Large enough to exercise the real MP4 fixture independently of the size check.
const maxUploadBytes = 16 * 1024;
const sizeQuota = {
  version: 1,
  metric: "file_size",
  scope: "account",
  unit: "bytes/file",
  limit: maxUploadBytes,
} as const;
const typeQuota = {
  version: 1,
  metric: "video",
  scope: "account",
  unit: "files",
} as const;

class Probe extends CommandAdmissions implements WritePolicy {
  readonly calls: DirectIntent[] = [];
  deny?: "attachment.reserve" | "attachment.create";

  async direct(_port: SqlPort, intent: DirectIntent): Promise<Decision> {
    this.calls.push(intent);
    if (intent.operation === this.deny)
      return { kind: "deny", code: "upload_denied" };
    if (intent.operation === "attachment.reserve")
      return {
        kind: "allow",
        uploadLimits: {
          fileSize: {
            bytes: maxUploadBytes,
            code: "upload_size_limit",
            quota: sizeQuota,
          },
          videoDisabled: { code: "upload_video_disabled", quota: typeQuota },
        },
      };
    return { kind: "allow" };
  }
  async provision(): Promise<Decision> {
    return { kind: "allow" };
  }
  async createBoards(): Promise<Decision> {
    return { kind: "allow" };
  }
  async check(): Promise<Decision> {
    return { kind: "allow" };
  }
}

class Extension {}
let app: INestApplication;
let db: PrismaService;
let policy: Probe;
let directory: string;
let auth: { Authorization: string };
let actorId: string;
let boardId: string;
let cardId: string;
const api = () => request(app.getHttpServer());
const upload = () =>
  api().post(`/api/v1/cards/${cardId}/attachments`).set(auth);
const text = { filename: "notes.txt", contentType: "text/plain" };

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "janosik-uploads-"));
  const moduleRef = await Test.createTestingModule({
    imports: [
      AppModule.register({
        mode: "extended",
        extension: { module: Extension, providers: [Probe], exports: [Probe] },
        policy: Probe,
      }),
    ],
  })
    .overrideProvider(StorageService)
    .useValue(new StorageService(directory))
    .compile();
  app = moduleRef.createNestApplication();
  setupApp(app);
  await app.init();
  db = app.get(PrismaService);
  policy = app.get(Probe);
  await wipeAll(db);
  const { body } = await api()
    .post("/api/v1/auth/register")
    .send({ email: "upload@example.com", password: "correct horse battery" })
    .expect(201);
  actorId = body.user.id;
  auth = { Authorization: `Bearer ${body.accessToken}` };
});

afterAll(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

beforeEach(async () => {
  policy.deny = undefined;
  const { body } = await api()
    .post("/api/v1/boards")
    .set(auth)
    .send({ title: "Uploads", template: "starter" })
    .expect(201);
  boardId = body.id;
  cardId = Object.keys(body.cards)[0];
  policy.calls.length = 0;
});

afterEach(async () => {
  jest.restoreAllMocks();
  // No scratch files or abandoned blobs should outlive a response.
  const files = await readdir(directory, { withFileTypes: true });
  const saved = await db.attachment.findMany({ select: { storedName: true } });
  expect(
    files
      .filter((file) => file.isFile())
      .map((file) => file.name)
      .sort(),
  ).toEqual(saved.map((row) => row.storedName).sort());
});

function expectReservation() {
  const reserve = policy.calls[0];
  if (reserve?.operation !== "attachment.reserve")
    throw new Error("Missing upload reservation");
  const target = {
    actorId,
    apiTokenId: null,
    boardId,
    cardId,
    attachmentId: reserve.attachmentId,
  };
  expect(reserve).toEqual({ operation: "attachment.reserve", ...target });
  expect(policy.calls.at(-1)).toEqual({
    operation: "attachment.cancel",
    ...target,
  });
  return target;
}

it("accepts the exact limit and replays only the same file without reserving again", async () => {
  const key = randomUUID();
  const send = (byte: string) =>
    upload()
      .set("Idempotency-Key", key)
      .attach("file", Buffer.alloc(maxUploadBytes, byte), text);
  const { body } = await send("a").expect(201);
  const target = expectReservation();
  expect(body).toMatchObject({
    id: target.attachmentId,
    sizeBytes: maxUploadBytes,
  });
  expect(policy.calls[1]).toEqual({
    operation: "attachment.create",
    ...target,
    bytes: maxUploadBytes,
    media: "file",
  });
  policy.deny = "attachment.reserve";
  expect((await send("a").expect(201)).body).toEqual(body);
  expect((await send("b").expect(409)).body.code).toBe("idempotency_conflict");
  expect(policy.calls).toHaveLength(3);
  expect(await db.attachment.count({ where: { cardId } })).toBe(1);
});

it("rejects a reservation before opening multipart storage", async () => {
  const storage = jest.spyOn(app.get(StorageService), "createMulterOptions");
  policy.deny = "attachment.reserve";
  await upload().attach("file", Buffer.from("notes"), text).expect(409);
  expect(storage).not.toHaveBeenCalled();
  expect(policy.calls).toMatchObject([{ operation: "attachment.reserve" }]);
});

it("cancels without opening multipart storage if the client leaves during reservation", async () => {
  const storage = jest.spyOn(app.get(StorageService), "createMulterOptions");
  const server: Server = app.getHttpServer();
  const events = new EventEmitter();
  const signal = AbortSignal.timeout(3_000);
  const direct = policy.direct.bind(policy);
  server.once("request", (req) => {
    req.once("aborted", () => events.emit("disconnected"));
  });
  jest.spyOn(policy, "direct").mockImplementation(async (port, intent) => {
    const decision = await direct(port, intent);
    if (intent.operation === "attachment.reserve") {
      // Let the reservation commit only after the server has seen the abort.
      const disconnected = once(events, "disconnected", { signal });
      events.emit("reserving");
      await disconnected;
    }
    if (intent.operation === "attachment.cancel") events.emit("cancelled");
    return decision;
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing HTTP port");
  const client = httpRequest({
    host: "127.0.0.1",
    port: address.port,
    method: "POST",
    path: `/api/v1/cards/${cardId}/attachments`,
    headers: {
      ...auth,
      "Content-Type": "multipart/form-data; boundary=janosik",
      "Content-Length": "256",
    },
  });
  client.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "ECONNRESET") events.emit("error", error);
  });
  try {
    const reserving = once(events, "reserving", { signal });
    client.flushHeaders();
    await reserving;
    const cancelled = once(events, "cancelled", { signal });
    client.destroy();
    await cancelled;
    expectReservation();
    expect(policy.calls).toHaveLength(2);
    expect(storage).not.toHaveBeenCalled();
    expect(await db.attachment.count({ where: { cardId } })).toBe(0);
    expect(
      await db.activity.count({ where: { cardId, type: "attachment_added" } }),
    ).toBe(0);
    expect(
      await db.card.findUniqueOrThrow({
        where: { id: cardId },
        select: { attachmentCount: true },
      }),
    ).toEqual({ attachmentCount: 0 });
  } finally {
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("cancels the reservation when the file exceeds the limit by one byte", async () => {
  const { body } = await upload()
    .attach("file", Buffer.alloc(maxUploadBytes + 1, "a"), text)
    .expect(413);
  expect(body.code).toBe("upload_size_limit");
  expect(body.details).toEqual({ quota: sizeQuota });
  expect(body.retryable).toBe(false);
  expectReservation();
  expect(policy.calls).toHaveLength(2);
  expect(await db.attachment.count({ where: { cardId } })).toBe(0);
});

it("declines video before committing an attachment", async () => {
  const { body } = await upload()
    .attach("file", join(__dirname, "fixtures", "sample-video.mp4"), {
      filename: "clip.mp4",
      contentType: "video/mp4",
    })
    .expect(403);
  expect(body.code).toBe("upload_video_disabled");
  expect(body.details).toEqual({ quota: typeQuota });
  expect(body.retryable).toBe(false);
  expectReservation();
  expect(policy.calls).toHaveLength(2);
  expect(await db.attachment.count({ where: { cardId } })).toBe(0);
});

it("cancels the original reservation when the final policy check refuses the write", async () => {
  policy.deny = "attachment.create";
  await upload().attach("file", Buffer.from("notes"), text).expect(409);
  const target = expectReservation();
  expect(policy.calls[1]).toMatchObject({
    operation: "attachment.create",
    ...target,
  });
  expect(policy.calls).toHaveLength(3);
  expect(await db.attachment.count({ where: { cardId } })).toBe(0);
  expect(
    await db.activity.count({ where: { cardId, type: "attachment_added" } }),
  ).toBe(0);
});

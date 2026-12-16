import { Test } from "@nestjs/testing";
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Prisma } from "@prisma/client";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";

import { AppModule } from "@/app.module";
import { MediaService } from "@/attachments/media.service";
import { MediaCommit } from "@/attachments/media-commit";
import { BoardWriteService } from "@/common/board-write.service";
import { StorageService } from "@/attachments/storage.service";
import { TranscodeService } from "@/attachments/transcode.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { setupApp } from "@/common/app-setup";

const PASSWORD = "Password123!";
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * TASK-50 — the video "ужиматор": video uploads take a real ffmpeg pass in
 * the background (ffmpeg-static binary, same as production) and end up as
 * a compact MP4 behind the same content URL; failures keep the original.
 */
describe("Video transcode (TASK-50)", () => {
  let app: INestApplication;
  let db: PrismaService;
  let server: () => ReturnType<typeof request>;
  let token: string;
  let boardId: string;
  let cardId: string;
  let uploadedById: string;

  // A 1-second color-bars clip generated once by ffmpeg itself (committed).
  const clip = path.join(__dirname, "fixtures", "sample-video.mp4");

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    db = app.get(PrismaService);
    server = () => request(app.getHttpServer());

    const email = `tr-${Date.now()}@test.local`;
    const reg = await server()
      .post("/api/v1/auth/register")
      .send({ email, password: PASSWORD, displayName: "Tr" })
      .expect(201);
    token = reg.body.accessToken;
    uploadedById = (await db.user.findUniqueOrThrow({ where: { email } })).id;
    const board = await server()
      .post("/api/v1/boards")
      .set(auth(token))
      .send({ title: "Transcode board" })
      .expect(201);
    boardId = board.body.id;
    await server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth(token))
      .send({
        commandId: crypto.randomUUID(),
        action: {
          boardId,
          at: Date.now(),
          type: "ADD_COLUMN",
          newColumnId: "col-1",
          title: "C",
        },
      })
      .expect(200);
    await server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth(token))
      .send({
        commandId: crypto.randomUUID(),
        action: {
          boardId,
          at: Date.now(),
          type: "ADD_CARD",
          newCardId: "card-1",
          columnId: "col-1",
          title: "First",
        },
      })
      .expect(200);
    cardId = "card-1";
  }, 30000);

  afterAll(async () => {
    await db.attachment.deleteMany({ where: { cardId } });
    await db.activity.deleteMany({ where: { boardId } });
    await db.command.deleteMany({ where: { boardId } });
    await db.card.deleteMany({ where: { id: cardId } });
    await db.column.deleteMany({ where: { boardId } });
    await db.boardMember.deleteMany({ where: { boardId } });
    await db.boardShare.deleteMany({ where: { boardId } });
    await db.board.deleteMany({ where: { id: boardId } });
    await db.refreshToken.deleteMany({
      where: { user: { email: { startsWith: "tr-" } } },
    });
    await db.user.deleteMany({ where: { email: { startsWith: "tr-" } } });
    await app.close();
  });

  async function upload(name: string, mime: string, data: Buffer) {
    return server()
      .post(`/api/v1/cards/${cardId}/attachments`)
      .set(auth(token))
      .attach("file", data, { filename: name, contentType: mime })
      .expect(201);
  }

  async function waitStatus(
    attachmentId: string,
    want: "done" | "failed",
    timeoutMs = 90_000,
  ) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const res = await server()
        .get(`/api/v1/cards/${cardId}/attachments`)
        .set(auth(token))
        .expect(200);
      const row = (res.body as { id: string; transcodeStatus: string }[]).find(
        (item) => item.id === attachmentId,
      );
      if (row !== undefined && row.transcodeStatus === want) return row;
      if (
        row !== undefined &&
        row.transcodeStatus === "failed" &&
        want === "done"
      ) {
        throw new Error("encode failed while waiting for done");
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for "${want}"`);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  it("encodes a video upload into a compact MP4 behind the same URL", async () => {
    const original = await upload("clip.mp4", "video/mp4", readFileSync(clip));
    expect(original.body.transcodeStatus).toBe("pending");

    const row = await waitStatus(original.body.id, "done");
    expect((row as unknown as { mimeType: string }).mimeType).toBe("video/mp4");

    const content = await server()
      .get(`/api/v1/attachments/${original.body.id}/content`)
      .set(auth(token))
      .expect(200);
    expect(content.headers["content-type"]).toBe("video/mp4");
    expect(content.body.length).toBeGreaterThan(0);
    expect(content.body.length).toBeLessThanOrEqual(readFileSync(clip).length);

    // Either the smaller MP4 or the original remains available on disk.
    const stored = await db.attachment.findUniqueOrThrow({
      where: { id: original.body.id },
      select: { storedName: true },
    });
    expect(stored.storedName).toMatch(/\.mp4$/);
  }, 120_000);

  it("keeps the original playable when ffmpeg cannot decode the file", async () => {
    // A real MP4 container header (so the magic-byte check accepts it —
    // TASK-76) followed by bytes ffmpeg cannot decode.
    const broken = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x20]),
      Buffer.from("ftypisom", "latin1"),
      Buffer.from("not a decodable video"),
    ]);
    const garbage = await upload("broken.mp4", "video/mp4", broken);
    expect(garbage.body.transcodeStatus).toBe("pending");

    await waitStatus(garbage.body.id, "failed");
    const content = await server()
      .get(`/api/v1/attachments/${garbage.body.id}/content`)
      .set(auth(token))
      .expect(200);
    expect(Buffer.from(content.body).equals(broken)).toBe(true);
  }, 120_000);

  it("converts a QuickTime video to MP4 for browser playback", async () => {
    const mov = Buffer.from(readFileSync(clip));
    mov.write("qt  ", 8, "ascii");
    const original = await upload("clip.mov", "video/quicktime", mov);
    expect(original.body.mimeType).toBe("video/quicktime");
    const converted = await waitStatus(original.body.id, "done");
    expect((converted as unknown as { mimeType: string }).mimeType).toBe(
      "video/mp4",
    );
    const content = await server()
      .get(`/api/v1/attachments/${original.body.id}/content`)
      .set(auth(token))
      .expect(200);
    expect(content.headers["content-type"]).toBe("video/mp4");
    expect(content.body.length).toBeGreaterThan(0);
  }, 120_000);

  it("leaves non-video files at transcodeStatus none", async () => {
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f0300050201009a61d11b0000000049454e44ae426082",
      "hex",
    );
    const res = await upload("pic.png", "image/png", png);
    expect(res.body.transcodeStatus).toBe("none");
  });

  it("publishes only one preview when two workers finish concurrently", async () => {
    const storage = app.get(StorageService);
    await storage.ensureDirs();
    const direct = jest.fn().mockResolvedValue(undefined);
    const publish = jest.fn();
    const worker = () =>
      new MediaService(
        db,
        storage,
        { publish } as never,
        new MediaCommit(app.get(BoardWriteService), { direct } as never),
      );
    const entry = await db.attachment.create({
      data: {
        boardId,
        cardId,
        uploadedById,
        derivativeStatus: "pending",
        storedName: storage.storedName("input.png"),
        fileName: "input.png",
        mimeType: "image/png",
        sizeBytes: 1,
      },
    });
    const prefix = crypto.randomUUID();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Two instances have independent local deduplication and share the DB.
    const workers = [worker(), worker()];
    let started = 0;
    const derivations = workers.map((media) =>
      jest
        .spyOn(
          media as unknown as {
            derive(args: string[]): Promise<void>;
          },
          "derive",
        )
        .mockImplementation(async (args) => {
          await writeFile(args[args.length - 1], prefix);
          if (++started === workers.length) release();
          await barrier;
        }),
    );
    try {
      const results = await Promise.all(
        workers.map((media) => media.process(entry.id)),
      );
      expect(results.sort()).toEqual(["job_completed", "job_skipped"]);
      const row = await db.attachment.findUniqueOrThrow({
        where: { id: entry.id },
      });
      expect(row.derivativeStatus).toBe("done");
      const files = await readdir(
        path.dirname(storage.attachmentPath(entry.storedName)),
      );
      const outputs = files.filter(
        (name) =>
          name.startsWith("thumb-") &&
          readFileSync(storage.attachmentPath(name)).toString() === prefix,
      );
      expect(outputs).toEqual([row.thumbnailName]);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(direct).toHaveBeenCalledTimes(1);
      expect(direct).toHaveBeenCalledWith(expect.anything(), {
        operation: "attachment.process",
        job: "preview",
        status: "ready",
        actorId: uploadedById,
        apiTokenId: null,
        boardId,
        cardId,
        attachmentId: entry.id,
      });
    } finally {
      for (const derive of derivations) derive.mockRestore();
    }
  });

  it("rolls back both the transcode and a partial policy write", async () => {
    const storage = app.get(StorageService);
    await storage.ensureDirs();
    const storedName = storage.storedName("input.mov");
    const bytes = readFileSync(clip);
    await writeFile(storage.attachmentPath(storedName), bytes);
    const entry = await db.attachment.create({
      data: {
        boardId,
        cardId,
        uploadedById,
        transcodeStatus: "pending",
        storedName,
        fileName: "input.mov",
        mimeType: "video/quicktime",
        sizeBytes: bytes.length,
      },
    });
    const where = { id: entry.id };
    let candidate = "";
    const direct = jest.fn(async (tx: Prisma.TransactionClient) => {
      const updated = await tx.attachment.update({
        where,
        data: { fileName: "transient" },
      });
      candidate = updated.storedName;
      throw new Error("policy unavailable");
    });
    const publish = jest.fn();
    const service = new TranscodeService(
      db,
      storage,
      { publish } as never,
      new MediaCommit(app.get(BoardWriteService), { direct } as never),
    );
    await expect(service.process(entry.id)).rejects.toThrow(
      "policy unavailable",
    );
    expect(direct).toHaveBeenCalledWith(expect.anything(), {
      operation: "attachment.process",
      job: "transcode",
      status: "ready",
      actorId: uploadedById,
      apiTokenId: null,
      boardId,
      cardId,
      attachmentId: entry.id,
    });
    expect(candidate).not.toBe(storedName);
    expect(existsSync(storage.attachmentPath(candidate))).toBe(false);
    expect(await db.attachment.findUniqueOrThrow({ where })).toMatchObject({
      storedName,
      fileName: "input.mov",
      transcodeStatus: "pending",
    });
    expect(readFileSync(storage.attachmentPath(storedName))).toEqual(bytes);
    expect(publish).not.toHaveBeenCalled();
  });

  it("refuses publication when write access was lost during encoding", async () => {
    const storage = app.get(StorageService);
    await storage.ensureDirs();
    const transcode = app.get(TranscodeService);
    const storedName = storage.storedName("original.mov");
    await writeFile(storage.attachmentPath(storedName), "source");
    const entry = await db.attachment.create({
      data: {
        boardId,
        cardId,
        uploadedById,
        transcodeStatus: "pending",
        storedName,
        fileName: "original.mov",
        mimeType: "video/quicktime",
        sizeBytes: 6,
      },
    });
    const where = { boardId_userId: { boardId, userId: uploadedById } };
    const encode = jest
      .spyOn(
        transcode as unknown as {
          encode(input: string, output: string): Promise<void>;
        },
        "encode",
      )
      .mockImplementation(async (_input, output) => {
        await writeFile(output, "candidate");
        await db.boardMember.update({ where, data: { role: "VIEWER" } });
      });
    try {
      await expect(transcode.process(entry.id)).resolves.toBe("job_skipped");
      // The first worker lost access during encoding. A recovered job must
      // catch the same denial before starting another expensive encode.
      await expect(transcode.process(entry.id)).resolves.toBe("job_skipped");
      expect(encode).toHaveBeenCalledTimes(1);
      expect(
        await db.attachment.findUnique({ where: { id: entry.id } }),
      ).toMatchObject({ storedName, transcodeStatus: "pending" });
      expect(readFileSync(storage.attachmentPath(storedName), "utf8")).toBe(
        "source",
      );
    } finally {
      encode.mockRestore();
      await db.boardMember.update({ where, data: { role: "ADMIN" } });
    }
  });
});

import { buildTranscodeArgs, TranscodeService } from "./transcode.service";
import { MediaCommit } from "./media-commit";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

function mediaCommit(attachment: unknown) {
  const tx = {
    attachment,
    boardMember: { findFirst: async () => ({ id: "member" }) },
  };
  return new MediaCommit({
    run: (_id: string, work: (value: typeof tx) => Promise<unknown>) =>
      work(tx),
  } as never);
}

/**
 * The TASK-50 encode profile: ≤1080p x264 CRF 25 + faststart — the actual
 * ffmpeg invocation is exercised end-to-end in `attachments-transcode.e2e-spec`.
 */
describe("buildTranscodeArgs", () => {
  it("scales, encodes x264/aac and faststarts the output", () => {
    const args = buildTranscodeArgs("/data/in.mov", "/data/.tmp-x.mp4");
    const has = (flag: string) => args.includes(flag);

    expect(args[0]).toBe("-y");
    expect(args[args.indexOf("-i") + 1]).toBe("/data/in.mov");
    expect(args[args.length - 1]).toBe("/data/.tmp-x.mp4");
    expect(has("-movflags") && has("+faststart")).toBe(true);
    expect(args[args.indexOf("-crf") + 1]).toBe("25");
    expect(args[args.indexOf("-preset") + 1]).toBe("medium");
    expect(args[args.indexOf("-c:v") + 1]).toBe("libx264");
    expect(args[args.indexOf("-c:a") + 1]).toBe("aac");
    expect(args[args.indexOf("-vf") + 1]).toContain("min(1920,iw)");
  });
});

describe("transcode output size", () => {
  it.each([
    ["video/mp4", 5, true],
    ["video/mp4", 10, false],
    ["video/mp4", 15, false],
    ["video/quicktime", 15, true],
  ])(
    "converts %s with a %i-byte result (replace: %s)",
    async (mimeType, size, shouldReplace) => {
      const dir = await mkdtemp(path.join(tmpdir(), "transcode-test-"));
      try {
        const original = path.join(dir, "original.mov");
        await writeFile(original, Buffer.alloc(10, 1));
        const prisma = {
          boardMember: { findFirst: async () => ({ id: "member" }) },
          attachment: {
            findFirst: jest.fn().mockResolvedValue({
              id: "a",
              cardId: "c",
              boardId: "b",
              storedName: "original.mov",
              mimeType,
              transcodeStatus: "pending",
            }),
            update: jest.fn().mockResolvedValue({ id: "a" }),
          },
        };
        const realtime = { publish: jest.fn() };
        const service = new TranscodeService(
          prisma as never,
          { attachmentPath: (name: string) => path.join(dir, name) } as never,
          realtime as never,
          mediaCommit(prisma.attachment),
        );
        jest
          .spyOn(
            service as unknown as {
              encode: (input: string, output: string) => Promise<void>;
            },
            "encode",
          )
          .mockImplementation(async (_input, output) =>
            writeFile(output, Buffer.alloc(size, 2)),
          );
        await service.process("a");
        const data = prisma.attachment.update.mock.calls[0][0].data;
        expect(data.transcodeStatus).toBe("done");
        if (shouldReplace) {
          expect(data.mimeType).toBe("video/mp4");
          expect(data.mimeFamily).toBe("video");
          expect((await readFile(path.join(dir, data.storedName))).length).toBe(
            size,
          );
        } else {
          expect(data.storedName).toBeUndefined();
          expect(await readFile(original)).toEqual(Buffer.alloc(10, 1));
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

/**
 * TASK-87: a transient encode failure must leave the row `pending` while
 * BullMQ still has attempts left, so the retry is not a no-op; only the last
 * attempt (or the never-retrying in-process fallback) marks it `failed`.
 */
describe("TranscodeService retry policy", () => {
  const pendingRow = {
    id: "att-1",
    cardId: "card-1",
    boardId: "board-1",
    storedName: "clip.mp4",
    transcodeStatus: "pending",
  };

  it.each(["done", "failed"] as const)(
    "does not claim another worker's %s status after a lost commit reply",
    async (transcodeStatus) => {
      const source = {
        ...pendingRow,
        uploadedById: "user",
        mimeType: "video/mp4",
        uploadedByTokenId: null,
        uploadedBySessionId: null,
        sizeBytes: 12,
        derivativeStatus: "none",
        thumbnailName: null,
        posterName: null,
      };
      const tx = {
        boardMember: { findFirst: async () => ({ id: "membership" }) },
        attachment: {
          findFirst: jest.fn().mockResolvedValue({ id: source.id }),
          update: jest.fn().mockResolvedValue({ id: source.id }),
        },
      };
      let first = true;
      const commits = new MediaCommit({
        async run(_id: string, work: (value: typeof tx) => Promise<unknown>) {
          const value = await work(tx);
          if (first) {
            first = false;
            throw new Error("COMMIT reply lost");
          }
          return value;
        },
      } as never);
      await expect(commits.finish(source, { transcodeStatus })).rejects.toThrow(
        "Could not verify the file operation",
      );
      expect(tx.attachment.update).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["committed", "rolled back", "unavailable"])(
    "reconciles an uncertain video swap when the saved result is %s",
    async (outcome) => {
      const dir = await mkdtemp(path.join(tmpdir(), "transcode-lost-reply-"));
      try {
        const source = {
          ...pendingRow,
          uploadedById: "user",
          mimeType: "video/mp4",
        };
        const attachmentPath = (name: string) => path.join(dir, name);
        await writeFile(attachmentPath(source.storedName), "original");
        let candidate: string | undefined;
        const tx = {
          attachment: {
            findFirst: jest.fn().mockImplementation(async ({ where }) => {
              if (!candidate) return source;
              if (outcome === "unavailable") throw new Error("offline");
              return outcome === "committed" && where.storedName === candidate
                ? { id: source.id }
                : null;
            }),
            update: jest.fn().mockImplementation(async ({ data }) => {
              candidate = data.storedName;
              return { id: source.id };
            }),
          },
          boardMember: { findFirst: async () => ({ id: "member" }) },
        };
        let lost = false;
        const run = async (
          _id: string,
          work: (value: typeof tx) => Promise<unknown>,
        ) => {
          const value = await work(tx);
          if (!lost) {
            lost = true;
            throw new Error("COMMIT reply lost");
          }
          return value;
        };
        const publish = jest.fn();
        const service = new TranscodeService(
          tx as never,
          { attachmentPath } as never,
          { publish } as never,
          new MediaCommit({ run } as never),
        );
        jest
          .spyOn(
            service as unknown as {
              encode(input: string, output: string): Promise<void>;
            },
            "encode",
          )
          .mockImplementation(async (_input, output) =>
            writeFile(output, "mp4"),
          );
        const result = service.process(source.id);
        if (outcome === "committed") {
          await expect(result).resolves.toBe("job_completed");
          expect(await readdir(dir)).toEqual([candidate]);
          expect(publish).toHaveBeenCalledTimes(1);
        } else {
          await expect(result).rejects.toThrow();
          expect(publish).not.toHaveBeenCalled();
          expect(
            await readFile(attachmentPath(source.storedName), "utf8"),
          ).toBe("original");
          const files = await readdir(dir);
          if (outcome === "unavailable")
            expect(files.sort()).toEqual([candidate, source.storedName].sort());
          else expect(files).toEqual([source.storedName]);
        }
        expect(tx.attachment.update).toHaveBeenCalledTimes(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  function build() {
    const prisma = {
      boardMember: { findFirst: async () => ({ id: "member" }) },
      attachment: {
        findFirst: jest.fn().mockResolvedValue(pendingRow),
        update: jest.fn().mockResolvedValue({ id: "att-1" }),
      },
    };
    const storage = { attachmentPath: (name: string) => `/blobs/${name}` };
    const realtime = { publish: jest.fn() };
    const service = new TranscodeService(
      prisma as never,
      storage as never,
      realtime as never,
      mediaCommit(prisma.attachment),
    );
    jest
      .spyOn(service as unknown as { encode: () => Promise<void> }, "encode")
      .mockRejectedValue(new Error("ffmpeg died"));
    return { service, prisma };
  }

  it("keeps the row pending while attempts remain", async () => {
    const { service, prisma } = build();
    await expect(
      service.process("att-1", { attemptsMade: 0, attempts: 3 }),
    ).rejects.toThrow("ffmpeg died");
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it("marks the row failed on the final attempt", async () => {
    const { service, prisma } = build();
    await expect(
      service.process("att-1", { attemptsMade: 2, attempts: 3 }),
    ).rejects.toThrow("ffmpeg died");
    expect(prisma.attachment.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { transcodeStatus: "failed" } }),
    );
  });

  it("marks the row failed in the in-process fallback (no retry info)", async () => {
    const { service, prisma } = build();
    await expect(service.process("att-1")).rejects.toThrow("ffmpeg died");
    expect(prisma.attachment.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { transcodeStatus: "failed" } }),
    );
  });
});

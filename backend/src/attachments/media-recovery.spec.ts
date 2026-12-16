import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WritePolicyDenied } from "@/common/write-policy";
import { MediaCommit } from "./media-commit";
import { MediaService } from "./media.service";
import { TranscodeService } from "./transcode.service";

const interval = 5 * 60_000;
let dir: string;

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "media-recovery-"));
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
});

afterEach(async () => {
  jest.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

async function localWorker(
  Service: typeof MediaService | typeof TranscodeService,
) {
  const field: "derivativeStatus" | "transcodeStatus" =
    Service === MediaService ? "derivativeStatus" : "transcodeStatus";
  const source = {
    id: "attachment",
    cardId: "card",
    boardId: "board",
    uploadedById: "user",
    storedName: "clip.mov",
    mimeType: "video/quicktime",
    transcodeStatus: "pending",
    derivativeStatus: "pending",
  };
  const attachmentPath = (name: string) => path.join(dir, name);
  await writeFile(attachmentPath(source.storedName), "source");
  const findMany = jest.fn(async () =>
    source[field] === "pending" ? [{ id: source.id }] : [],
  );
  const boardMember = { findFirst: async () => ({ id: "membership" }) };
  const prisma = {
    attachment: { findMany, findFirst: async () => ({ ...source }) },
    boardMember,
  };
  const direct = jest.fn().mockResolvedValue(undefined);
  const run = jest.fn(
    async (_id: string, work: (tx: unknown) => Promise<boolean>) => {
      // Expose the candidate only if the policy and the transaction succeed.
      const candidate = { ...source };
      const result = await work({
        boardMember,
        attachment: {
          findFirst: async () => ({ id: source.id }),
          update: async ({ data }: { data: object }) =>
            Object.assign(candidate, data),
        },
      });
      Object.assign(source, candidate);
      return result;
    },
  );
  const publish = jest.fn();
  const service = new Service(
    prisma as never,
    { attachmentPath } as never,
    { publish } as never,
    new MediaCommit({ run } as never, { direct } as never),
  );
  const generate = jest.fn(async (output: string) =>
    writeFile(output, "candidate"),
  );
  if (service instanceof MediaService) {
    jest
      .spyOn(
        service as unknown as { derive(args: string[]): Promise<void> },
        "derive",
      )
      .mockImplementation((args) => generate(args[args.length - 1]));
  } else {
    jest
      .spyOn(
        service as unknown as {
          encode(input: string, output: string): Promise<void>;
        },
        "encode",
      )
      .mockImplementation((_input, output) => generate(output));
  }
  const drain = async (ms: number) => {
    await jest.advanceTimersByTimeAsync(ms);
    await (service as unknown as { chain: Promise<void> }).chain;
  };
  return {
    service,
    source,
    field,
    findMany,
    run,
    direct,
    generate,
    publish,
    drain,
  } as const;
}

describe.each([MediaService, TranscodeService])("%p recovery", (Service) => {
  it("retries a failed local commit without a restart, accounting and publishing once", async () => {
    const {
      service,
      source,
      field,
      findMany,
      run,
      direct,
      generate,
      publish,
      drain,
    } = await localWorker(Service);
    run.mockRejectedValueOnce(new Error("Database unavailable"));
    const started = new Date();
    service.onModuleInit();
    service.onModuleInit();
    await drain(0);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(source[field]).toBe("pending");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    await drain(interval);
    expect(findMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({
        [field]: "pending",
        deletedAt: null,
        createdAt: { lte: started },
      }),
      select: { id: true },
    });
    expect(source[field]).toBe("done");
    await drain(interval);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(direct).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await service.stats()).toMatchObject({ pending: 0, processed: 1 });
    service.onModuleDestroy();
    await drain(interval);
    expect(findMany).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("does not schedule a second encode while local work is still in progress", async () => {
    const { service, generate, drain, direct, publish } =
      await localWorker(Service);
    const started = signal();
    const release = signal();
    generate.mockImplementationOnce(async (output) => {
      started.resolve();
      await release.promise;
      await writeFile(output, "candidate");
    });
    const enqueue = jest.spyOn(service, "enqueue");
    service.onModuleInit();
    await started.promise;
    await jest.advanceTimersByTimeAsync(interval * 2);
    release.resolve();
    await drain(0);
    service.onModuleDestroy();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(direct).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("suppresses a policy refusal until the pending row leaves the recovery set", async () => {
    const { service, source, field, direct, generate, publish, drain } =
      await localWorker(Service);
    direct.mockRejectedValueOnce(new WritePolicyDenied());
    await expect(service.process(source.id)).resolves.toBe("job_skipped");
    service.onModuleInit();
    await drain(interval * 2);
    expect(source[field]).toBe("pending");
    expect(source.storedName).toBe("clip.mov");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(direct).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();

    // A competing instance won. A sweep must leave its result intact.
    source[field] = "done";
    source.storedName = "winner.mp4";
    await drain(interval);
    expect(source[field]).toBe("done");
    expect(source.storedName).toBe("winner.mp4");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();

    // A future reservation of this id is independent of the old refusal.
    source[field] = "pending";
    source.storedName = "clip.mov";
    await drain(interval);
    service.onModuleDestroy();
    expect(source[field]).toBe("done");
    expect(generate).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

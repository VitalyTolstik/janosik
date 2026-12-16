import {
  ConflictException,
  GoneException,
  PayloadTooLargeException,
} from "@nestjs/common";
import { mkdtemp, readdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { WritePolicyDenied } from "@/common/write-policy";
import { isGuaranteedRollback } from "@/common/rollback-certainty";
import { StorageService } from "@/attachments/storage.service";
import type { AdminService } from "./admin.service";
import { assertExportBundleSize, ExportsService } from "./exports.service";

const pending = {
  id: "exp-1",
  userId: "u-1",
  status: "pending",
  requestedByUserId: "u-1",
  requestedByAdminId: null,
  expiresAt: new Date(Date.now() + 86_400_000),
  createdAt: new Date(),
};

function makePrisma() {
  const prisma = {
    $executeRaw: async () => 1,
    $queryRaw: async () => [],
    $transaction: (fn: (tx: PrismaService) => Promise<unknown>) => fn(prisma),
    user: {
      findUnique: jest.fn().mockResolvedValue({ id: "u-1", disabledAt: null }),
    },
    dataExport: {
      findUnique: jest.fn().mockResolvedValue(pending),
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  } as unknown as PrismaService;
  return prisma;
}

const storageMock = {
  ensureDirs: jest.fn().mockResolvedValue(undefined),
  attachmentPath: (name: string) => `/blobs/${name}`,
  remove: jest.fn().mockResolvedValue(undefined),
} as unknown as StorageService;

const adminMock = {
  buildUserBundle: jest.fn(),
} as unknown as AdminService;

/**
 * TASK-148 (B21): a failed build must reach BullMQ while attempts remain, so
 * the retry policy actually runs, and settle on `failed` only at the end.
 */
describe("ExportsService retry (TASK-148)", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    (adminMock.buildUserBundle as jest.Mock).mockRejectedValue(
      new Error("db hiccup"),
    );
  });

  it("rethrows and leaves the row pending while attempts remain", async () => {
    const prisma = makePrisma();
    const service = new ExportsService(prisma, adminMock, storageMock);

    await expect(
      service.build("exp-1", { attemptsMade: 0, attempts: 3 }),
    ).rejects.toThrow("db hiccup");
    expect(prisma.dataExport.updateMany).not.toHaveBeenCalled();
  });

  it("settles on failed and rethrows on the final attempt", async () => {
    const prisma = makePrisma();
    const service = new ExportsService(prisma, adminMock, storageMock);

    await expect(
      service.build("exp-1", { attemptsMade: 2, attempts: 3 }),
    ).rejects.toThrow("db hiccup");
    expect(prisma.dataExport.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "exp-1", status: "pending" }),
      data: { status: "failed", error: "export_failed" },
    });
  });

  it("marks failed on the inline path, which never retries", async () => {
    const prisma = makePrisma();
    const service = new ExportsService(prisma, adminMock, storageMock);

    await expect(service.build("exp-1")).rejects.toThrow("db hiccup");
    expect(prisma.dataExport.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "exp-1", status: "pending" }),
      data: { status: "failed", error: "export_failed" },
    });
  });

  it("bounds the bundle before writing the artifact", () => {
    expect(() => assertExportBundleSize(50 * 1024 * 1024)).not.toThrow();
    expect(() => assertExportBundleSize(50 * 1024 * 1024 + 1)).toThrow(
      PayloadTooLargeException,
    );
  });

  it("masks a legacy error before the export reaches either HTTP surface", async () => {
    const prisma = makePrisma();
    (prisma.dataExport.findUnique as jest.Mock).mockResolvedValue({
      ...pending,
      status: "failed",
      error: "EACCES: read /private/exports/example",
    });
    const service = new ExportsService(prisma, adminMock, storageMock);
    await expect(service.row(pending.id)).resolves.toMatchObject({
      error: "export_failed",
    });
  });

  it("does not retry an oversized queued build", async () => {
    const prisma = makePrisma();
    (adminMock.buildUserBundle as jest.Mock).mockRejectedValue(
      new PayloadTooLargeException("too large"),
    );
    const service = new ExportsService(prisma, adminMock, storageMock);

    await expect(
      service.build("exp-1", { attemptsMade: 0, attempts: 3 }),
    ).resolves.toBe("job_failed");
    expect(prisma.dataExport.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "exp-1", status: "pending" }),
      data: { status: "failed", error: "payload_too_large" },
    });
  });

  it("does nothing when the row is already ready or failed", async () => {
    const prisma = makePrisma();
    (prisma.dataExport.findUnique as jest.Mock).mockResolvedValue({
      id: "exp-1",
      userId: "u-1",
      status: "ready",
    });
    const service = new ExportsService(prisma, adminMock, storageMock);

    await service.build("exp-1");
    expect(adminMock.buildUserBundle).not.toHaveBeenCalled();
  });

  it("keeps the previous ready artifact when the new build fails", async () => {
    const prisma = makePrisma();
    (adminMock.buildUserBundle as jest.Mock).mockRejectedValue(
      new Error("db hiccup"),
    );
    (prisma.dataExport.findMany as jest.Mock).mockResolvedValue([
      { id: "old-ready", storedName: "old.json" },
    ]);
    const service = new ExportsService(prisma, adminMock, storageMock);

    await expect(service.build("exp-1")).rejects.toThrow("db hiccup");
    expect(prisma.dataExport.deleteMany).not.toHaveBeenCalled();
    expect(storageMock.remove).not.toHaveBeenCalled();
  });

  it("never guesses the principal of a legacy job from its email", async () => {
    const prisma = makePrisma();
    (prisma.dataExport.findUnique as jest.Mock).mockResolvedValue({
      ...pending,
      requestedByUserId: null,
      createdBy: "old@example.com",
    });
    const service = new ExportsService(prisma, adminMock, storageMock);
    await expect(service.build(pending.id)).resolves.toBe("job_skipped");
    expect(adminMock.buildUserBundle).not.toHaveBeenCalled();
    expect(prisma.dataExport.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    { error: new WritePolicyDenied("denied"), terminal: true },
    { error: new ConflictException("other conflict"), terminal: false },
    { error: new Error("offline"), terminal: false },
  ])(
    "discards only the export candidate when final policy fails ($error.message)",
    async ({ error, terminal }) => {
      const prisma = makePrisma();
      const direct = jest
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue(undefined);
      (adminMock.buildUserBundle as jest.Mock).mockResolvedValue({
        boardAccess: [],
        filename: "new.json",
        data: { ok: true },
      });
      (prisma.dataExport.findMany as jest.Mock).mockResolvedValue([
        { id: "previous", storedName: "before.json" },
      ]);
      const dir = await mkdtemp(join(tmpdir(), "janosik-export-policy-"));
      try {
        await writeFile(join(dir, "before.json"), "{}");
        const service = new ExportsService(
          prisma,
          adminMock,
          new StorageService(dir),
          undefined,
          undefined,
          { direct } as never,
        );
        await expect(service.build(pending.id)).rejects.toBe(error);
        const intent = {
          operation: "export.finish",
          actorId: pending.userId,
          userId: pending.userId,
          exportId: pending.id,
          status: "ready",
        };
        expect(direct).toHaveBeenNthCalledWith(1, prisma, intent);
        expect(direct).toHaveBeenCalledTimes(terminal ? 2 : 1);
        if (terminal)
          expect(direct).toHaveBeenNthCalledWith(2, prisma, {
            ...intent,
            status: "failed",
          });
        // Retirement happens inside the rejected transaction. The database
        // rolls it back, and the previous file is never removed on disk.
        expect(prisma.dataExport.deleteMany).toHaveBeenCalledWith({
          where: { id: { in: ["previous"] }, status: "ready" },
        });
        expect((await readdir(dir)).sort()).toEqual(["avatars", "before.json"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("releases the reservation without building the bundle after access is revoked", async () => {
    const prisma = makePrisma();
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
    const direct = jest.fn().mockResolvedValue(undefined);
    const service = new ExportsService(
      prisma,
      adminMock,
      storageMock,
      undefined,
      undefined,
      { direct } as never,
    );
    await expect(service.build(pending.id)).resolves.toBe("job_skipped");
    expect(adminMock.buildUserBundle).not.toHaveBeenCalled();
    expect(direct).toHaveBeenCalledWith(prisma, {
      operation: "export.finish",
      actorId: pending.userId,
      userId: pending.userId,
      exportId: pending.id,
      status: "failed",
    });
    expect(prisma.dataExport.deleteMany).not.toHaveBeenCalled();
  });

  it("reconciles an export COMMIT before removing its staged file", async () => {
    const prisma = makePrisma();
    const dir = await mkdtemp(join(tmpdir(), "janosik-export-lost-reply-"));
    let ready: { storedName: string; status: string } | undefined;
    (adminMock.buildUserBundle as jest.Mock).mockResolvedValue({
      boardAccess: [],
      filename: "new.json",
      data: { ok: true },
    });
    (prisma.dataExport.findUnique as jest.Mock).mockImplementation(
      async () => ({
        ...pending,
        ...ready,
      }),
    );
    (prisma.dataExport.updateMany as jest.Mock).mockImplementation(
      async ({ data }) => {
        ready = data;
        return { count: 1 };
      },
    );
    let lost = false;
    jest.spyOn(prisma, "$transaction").mockImplementation(async (fn) => {
      const result = await fn(prisma);
      if (ready && !lost) {
        lost = true;
        throw new Error("COMMIT reply lost");
      }
      return result;
    });
    try {
      const service = new ExportsService(
        prisma,
        adminMock,
        new StorageService(dir),
      );
      await expect(service.build(pending.id)).resolves.toBe("job_completed");
      expect(lost).toBe(true);
      expect(ready?.status).toBe("ready");
      expect(await readdir(dir)).toContain(ready?.storedName);
      await expect(service.build(pending.id)).resolves.toBe("job_skipped");
      expect(prisma.dataExport.updateMany).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves the candidate until a lost COMMIT can be verified", async () => {
    const prisma = makePrisma();
    const dir = await mkdtemp(join(tmpdir(), "janosik-export-offline-"));
    (adminMock.buildUserBundle as jest.Mock).mockResolvedValue({
      boardAccess: [],
      filename: "new.json",
      data: { ok: true },
    });
    let disconnected = false;
    jest.spyOn(prisma, "$transaction").mockImplementation(async (fn) => {
      if (disconnected) throw new Error("offline");
      const result = await fn(prisma);
      if ((prisma.dataExport.updateMany as jest.Mock).mock.calls.length) {
        disconnected = true;
        throw new Error("lost reply");
      }
      return result;
    });
    try {
      const service = new ExportsService(
        prisma,
        adminMock,
        new StorageService(dir),
      );
      const build = service.build(pending.id);
      await expect(build).rejects.toThrow("verify");
      await build.catch((error) =>
        expect(isGuaranteedRollback(error)).toBe(false),
      );
      expect(prisma.dataExport.updateMany).toHaveBeenCalledTimes(1);
      expect(
        (await readdir(dir)).filter((name) => name.startsWith("export-")),
      ).toHaveLength(1);
      expect(prisma.dataExport.deleteMany).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resumes a pending export on startup and falls back on queue failure", async () => {
    const prisma = makePrisma();
    (prisma.dataExport.findMany as jest.Mock).mockResolvedValueOnce([pending]);
    const add = jest.fn().mockRejectedValue(new Error("offline"));
    const service = new ExportsService(prisma, adminMock, storageMock, {
      add,
    } as never);
    const build = jest
      .spyOn(service, "build")
      .mockResolvedValue("job_completed");
    service.onModuleInit();
    await new Promise<void>((resolve) => setImmediate(resolve));
    service.onModuleDestroy();
    expect(add).toHaveBeenCalledWith(
      "export-user",
      expect.objectContaining({
        exportId: pending.id,
        exportUserId: pending.userId,
      }),
      expect.objectContaining({ jobId: pending.id }),
    );
    expect(build).toHaveBeenCalledTimes(1);
    expect(build.mock.calls[0][0]).toBe(pending.id);
  });

  it("recovers a stranded export without restarting and stops polling on shutdown", async () => {
    jest.useFakeTimers();
    const prisma = makePrisma();
    const findPending = prisma.dataExport.findMany as jest.Mock;
    findPending.mockResolvedValueOnce([]).mockResolvedValue([pending]);
    const service = new ExportsService(prisma, adminMock, storageMock);
    const build = jest
      .spyOn(service, "build")
      .mockRejectedValueOnce(new Error("publication unavailable"))
      .mockResolvedValue("job_completed");
    const interval = 5 * 60_000;
    try {
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(interval);
      expect(findPending).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            status: "pending",
            expiresAt: { gt: new Date() },
            createdAt: { lte: new Date(Date.now() - interval) },
          },
        }),
      );
      expect(build).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(interval);
      expect(build).toHaveBeenCalledTimes(2);
      expect(build.mock.calls[1][0]).toBe(pending.id);
      service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(interval);
      expect(findPending).toHaveBeenCalledTimes(3);
    } finally {
      service.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it("cleans only ready artifacts older than the one that just finished", async () => {
    const prisma = makePrisma();
    const createdAt = new Date("2026-11-10T00:00:00Z");
    (prisma.dataExport.findUnique as jest.Mock).mockResolvedValue({
      ...pending,
      createdAt,
    });
    (adminMock.buildUserBundle as jest.Mock).mockResolvedValue({
      email: "u@example.com",
      boardAccess: [],
      generatedAt: 1,
      filename: "new.json",
      data: { ok: true },
    });
    const dir = await mkdtemp(join(tmpdir(), "janosik-export-clean-"));
    const storage = {
      ensureDirs: jest.fn().mockResolvedValue(undefined),
      attachmentPath: (name: string) => join(dir, name),
      remove: jest.fn().mockResolvedValue(undefined),
    } as unknown as StorageService;
    const service = new ExportsService(prisma, adminMock, storage);

    try {
      await service.build("exp-1");
      expect(prisma.dataExport.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: { lt: createdAt },
          }),
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records the skipped board count without copying export warnings into the journal", async () => {
    const prisma = makePrisma();
    (prisma.dataExport.findMany as jest.Mock).mockResolvedValue([]);
    (adminMock.buildUserBundle as jest.Mock).mockResolvedValue({
      filename: "private.json",
      boardAccess: [],
      data: { warnings: [{ boardId: "private", reason: "private reason" }] },
    });
    const dir = await mkdtemp(join(tmpdir(), "journal-export-"));
    const push = jest.fn();
    try {
      const storage = {
        ensureDirs: async () => {},
        attachmentPath: (name: string) => join(dir, name),
      } as unknown as StorageService;
      const service = new ExportsService(
        prisma,
        adminMock,
        storage,
        undefined,
        { push } as never,
      );
      await expect(service.build("exp-1")).resolves.toBe("job_partial_failure");
      expect(push).toHaveBeenCalledWith({
        event: "exports.partial",
        level: "warn",
        code: "job_partial_failure",
        runId: "exp-1",
        context: { skipped: 1 },
      });
      expect(JSON.stringify(push.mock.calls)).not.toContain("private");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("answers 410 when the ready artifact file is missing", async () => {
    const prisma = makePrisma();
    (prisma.dataExport.findUnique as jest.Mock).mockResolvedValue({
      id: "exp-1",
      userId: "u-1",
      status: "ready",
      storedName: "missing.json",
      filename: "missing.json",
      sizeBytes: 2,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const service = new ExportsService(prisma, adminMock, {
      attachmentPath: () => "/definitely/missing/export.json",
    } as never);

    await expect(service.download("exp-1")).rejects.toThrow(GoneException);
  });

  it("refuses to download a legacy artifact above the bundle limit", async () => {
    const prisma = makePrisma();
    (prisma.dataExport.findUnique as jest.Mock).mockResolvedValue({
      id: "exp-1",
      userId: "u-1",
      status: "ready",
      storedName: "old.json",
      filename: "old.json",
      sizeBytes: 51 * 1024 * 1024,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const dir = await mkdtemp(join(tmpdir(), "janosik-export-"));
    const absPath = join(dir, "old.json");
    await writeFile(absPath, "{}");
    const service = new ExportsService(prisma, adminMock, {
      attachmentPath: () => absPath,
    } as never);

    try {
      await expect(service.download("exp-1")).rejects.toThrow(
        PayloadTooLargeException,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it("does not pass the admin as a user to a legacy export worker", async () => {
  const count = () => Promise.resolve(1001);
  const row = {
    id: "export",
    userId: "owner",
    status: "pending",
    createdAt: new Date(),
    expiresAt: new Date(),
  };
  const prisma = {
    adminUser: { findUnique: async () => ({ id: "operator" }) },
    $queryRaw: async () => [],
    user: {
      findUnique: async () => ({ id: "owner", email: "owner@example.com" }),
    },
    command: { count },
    comment: { count },
    activity: { count },
    dataExport: {
      findUnique: async () => row,
      findFirst: async () => null,
      updateMany: async () => ({ count: 0 }),
      create: async () => row,
    },
    $executeRaw: jest.fn(),
    $transaction: (query: Promise<number>[] | ((tx: unknown) => unknown)) =>
      Array.isArray(query) ? Promise.all(query) : query(prisma),
  };
  const add = jest.fn().mockResolvedValue({});
  const direct = jest.fn().mockResolvedValue(undefined);
  const service = new ExportsService(
    prisma as unknown as PrismaService,
    adminMock,
    storageMock,
    { add } as never,
    undefined,
    { direct } as never,
  );
  await service.request("owner", "admin@example.com", "operator");
  expect(direct).toHaveBeenCalledWith(prisma, {
    operation: "export.request",
    actorId: "operator",
    userId: row.userId,
    exportId: row.id,
    status: "pending",
  });
  expect(add).toHaveBeenCalledTimes(1);
  expect(add.mock.calls[0][2]).toMatchObject({ jobId: row.id });
  expect(add.mock.calls[0][1]).toMatchObject({
    exportUserId: "owner",
    exportAdminId: "operator",
    attribution: { actorType: "admin" },
  });
  expect(add.mock.calls[0][1].attribution).not.toHaveProperty("actorId");
});

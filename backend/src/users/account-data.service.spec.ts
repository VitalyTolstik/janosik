import { UnauthorizedException } from "@nestjs/common";
import type { User } from "@prisma/client";
import { hash as argonHash, argon2id } from "argon2";
import type { AdminExportRowDto } from "@janosik/shared";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { securityStamp } from "@/auth/security-stamp";
import { AccountDataService } from "./account-data.service";

const makeUser = (overrides: Partial<User> = {}): User => ({
  id: "user-1",
  email: "user@example.com",
  passwordHash: null,
  displayName: null,
  avatarColor: null,
  avatarPath: null,
  disabledAt: null,
  emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
  notifyDigest: true,
  notifyAttention: true,
  notifyMentions: true,
  locale: null,
  createdAt: new Date("2026-09-01T00:00:00Z"),
  ...overrides,
});

describe("AccountDataService deletion races", () => {
  it("invalidates PATs after the self-service deletion transaction commits", async () => {
    const user = makeUser({
      passwordHash: await argonHash("old password", { type: argon2id }),
    });
    const deleteAfter = new Date("2026-12-01T00:00:00Z");
    const scheduleInTransaction = jest.fn().mockResolvedValue({ deleteAfter });
    const invalidatePatCache = jest.fn();
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(user) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn(prisma),
      ),
    } as unknown as PrismaService;
    const service = new AccountDataService(
      prisma,
      {} as never,
      { scheduleInTransaction, invalidatePatCache } as never,
      { record: jest.fn() } as never,
      {} as never,
      { enqueue: jest.fn() } as never,
    );

    await expect(
      service.deleteAccount(
        "user-1",
        { confirmEmail: "user@example.com", password: "old password" },
        securityStamp(user),
      ),
    ).resolves.toMatchObject({ status: "scheduled" });
    expect(scheduleInTransaction).toHaveBeenCalled();
    expect(invalidatePatCache).toHaveBeenCalledTimes(1);
    // Post-commit hook, not an in-transaction call.
    expect(invalidatePatCache.mock.invocationCallOrder[0]).toBeGreaterThan(
      scheduleInTransaction.mock.invocationCallOrder[0],
    );
  });

  it("rejects an in-flight deletion after a reset changed the stamp", async () => {
    const before = makeUser({
      passwordHash: await argonHash("old password", { type: argon2id }),
    });
    const after = makeUser({
      passwordHash: await argonHash("new password", { type: argon2id }),
    });
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scheduleInTransaction = jest.fn();
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(after) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        entered();
        await gate;
        return fn(prisma);
      }),
    } as unknown as PrismaService;
    const service = new AccountDataService(
      prisma,
      {} as never,
      { scheduleInTransaction } as never,
      { record: jest.fn() } as never,
      {} as never,
      { enqueue: jest.fn() } as never,
    );

    const pending = service.deleteAccount(
      "user-1",
      { confirmEmail: "user@example.com", password: "old password" },
      securityStamp(before),
    );
    // The guard accepted the old token; the reset commits while the request
    // waits for the user row lock.
    await waiting;
    release();

    await expect(pending).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(pending).rejects.toThrow("Credentials changed");
    expect(scheduleInTransaction).not.toHaveBeenCalled();
  });
});

describe("AccountDataService export status", () => {
  const row = (
    overrides: Partial<AdminExportRowDto> = {},
  ): AdminExportRowDto => ({
    id: "exp-1",
    userId: "user-1",
    userEmail: "user@example.com",
    status: "ready",
    filename: "janosik-user-1.json",
    sizeBytes: 10,
    error: null,
    createdAt: Date.now() - 1_000,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  });

  const serviceFor = (exportRow: AdminExportRowDto): AccountDataService => {
    const exports = { row: jest.fn().mockResolvedValue(exportRow) };
    return new AccountDataService(
      {} as never,
      exports as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  };

  it("reports a ready export whose TTL has passed as expired", async () => {
    const service = serviceFor(
      row({ status: "ready", expiresAt: Date.now() - 1_000 }),
    );

    await expect(
      service.exportStatus("user-1", "exp-1"),
    ).resolves.toMatchObject({ id: "exp-1", status: "expired" });
  });

  it("reports a pending export whose TTL has passed as expired", async () => {
    const service = serviceFor(
      row({ status: "pending", expiresAt: Date.now() - 1_000 }),
    );

    await expect(
      service.exportStatus("user-1", "exp-1"),
    ).resolves.toMatchObject({ status: "expired" });
  });

  it("keeps a live ready export and a failed export unchanged", async () => {
    await expect(
      serviceFor(row()).exportStatus("user-1", "exp-1"),
    ).resolves.toMatchObject({ status: "ready" });
    await expect(
      serviceFor(
        row({ status: "failed", expiresAt: Date.now() - 1_000 }),
      ).exportStatus("user-1", "exp-1"),
    ).resolves.toMatchObject({ status: "failed" });
  });

  it("returns a lone expired ready export as expired", async () => {
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "exp-1" });
    const exports = {
      row: jest
        .fn()
        .mockResolvedValue(
          row({ status: "ready", expiresAt: Date.now() - 1_000 }),
        ),
    };
    const service = new AccountDataService(
      { dataExport: { findFirst } } as never,
      exports as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(service.latestExport("user-1")).resolves.toMatchObject({
      id: "exp-1",
      status: "expired",
    });
    // The live query filters by TTL; the fallback publishes the expired row.
    expect(findFirst).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          userId: "user-1",
          status: { in: ["pending", "ready"] },
          expiresAt: { gt: expect.any(Date) },
        },
      }),
    );
    expect(findFirst).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: { userId: "user-1" } }),
    );
  });

  it("lets a newer failed attempt win over an older expired ready row", async () => {
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "failed-newer" });
    const exports = {
      row: jest.fn().mockResolvedValue(
        row({
          id: "failed-newer",
          status: "failed",
          error: "builder crashed",
          expiresAt: Date.now() - 1_000,
        }),
      ),
    };
    const service = new AccountDataService(
      { dataExport: { findFirst } } as never,
      exports as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(service.latestExport("user-1")).resolves.toMatchObject({
      id: "failed-newer",
      status: "failed",
    });
  });
});

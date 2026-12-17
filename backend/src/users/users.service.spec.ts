import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { User } from "@prisma/client";
import { StorageService } from "@/attachments/storage.service";
import type { UploadedBlob } from "@/attachments/attachments.service";
import type { PrismaService } from "@/common/prisma/prisma.service";
import type { PresenceService } from "@/realtime/presence.service";
import type { RealtimeService } from "@/realtime/realtime.service";
import { UsersService } from "./users.service";

const prismaMock = {
  $queryRaw: async () => [],
  $transaction: (fn: (tx: PrismaService) => Promise<unknown>) => fn(prismaMock),
  user: {
    update: jest.fn(),
    findUnique: jest.fn(),
  },
  boardMember: {
    findMany: jest.fn(),
  },
} as unknown as PrismaService & {
  user: Record<"update" | "findUnique", jest.Mock>;
  boardMember: Record<"findMany", jest.Mock>;
};

const presenceMock = {
  updateUser: jest.fn(),
} as unknown as PresenceService & { updateUser: jest.Mock };

const realtimeMock = {
  publish: jest.fn(),
} as unknown as RealtimeService & { publish: jest.Mock };

const storageMock = {} as unknown as StorageService;

const makeUser = (overrides: Partial<User> = {}): User => ({
  id: "user-1",
  email: "user@example.com",
  passwordHash: "",
  displayName: null,
  avatarColor: null,
  avatarPath: null,
  disabledAt: null,
  emailVerifiedAt: null,
  notifyDigest: true,
  notifyAttention: true,
  notifyMentions: true,
  locale: null,
  createdAt: new Date("2026-09-01T00:00:00Z"),
  ...overrides,
});

describe("UsersService", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    prismaMock.boardMember.findMany.mockResolvedValue([]);
  });

  describe("updateProfile", () => {
    const tx = {
      user: { findUnique: jest.fn(), updateManyAndReturn: jest.fn() },
    };
    const prisma = {
      boardMember: prismaMock.boardMember,
      $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    } as unknown as PrismaService;
    const direct = jest.fn();
    const service = new UsersService(
      prisma,
      presenceMock,
      realtimeMock,
      storageMock,
      { direct } as never,
    );

    beforeEach(() => {
      tx.user.findUnique.mockResolvedValue(makeUser());
    });

    it("writes only the provided keys and returns the fresh projection without a policy", async () => {
      const standalone = new UsersService(
        prisma,
        presenceMock,
        realtimeMock,
        storageMock,
      );
      tx.user.updateManyAndReturn.mockResolvedValue([
        makeUser({ displayName: "Vera", avatarColor: "pink" }),
      ]);

      const result = await standalone.updateProfile("user-1", {
        displayName: "Vera",
      });

      expect(tx.user.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: "user-1", disabledAt: null, displayName: null },
        data: { displayName: "Vera" },
      });
      expect(result).toEqual({
        id: "user-1",
        email: "user@example.com",
        displayName: "Vera",
        avatarColor: "pink",
        avatarPath: null,
        emailVerifiedAt: null,
        createdAt: new Date("2026-09-01T00:00:00Z").getTime(),
        hasPassword: true,
      });
    });

    it("charges once for clearing multiple fields with null", async () => {
      tx.user.findUnique.mockResolvedValue(
        makeUser({ displayName: "Vera", avatarColor: "pink", locale: "ru" }),
      );
      tx.user.updateManyAndReturn.mockResolvedValue([makeUser()]);

      await service.updateProfile("user-1", {
        displayName: null,
        avatarColor: null,
        locale: null,
      });

      expect(tx.user.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          id: "user-1",
          disabledAt: null,
          displayName: "Vera",
          avatarColor: "pink",
          locale: "ru",
        },
        data: { displayName: null, avatarColor: null, locale: null },
      });
      expect(direct).toHaveBeenCalledTimes(1);
      expect(direct).toHaveBeenCalledWith(tx, {
        operation: "profile.update",
        actorId: "user-1",
      });
    });

    it("charges for preference changes without announcing unchanged identity fields", async () => {
      const preferences = {
        notifyDigest: false,
        notifyAttention: false,
        notifyMentions: false,
        locale: "en",
      } as const;
      tx.user.updateManyAndReturn.mockResolvedValue([makeUser(preferences)]);

      const result = await service.updateProfile("user-1", {
        ...preferences,
        displayName: null,
      });
      expect(result).toMatchObject(preferences);
      expect(tx.user.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          id: "user-1",
          disabledAt: null,
          notifyDigest: true,
          notifyAttention: true,
          notifyMentions: true,
          locale: null,
          displayName: null,
        },
        data: preferences,
      });
      expect(direct).toHaveBeenCalledTimes(1);
      expect(direct).toHaveBeenCalledWith(tx, {
        operation: "profile.update",
        actorId: "user-1",
      });
      expect(presenceMock.updateUser).not.toHaveBeenCalled();
      expect(prismaMock.boardMember.findMany).not.toHaveBeenCalled();
    });

    it("rewrites live identities and refreshes every board's directory", async () => {
      tx.user.updateManyAndReturn.mockResolvedValue([
        makeUser({ displayName: "Vera", avatarColor: "pink" }),
      ]);
      prismaMock.boardMember.findMany.mockResolvedValue([
        { boardId: "board-1" },
        { boardId: "board-2" },
      ]);

      await service.updateProfile("user-1", {
        displayName: "Vera",
        avatarColor: "pink",
      });

      expect(presenceMock.updateUser).toHaveBeenCalledWith("user-1", {
        displayName: "Vera",
        avatarColor: "pink",
        avatarPath: null,
      });
      expect(prismaMock.boardMember.findMany).toHaveBeenCalledWith({
        where: { userId: "user-1", acceptedAt: { not: null } },
        select: { boardId: true },
      });
      expect(realtimeMock.publish).toHaveBeenCalledTimes(2);
      expect(realtimeMock.publish).toHaveBeenCalledWith("board-1", {
        type: "membership",
        boardId: "board-1",
        userId: "user-1",
        change: "updated",
      });
      expect(realtimeMock.publish).toHaveBeenCalledWith("board-2", {
        type: "membership",
        boardId: "board-2",
        userId: "user-1",
        change: "updated",
      });
    });

    it.each([
      {},
      { displayName: null, locale: null, notifyDigest: true },
      { notifyMentions: null } as never,
    ])(
      "skips unchanged patches without charging or publishing %j",
      async (dto) => {
        await expect(
          service.updateProfile("user-1", dto),
        ).resolves.toMatchObject({
          id: "user-1",
        });
        expect(tx.user.updateManyAndReturn).not.toHaveBeenCalled();
        expect(direct).not.toHaveBeenCalled();
        expect(presenceMock.updateUser).not.toHaveBeenCalled();
        expect(prismaMock.boardMember.findMany).not.toHaveBeenCalled();
        expect(realtimeMock.publish).not.toHaveBeenCalled();
      },
    );

    it("does not charge again when another request applied the same patch", async () => {
      tx.user.findUnique
        .mockResolvedValueOnce(makeUser())
        .mockResolvedValueOnce(makeUser({ displayName: "Vera" }));
      tx.user.updateManyAndReturn.mockResolvedValueOnce([]);

      await expect(
        service.updateProfile("user-1", { displayName: "Vera" }),
      ).resolves.toMatchObject({ displayName: "Vera" });
      expect(tx.user.updateManyAndReturn).toHaveBeenCalledTimes(1);
      expect(direct).not.toHaveBeenCalled();
      expect(presenceMock.updateUser).not.toHaveBeenCalled();
      expect(realtimeMock.publish).not.toHaveBeenCalled();
    });

    it("recomputes pending changes after a concurrent partial update", async () => {
      tx.user.findUnique
        .mockResolvedValueOnce(makeUser())
        .mockResolvedValueOnce(makeUser({ displayName: "Vera" }));
      tx.user.updateManyAndReturn
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          makeUser({ displayName: "Vera", notifyDigest: false }),
        ]);

      await service.updateProfile("user-1", {
        displayName: "Vera",
        notifyDigest: false,
      });

      expect(tx.user.updateManyAndReturn).toHaveBeenNthCalledWith(2, {
        where: {
          id: "user-1",
          disabledAt: null,
          displayName: "Vera",
          notifyDigest: true,
        },
        data: { notifyDigest: false },
      });
      expect(direct).toHaveBeenCalledTimes(1);
      expect(presenceMock.updateUser).not.toHaveBeenCalled();
    });

    it("stops after three conflicts without charging or publishing", async () => {
      tx.user.updateManyAndReturn
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      await expect(
        service.updateProfile("user-1", { displayName: "Vera" }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tx.user.findUnique).toHaveBeenCalledTimes(3);
      expect(tx.user.updateManyAndReturn).toHaveBeenCalledTimes(3);
      expect(direct).not.toHaveBeenCalled();
      expect(presenceMock.updateUser).not.toHaveBeenCalled();
      expect(realtimeMock.publish).not.toHaveBeenCalled();
    });

    it("rejects the transaction before publishing when policy declines the change", async () => {
      const denied = new Error("quota exceeded");
      direct.mockRejectedValueOnce(denied);
      tx.user.updateManyAndReturn.mockResolvedValue([
        makeUser({ displayName: "Vera" }),
      ]);
      const transaction = jest.spyOn(prisma, "$transaction");
      try {
        await expect(
          service.updateProfile("user-1", { displayName: "Vera" }),
        ).rejects.toBe(denied);
        await expect(transaction.mock.results[0].value).rejects.toBe(denied);
      } finally {
        transaction.mockRestore();
      }

      expect(tx.user.updateManyAndReturn).toHaveBeenCalledTimes(1);
      expect(direct).toHaveBeenCalledTimes(1);
      expect(presenceMock.updateUser).not.toHaveBeenCalled();
      expect(prismaMock.boardMember.findMany).not.toHaveBeenCalled();
      expect(realtimeMock.publish).not.toHaveBeenCalled();
    });
  });

  describe("uploadAvatar — blob cleanup after the rename (TASK-156, item 7)", () => {
    // A real PNG signature: `sniffMime` must accept the bytes as image/png.
    const PNG = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    let root: string;
    let storage: StorageService;
    let avatarService: UsersService;

    beforeEach(async () => {
      root = await mkdtemp(path.join(tmpdir(), "janosik-avatar-"));
      storage = new StorageService(root);
      // Deterministic blob names so the assertions can name the exact path.
      jest.spyOn(storage, "storedName").mockReturnValue("probe-avatar.png");
      avatarService = new UsersService(
        prismaMock,
        presenceMock,
        realtimeMock,
        storage,
      );
      prismaMock.user.findUnique.mockResolvedValue({ avatarPath: null });
      prismaMock.boardMember.findMany.mockResolvedValue([]);
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    /** A multer-shaped `.tmp-*` scratch file inside the upload root. */
    const tempAvatar = async (): Promise<UploadedBlob> => {
      const tmpPath = path.join(root, ".tmp-" + randomUUID());
      await writeFile(tmpPath, PNG);
      return {
        originalname: "avatar.png",
        mimetype: "image/png",
        size: PNG.length,
        path: tmpPath,
      };
    };

    it("removes the renamed avatar when the profile write fails (P2028)", async () => {
      // A previous avatar exists — the row still points at it, so it must
      // survive the failed re-upload.
      const previousPath = storage.avatarPath("previous.png");
      await mkdir(path.dirname(previousPath), { recursive: true });
      await writeFile(previousPath, PNG);
      prismaMock.user.findUnique.mockResolvedValue({
        avatarPath: "previous.png",
      });
      prismaMock.user.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Transaction timed out", {
          code: "P2028",
          clientVersion: "test",
        }),
      );
      const file = await tempAvatar();

      await expect(
        avatarService.uploadAvatar("user-1", file),
      ).rejects.toThrow();

      expect(existsSync(storage.avatarPath("probe-avatar.png"))).toBe(false);
      expect(existsSync(file.path)).toBe(false);
      expect(existsSync(previousPath)).toBe(true);
    });

    it("keeps the avatar once the row points at it, even when the fan-out fails", async () => {
      prismaMock.user.update.mockResolvedValue(makeUser());
      prismaMock.boardMember.findMany.mockRejectedValue(new Error("boom"));
      const file = await tempAvatar();

      await expect(avatarService.uploadAvatar("user-1", file)).rejects.toThrow(
        "boom",
      );

      // The user row references the blob now — a post-commit failure must
      // not reclaim it. The `.tmp-*` scratch is gone either way.
      expect(existsSync(storage.avatarPath("probe-avatar.png"))).toBe(true);
      expect(existsSync(file.path)).toBe(false);
    });

    it("keeps the former avatar and suppresses notifications on a policy failure", async () => {
      const direct = jest
        .fn()
        .mockRejectedValue(new Error("policy unavailable"));
      const service = new UsersService(
        prismaMock,
        presenceMock,
        realtimeMock,
        storage,
        { direct } as never,
      );
      await storage.ensureDirs();
      await writeFile(storage.avatarPath("previous.png"), PNG);
      prismaMock.user.findUnique.mockResolvedValue({
        avatarPath: "previous.png",
      });
      prismaMock.user.update.mockResolvedValue(
        makeUser({ avatarPath: "probe-avatar.png" }),
      );
      await expect(
        service.uploadAvatar("user-1", await tempAvatar()),
      ).rejects.toThrow("policy unavailable");
      expect(direct).toHaveBeenCalledWith(prismaMock, {
        operation: "avatar.update",
        actorId: "user-1",
        bytes: PNG.length,
      });
      expect(existsSync(storage.avatarPath("previous.png"))).toBe(true);
      expect(existsSync(storage.avatarPath("probe-avatar.png"))).toBe(false);
      expect(presenceMock.updateUser).not.toHaveBeenCalled();
      expect(realtimeMock.publish).not.toHaveBeenCalled();
    });

    it("reconciles an acknowledged row after losing the avatar COMMIT reply", async () => {
      const saved = makeUser({ avatarPath: "probe-avatar.png" });
      prismaMock.user.update.mockResolvedValue(saved);
      prismaMock.user.findUnique
        .mockResolvedValueOnce(makeUser())
        .mockResolvedValue(saved);
      const transaction = jest.spyOn(prismaMock, "$transaction");
      transaction.mockImplementationOnce(async (fn) => {
        await fn(prismaMock);
        throw new Error("COMMIT reply lost");
      });
      try {
        await expect(
          avatarService.uploadAvatar("user-1", await tempAvatar()),
        ).resolves.toMatchObject({
          avatarPath: "probe-avatar.png",
        });
        expect(transaction).toHaveBeenCalledTimes(2);
        expect(prismaMock.user.update).toHaveBeenCalledTimes(1);
        expect(existsSync(storage.avatarPath("probe-avatar.png"))).toBe(true);
      } finally {
        transaction.mockRestore();
      }
    });
  });
});

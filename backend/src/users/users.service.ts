import { noteEntity, noteFacts } from "@/common/journal-entities";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";

import type { AuthUser } from "@/auth/auth.types";
import { toAuthUser } from "@/auth/auth-user.mapper";
import { PrismaService } from "@/common/prisma/prisma.service";
import { PolicyGate } from "@/common/write-policy";
import { PresenceService } from "@/realtime/presence.service";
import { RealtimeService } from "@/realtime/realtime.service";
import {
  AVATAR_MIME_ALLOWLIST,
  extensionForMime,
  sniffMime,
  StorageService,
} from "@/attachments/storage.service";
import type { UploadedBlob } from "@/attachments/attachments.service";
import { commitFile } from "@/attachments/file-commit";
import type { TemporaryUpload } from "@/attachments/upload-storage";
import { LIMITS } from "@janosik/shared";
import type { UpdateProfileDto } from "./dto/update-profile.dto";

const PROFILE_UPDATE_MAX_ATTEMPTS = 3;

/** Account self-service (TASK-36.1): profile. */
@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly presence: PresenceService,
    private readonly realtime: RealtimeService,
    private readonly storage: StorageService,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  /** Apply only the provided keys and return the fresh public projection. */
  async updateProfile(
    userId: string,
    dto: UpdateProfileDto,
  ): Promise<AuthUser> {
    const account = { id: userId, disabledAt: null };
    const { user, changes } = await this.prisma.$transaction(async (tx) => {
      for (let attempt = 0; attempt < PROFILE_UPDATE_MAX_ATTEMPTS; attempt++) {
        const current = await tx.user.findUnique({ where: account });
        if (!current) throw new NotFoundException();

        const where: Prisma.UserWhereInput = { ...account };
        const data: Prisma.UserUpdateManyMutationInput = {};
        for (const key of ["displayName", "avatarColor", "locale"] as const) {
          if (dto[key] === undefined) continue;
          where[key] = current[key];
          if (dto[key] !== current[key]) data[key] = dto[key];
        }
        for (const key of [
          "notifyDigest",
          "notifyAttention",
          "notifyMentions",
        ] as const) {
          // @IsOptional also accepts null, which cannot clear a boolean.
          if (typeof dto[key] !== "boolean") continue;
          where[key] = current[key];
          if (dto[key] !== current[key]) data[key] = dto[key];
        }
        if (!Object.keys(data).length) return { user: current, changes: null };

        // Compare every requested field, even those that already matched.
        // Recompute the patch if a concurrent writer won before the update.
        const [updated] = await tx.user.updateManyAndReturn({ where, data });
        if (!updated) continue;
        await this.policy?.direct(tx, {
          operation: "profile.update",
          actorId: userId,
        });
        return { user: updated, changes: data };
      }
      throw new ConflictException(
        "The profile changed during this update. Refresh and try again.",
      );
    });
    const fresh = toAuthUser(user);
    if (!changes) return fresh;
    const profileChanged =
      changes.avatarColor !== undefined || changes.displayName !== undefined;
    noteFacts({
      change: "updated",
      changedFields: [
        ...(profileChanged ? ["profile" as const] : []),
        ...(changes.locale !== undefined ? ["language" as const] : []),
        ...(Object.keys(changes).some((key) => key.startsWith("notify"))
          ? ["notifications" as const]
          : []),
      ],
    });
    if (profileChanged) await this.announceProfile(userId, fresh);
    return fresh;
  }

  /**
   * Profile avatar (TASK-47): store the image on the local disk, remember
   * its server-generated name on the user, drop the replaced blob. The
   * announce mirrors `updateProfile` so every open roster picks the new
   * face without a reconnect.
   */
  async uploadAvatar(userId: string, file?: UploadedBlob): Promise<AuthUser> {
    if (!file || typeof file.path !== "string" || file.path.length === 0) {
      throw new BadRequestException({
        message: "File is required",
        field: "file",
      });
    }
    const scratch = await this.storage.temporaryUpload(file.path);
    try {
      return await this.persistAvatar(userId, file, scratch);
    } finally {
      await scratch.remove().catch(() => undefined);
    }
  }

  private async persistAvatar(
    userId: string,
    file: UploadedBlob,
    scratch: TemporaryUpload,
  ): Promise<AuthUser> {
    if (file.size <= 0) {
      throw new BadRequestException({
        message: "File is required",
        field: "file",
      });
    }
    if (file.size > LIMITS.avatarSize) {
      throw new BadRequestException({
        message: `Avatar must be at most ${LIMITS.avatarSize} bytes`,
        field: "file",
      });
    }
    // TASK-76: trust the bytes, not the multipart header. A real PNG/JPEG/
    // GIF/WebP passes; HTML or text dressed as an image does not. Only a
    // bounded prefix is read (TASK-155).
    const sniffed = sniffMime(await scratch.prefix());
    if (sniffed === null || !AVATAR_MIME_ALLOWLIST.test(sniffed)) {
      throw new BadRequestException({
        message: "Avatar must be a PNG, JPEG, GIF or WebP image",
        field: "file",
      });
    }

    noteEntity("avatar", userId, "target");
    noteFacts({ fileClass: "image", byteCount: file.size });

    await this.storage.ensureDirs();
    // Name the blob after the *detected* type so the served Content-Type
    // (derived from the extension) matches the real bytes.
    const ext = extensionForMime(sniffed) ?? ".png";
    const storedName = this.storage.storedName(`avatar${ext}`);
    const storedPath = this.storage.avatarPath(storedName);
    // Validate-then-move: the temp file lands in the avatar tree atomically;
    // the caller's `finally` removes the temp on every exit path.
    await scratch.moveTo(storedPath);

    const { user, previous } = await commitFile(
      (work) =>
        this.prisma.$transaction(async (tx) => {
          // Serialize both publication and recovery on the row being changed.
          // No board membership is involved in an avatar update.
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`;
          return work(tx);
        }),
      async (tx) => {
        const previous = await tx.user.findUnique({
          where: { id: userId, disabledAt: null },
          select: { avatarPath: true },
        });
        if (!previous) throw new NotFoundException();
        const user = await tx.user.update({
          where: {
            id: userId,
            disabledAt: null,
            avatarPath: previous.avatarPath,
          },
          data: { avatarPath: storedName },
        });
        await this.policy?.direct(tx, {
          operation: "avatar.update",
          actorId: userId,
          bytes: file.size,
        });
        return { user, previous };
      },
      async (tx) => {
        const current = await tx.user.findUnique({
          where: { id: userId },
          select: { avatarPath: true },
        });
        return current?.avatarPath === storedName;
      },
      () => this.storage.remove(storedPath),
    );
    noteFacts({ change: "updated", changedFields: ["profile"] });

    if (previous.avatarPath) {
      await this.storage.remove(this.storage.avatarPath(previous.avatarPath));
    }

    const fresh = toAuthUser(user);
    await this.announceProfile(userId, fresh);
    return fresh;
  }

  /** Resolve the stored avatar blob for streaming (404 when absent). */
  async avatarFile(userId: string): Promise<string> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { avatarPath: true },
    });
    if (user) {
      noteEntity("user", userId, "target");
      noteEntity("avatar", userId, "target");
    }
    if (!user?.avatarPath) throw new NotFoundException();
    return user.avatarPath;
  }

  /**
   * Tell live clients about a rename or a new avatar color (TASK-36.1).
   *
   * SSE rosters are captured at join, so every open session of this user is
   * rewritten in place — a tab keeps its connection and simply sees the new
   * face. Each board the account belongs to then gets a `membership` frame
   * with `change: "updated"`, which is what makes open member lists, card
   * faces and the table view re-read the directory. An empty patch stays
   * silent, mirroring the no-op PATCH of the member directory.
   */
  private async announceProfile(userId: string, user: AuthUser): Promise<void> {
    this.presence.updateUser(userId, {
      displayName: user.displayName,
      avatarColor: user.avatarColor,
      avatarPath: user.avatarPath,
    });
    const boards = await this.prisma.boardMember.findMany({
      where: { userId, acceptedAt: { not: null } },
      select: { boardId: true },
    });
    for (const { boardId } of boards) {
      this.realtime.publish(boardId, {
        type: "membership",
        boardId,
        userId,
        change: "updated",
      });
    }
  }
}

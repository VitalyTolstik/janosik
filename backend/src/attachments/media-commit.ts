import {
  ForbiddenException,
  Injectable,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { assertAgentCanWriteInTransaction } from "@/auth/agent-pause";
import { BoardWriteService } from "@/common/board-write.service";
import type { PrismaService } from "@/common/prisma/prisma.service";
import { PolicyGate } from "@/common/write-policy";
import { commitFile } from "./file-commit";

/** A soft-deleted card can retain live attachment rows during retention. */
export const LIVE_MEDIA_WHERE = {
  deletedAt: null,
  card: { deletedAt: null, column: { deletedAt: null } },
} satisfies Prisma.AttachmentWhereInput;

export const MEDIA_SOURCE = {
  id: true,
  cardId: true,
  boardId: true,
  storedName: true,
  mimeType: true,
  sizeBytes: true,
  uploadedById: true,
  uploadedByTokenId: true,
  uploadedBySessionId: true,
  transcodeStatus: true,
  derivativeStatus: true,
  thumbnailName: true,
  posterName: true,
} satisfies Prisma.AttachmentSelect;

type Source = Prisma.AttachmentGetPayload<{ select: typeof MEDIA_SOURCE }>;
type MediaUpdate =
  | { transcodeStatus: "failed" | "done" }
  | {
      transcodeStatus: "done";
      storedName: string;
      mimeType: "video/mp4";
      mimeFamily: "video";
      sizeBytes: number;
    }
  | { derivativeStatus: "failed" | "none" }
  | { derivativeStatus: "done"; thumbnailName: string }
  | { derivativeStatus: "done"; posterName: string };

/** Reconstruct authority from the attachment, never from a queue payload. */
async function canPublish(
  tx: Prisma.TransactionClient,
  source: Source,
): Promise<boolean> {
  const { boardId, uploadedById, uploadedByTokenId, uploadedBySessionId } =
    source;
  const membership = await tx.boardMember.findFirst({
    where: {
      userId: uploadedById,
      boardId,
      user: { disabledAt: null },
      board: { deletedAt: null, archivedAt: null },
      acceptedAt: { not: null },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      role: { in: ["ADMIN", "MEMBER"] },
    },
    select: { id: true },
  });
  if (!membership) return false;
  if (!uploadedByTokenId) return !uploadedBySessionId;
  try {
    await assertAgentCanWriteInTransaction(
      tx,
      boardId,
      { via: "pat", apiTokenId: uploadedByTokenId },
      uploadedBySessionId,
    );
  } catch (error) {
    if (
      error instanceof ForbiddenException ||
      error instanceof UnauthorizedException
    )
      return false;
    throw error;
  }
  const token = await tx.apiToken.findFirst({
    where: {
      id: uploadedByTokenId,
      userId: uploadedById,
      readOnly: false,
      OR: [{ boardId: null }, { boardId }],
      scopePreset: { in: ["worker", "reviewer", "admin"] },
    },
    select: { id: true },
  });
  return token !== null;
}

/**
 * Recovery can resubmit a pending job after the uploader lost access.
 * Human uploads need one membership read. The token checks take row locks,
 * so finish their short transaction before touching files or running ffmpeg.
 * Publication still rechecks the source and permissions under the board lock.
 */
export function canStartMedia(
  prisma: PrismaService,
  source: Source,
): Promise<boolean> {
  if (!source.uploadedByTokenId) return canPublish(prisma, source);
  return prisma.$transaction((tx) => canPublish(tx, source));
}

@Injectable()
export class MediaCommit {
  constructor(
    private readonly boards: BoardWriteService,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  /** CPU and disk work stay outside the board lock. Only the winning worker publishes. */
  async finish(
    source: Source,
    data: MediaUpdate,
    discard?: () => Promise<void>,
  ): Promise<boolean> {
    const {
      id,
      boardId,
      cardId,
      uploadedById,
      uploadedByTokenId,
      uploadedBySessionId,
      storedName,
    } = source;
    // A concurrent transcode must not invalidate an already published preview.
    // Compare the status and destination of just the job being completed.
    const where = {
      id,
      boardId,
      cardId,
      uploadedById,
      uploadedByTokenId,
      uploadedBySessionId,
      deletedAt: null,
      storedName,
      mimeType: source.mimeType,
      sizeBytes: source.sizeBytes,
      card: { deletedAt: null, column: { boardId, deletedAt: null } },
      ...("transcodeStatus" in data
        ? { transcodeStatus: "pending" }
        : {
            derivativeStatus: source.derivativeStatus,
            thumbnailName: source.thumbnailName,
            posterName: source.posterName,
          }),
    };
    const published = await commitFile(
      (work) =>
        this.boards.run(boardId, work, undefined, { lockUserId: uploadedById }),
      async (tx) => {
        const row = await tx.attachment.findFirst({
          where,
          select: { id: true },
        });
        if (!row || !(await canPublish(tx, source))) return false;
        await tx.attachment.update({ where, data, select: { id: true } });
        const transcode = "transcodeStatus" in data;
        const status = transcode ? data.transcodeStatus : data.derivativeStatus;
        await this.policy?.direct(tx, {
          operation: "attachment.process",
          actorId: uploadedById,
          apiTokenId: uploadedByTokenId,
          boardId,
          cardId,
          attachmentId: id,
          job: transcode ? "transcode" : "preview",
          status: status === "done" ? "ready" : "failed",
        });
        return true;
      },
      async (tx, changed) => {
        if (!changed) return true;
        const saved = await tx.attachment.findFirst({
          where: { id, ...data },
          select: { id: true },
        });
        // A status alone can also belong to a competing worker. Only a
        // per-attempt filename proves ownership after a lost COMMIT reply.
        if (
          saved &&
          !(
            "storedName" in data ||
            "posterName" in data ||
            "thumbnailName" in data
          )
        ) {
          throw new Error("Cannot identify the media attempt by status alone");
        }
        return saved !== null;
      },
      discard,
    );
    if (!published) await discard?.().catch(() => undefined);
    return published;
  }
}

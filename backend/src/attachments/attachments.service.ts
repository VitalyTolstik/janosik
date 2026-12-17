import { noteEntity, noteFacts } from "@/common/journal-entities";
import { CARD_ATTACHMENT_WHERE } from "./card-attachments";
import { randomUUID } from "node:crypto";

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { DirectIntent, UploadLimits } from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import type { AttachmentDto } from "@janosik/shared";
import { LIMITS } from "@janosik/shared";

import { ApprovalsService } from "@/approvals/approvals.service";
import type { AuthUser } from "@/auth/auth.types";
import type { AuthPrincipal } from "@/auth/auth-principal";
import { pauseGateFor } from "@/auth/agent-pause";
import { env } from "@/config/env";
import { PrismaService } from "@/common/prisma/prisma.service";
import { BoardWriteService } from "@/common/board-write.service";
import { PolicyGate, WritePolicyDenied } from "@/common/write-policy";
import { assertBoardAcceptsWrites } from "@/common/archived-board";
import { beforeWrite, rollbackOnThrow } from "@/common/rollback-certainty";
import {
  type RequestAttribution,
  HUMAN_ATTRIBUTION,
  requestJobAttribution,
} from "@/auth/request-attribution";
import { touchAgentSessionAfterWrite } from "@/agent-sessions/agent-session-context";
import {
  reconcileDescriptionAttachments,
  stripAttachmentReference,
} from "@/commands/command-writers";
import { RealtimeService } from "@/realtime/realtime.service";
import {
  commentHistoryGapException,
  findCommentHistoryGaps,
  markHistoryIncomplete,
  writeCommentUpdate,
  type CommentHistoryState,
} from "@/comments/comment-history";
import { FeatureFlagsService } from "@/ops/feature-flags.service";
import {
  ATTACHMENT_MIME_ALLOWLIST,
  SIGNATURE_REQUIRED_MIME,
  sniffLegacyDocument,
  sniffMime,
  StorageService,
} from "./storage.service";
import { MediaService } from "./media.service";
import { commitFile } from "./file-commit";
import { attachmentMimeFamily } from "./mime-family";
import { TranscodeService } from "./transcode.service";
import { UploadLimiter } from "./upload-limiter";
import type { TemporaryUpload } from "./upload-storage";

/** Express multer file shape used by the controller (disk storage). */
export interface UploadedBlob {
  originalname: string;
  mimetype: string;
  size: number;
  /** Path of the `.tmp-*` scratch file multer streamed the body into. */
  path: string;
}

type RecordUpload = (
  tx: Prisma.TransactionClient,
  attachment: AttachmentDto,
) => Promise<void>;

type UploadTarget = Omit<
  Extract<DirectIntent, { operation: "attachment.reserve" }>,
  "operation" | "attachmentId"
>;

export type AttachmentReservation = UploadTarget & {
  attachmentId: string;
  limits: UploadLimits;
};

async function isText(scratch: TemporaryUpload): Promise<boolean> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const chunk of await scratch.stream()) {
      if (hasBinaryControls(decoder.decode(chunk, { stream: true })))
        return false;
    }
    return !hasBinaryControls(decoder.decode());
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

function hasBinaryControls(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 && ![9, 10, 13].includes(code)) return true;
  }
  return false;
}

/**
 * Card file attachments (TASK-47) — comments-style REST outside the command
 * loop: no undo, no board JSON. Each write stamps the denormalized
 * `Card.attachmentCount` (the card-face badge) and publishes an `activity`
 * SSE frame so open dialogs refresh without polling.
 */
@Injectable()
export class AttachmentsService {
  /** Per-user upload budget (TASK-146): a bounded, fixed 60 s window. */
  private readonly uploads = new UploadLimiter(() => env.UPLOAD_RATE_LIMIT);

  constructor(
    private readonly prisma: PrismaService,
    private readonly boardWrite: BoardWriteService,
    private readonly storage: StorageService,
    private readonly realtime: RealtimeService,
    private readonly transcode: TranscodeService,
    private readonly media: MediaService,
    private readonly flags: FeatureFlagsService,
    private readonly approvals: ApprovalsService,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  /**
   * Bounded per-user upload budget (TASK-146). Refuses the Nth+1 upload in a
   * 60 s window with `429`; the table is capped so a user-id flood cannot
   * grow it without bound. Called from `UploadRateGuard`, i.e. *before*
   * multer buffers the body (TASK-147 follow-up) — the budget then bounds
   * peak memory, not just the attempt rate. Per-process, so a multi-node
   * deployment allows the budget per node.
   */
  assertUploadRate(userId: string): void {
    this.uploads.consume(userId);
  }

  async reserveUpload(
    target: UploadTarget,
    principal: AuthPrincipal | undefined,
    sessionId: string | undefined,
  ): Promise<AttachmentReservation> {
    const policy = this.policy;
    if (!policy)
      throw new ServiceUnavailableException("Upload policy unavailable");
    const { boardId, cardId, actorId } = target;
    const attachmentId = randomUUID();
    return this.boardWrite.run(
      boardId,
      async (tx) => {
        await assertBoardAcceptsWrites(tx, boardId);
        const card = await tx.card.findFirst({
          where: {
            id: cardId,
            deletedAt: null,
            column: { boardId, deletedAt: null },
          },
          select: { id: true },
        });
        if (!card) throw new NotFoundException();
        const limits = await policy.reserveAttachment(tx, {
          ...target,
          operation: "attachment.reserve",
          attachmentId,
        });
        return { ...target, attachmentId, limits };
      },
      pauseGateFor(principal, sessionId),
      { lockUserId: actorId },
    );
  }

  async releaseUpload(reservation: AttachmentReservation): Promise<void> {
    const policy = this.policy;
    if (!policy) return;
    const { actorId, apiTokenId, boardId, cardId, attachmentId } = reservation;
    await this.prisma.$transaction((tx) =>
      policy.direct(tx, {
        operation: "attachment.cancel",
        actorId,
        apiTokenId,
        boardId,
        cardId,
        attachmentId,
      }),
    );
  }

  async create(
    cardId: string,
    user: AuthUser,
    file: UploadedBlob,
    isInline = false,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
    descriptionEmbed = false,
    principal?: AuthPrincipal,
    recordUpload?: RecordUpload,
    reservation?: AttachmentReservation,
  ): Promise<AttachmentDto> {
    // multer streamed the body to a `.tmp-*` file (TASK-155). Every exit path
    // removes it; a successful upload renamed it into the blob tree already.
    if (!file || typeof file.path !== "string" || file.path.length === 0) {
      throw beforeWrite(
        new BadRequestException({
          message: "File is required",
          field: "file",
        }),
      );
    }
    const scratch = await rollbackOnThrow(() =>
      this.storage.temporaryUpload(file.path),
    );
    try {
      return await this.persist(
        cardId,
        user,
        file,
        scratch,
        isInline,
        attribution,
        descriptionEmbed && !isInline,
        principal,
        recordUpload,
        reservation,
      );
    } finally {
      await scratch.remove().catch(() => undefined);
    }
  }

  private async persist(
    cardId: string,
    user: AuthUser,
    file: UploadedBlob,
    scratch: TemporaryUpload,
    isInline = false,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
    descriptionEmbed = false,
    principal?: AuthPrincipal,
    recordUpload?: RecordUpload,
    reservation?: AttachmentReservation,
  ): Promise<AttachmentDto> {
    if (this.policy && !reservation) {
      throw beforeWrite(
        new ServiceUnavailableException("Upload reservation unavailable"),
      );
    }
    if (file.size <= 0) {
      throw beforeWrite(
        new BadRequestException({
          message: "File is required",
          field: "file",
        }),
      );
    }
    if (file.size > LIMITS.attachmentSize) {
      throw beforeWrite(
        new BadRequestException({
          message: `File must be at most ${LIMITS.attachmentSize} bytes`,
          field: "file",
        }),
      );
    }
    if (!ATTACHMENT_MIME_ALLOWLIST.test(file.mimetype)) {
      throw beforeWrite(
        new BadRequestException({
          message: "File type is not allowed",
          field: "file",
        }),
      );
    }
    // The declared multipart type is a hint, never the truth (TASK-76):
    // detect the real family from the first bytes and store *that* — a
    // limited prefix, never the whole file (TASK-155). A client that
    // declares an image/video/archive but uploads unrecognizable bytes (HTML
    // dressed as a PNG) is refused.
    const prefix = await rollbackOnThrow(() => scratch.prefix());
    const videoDisabled = reservation?.limits.videoDisabled;
    const sniffed =
      sniffMime(prefix) ??
      (videoDisabled ? sniffLegacyDocument(prefix, file.mimetype) : null);
    let mimeType: string;
    if (sniffed !== null) {
      if (!ATTACHMENT_MIME_ALLOWLIST.test(sniffed)) {
        throw beforeWrite(
          new BadRequestException({
            message: "File type is not allowed",
            field: "file",
          }),
        );
      }
      mimeType = sniffed;
    } else if (SIGNATURE_REQUIRED_MIME.test(file.mimetype)) {
      throw beforeWrite(
        new BadRequestException({
          message: "File contents do not match the declared type",
          field: "file",
        }),
      );
    } else if (videoDisabled) {
      const text =
        file.mimetype === "text/plain" || file.mimetype === "application/json";
      if (!text || !(await rollbackOnThrow(() => isText(scratch)))) {
        throw beforeWrite(
          new BadRequestException({
            message: "File contents do not match a supported type",
            field: "file",
          }),
        );
      }
      mimeType = file.mimetype;
    } else {
      mimeType = file.mimetype;
    }
    if (videoDisabled && mimeType.startsWith("video/")) {
      throw beforeWrite(
        new WritePolicyDenied(
          {
            message: "Video uploads are unavailable on this plan",
            code: videoDisabled.code,
          },
          403,
          videoDisabled.quota,
          videoDisabled.audit ? [videoDisabled.audit] : undefined,
        ),
      );
    }

    const card = await rollbackOnThrow(() =>
      this.prisma.card.findFirst({
        where: { id: cardId, deletedAt: null },
        select: { id: true, column: { select: { boardId: true } } },
      }),
    );
    if (!card) throw beforeWrite(new NotFoundException());
    if (
      reservation &&
      (reservation.boardId !== card.column.boardId ||
        reservation.cardId !== cardId ||
        reservation.actorId !== user.id)
    ) {
      throw beforeWrite(
        new ConflictException("The upload target changed; retry the request"),
      );
    }

    // Fast-fail before writing the blob; the authoritative check runs inside
    // the board lock below (TASK-100/108).
    const live = await rollbackOnThrow(() =>
      this.prisma.attachment.count({
        where: { cardId, deletedAt: null },
      }),
    );
    if (live >= LIMITS.attachmentsPerCard) {
      throw beforeWrite(
        new BadRequestException({
          message: `Card must hold at most ${LIMITS.attachmentsPerCard} attachments`,
          field: "file",
          code: "attachment_limit",
          limit: LIMITS.attachmentsPerCard,
        }),
      );
    }

    const fileName = this.storage.sanitizeFileName(file.originalname);
    const storedName = this.storage.storedName(fileName);
    await rollbackOnThrow(() => this.storage.ensureDirs());
    // Move the already-validated temp file into the blob tree (same
    // filesystem, atomic) instead of copying a 25 MB buffer from RAM.
    const storedPath = this.storage.attachmentPath(storedName);
    const attachmentId = reservation?.attachmentId ?? randomUUID();

    // TASK-50: videos take the "ужиматор" route — the upload is playable
    // immediately; the background job swaps the blob for a compact MP4.
    // The `video_transcode` flag (TASK-61) can switch it off per-user/globally.
    const transcodeStatus =
      mimeType.startsWith("video/") &&
      (await rollbackOnThrow(() =>
        this.flags.isEnabled("video_transcode", user.id),
      ))
        ? "pending"
        : "none";

    // TASK-70: images get a thumbnail, videos a poster — generated in the
    // background (queue `media`), never blocking the upload.
    const derivativeStatus =
      mimeType.startsWith("image/") || mimeType.startsWith("video/")
        ? "pending"
        : "none";

    const now = new Date();
    // Inline media (pasted into the description/comment body) skip the
    // card-face counter, the activity row and the SSE frame: nothing in
    // the attachment UI changes, only the body markdown references them.
    await rollbackOnThrow(() => scratch.moveTo(storedPath));
    const created = await commitFile(
      (work) =>
        this.boardWrite.run(
          card.column.boardId,
          work,
          pauseGateFor(principal, attribution.agentSessionId),
          { lockUserId: user.id },
        ),
      async (tx) => {
        await assertBoardAcceptsWrites(tx, card.column.boardId);
        const current = await tx.card.findFirst({
          where: {
            id: cardId,
            deletedAt: null,
            column: { boardId: card.column.boardId, deletedAt: null },
          },
          select: { id: true },
        });
        if (!current) throw new NotFoundException();
        // Authoritative cap under the board lock (TASK-100): two concurrent
        // uploads would otherwise both pass the pre-check. Counts inline too,
        // so pasted media cannot bypass the per-card budget (TASK-108).
        const concurrent = await tx.attachment.count({
          where: { cardId, deletedAt: null },
        });
        if (concurrent >= LIMITS.attachmentsPerCard) {
          throw new BadRequestException({
            message: `Card must hold at most ${LIMITS.attachmentsPerCard} attachments`,
            field: "file",
            code: "attachment_limit",
            limit: LIMITS.attachmentsPerCard,
          });
        }
        const row = await tx.attachment.create({
          data: {
            id: attachmentId,
            cardId,
            boardId: card.column.boardId,
            fileName,
            storedName,
            mimeType,
            mimeFamily: attachmentMimeFamily(mimeType),
            sizeBytes: file.size,
            uploadedById: user.id,
            uploadedByTokenId: attribution.apiTokenId,
            uploadedBySessionId: attribution.agentSessionId,
            isInline,
            descriptionEmbed,
            descriptionDetached: descriptionEmbed,
            transcodeStatus,
            derivativeStatus,
            createdAt: now,
          },
        });
        await this.policy?.direct(tx, {
          operation: "attachment.create",
          actorId: user.id,
          apiTokenId: attribution.apiTokenId,
          boardId: card.column.boardId,
          cardId,
          attachmentId: row.id,
          bytes: row.sizeBytes,
          media: row.mimeType.startsWith("video/") ? "video" : "file",
        });
        let activityId: string | null = null;
        if (!isInline && !descriptionEmbed) {
          await tx.card.update({
            where: { id: cardId },
            data: { attachmentCount: { increment: 1 } },
          });
          const activity = await tx.activity.create({
            data: {
              boardId: card.column.boardId,
              cardId,
              type: "attachment_added",
              actorId: user.id,
              actorType: attribution.actorType,
              apiTokenId: attribution.apiTokenId,
              agentSessionId: attribution.agentSessionId,
              agentName: attribution.agentName,
              details: { attachmentId: row.id, fileName },
            },
          });
          activityId = activity.id;
        }
        const attachment = toAttachmentDto(row);
        await recordUpload?.(tx, attachment);
        return { attachment, activityId };
      },
      async (tx) => {
        // A fast transcode may already have replaced the original name.
        const saved = await tx.attachment.findUnique({
          where: { id: attachmentId },
          select: { boardId: true, cardId: true, uploadedById: true },
        });
        return (
          saved?.boardId === card.column.boardId &&
          saved.cardId === cardId &&
          saved.uploadedById === user.id
        );
      },
      () => this.storage.remove(storedPath),
    );

    const jobSource = requestJobAttribution(
      attribution,
      card.column.boardId,
      user.id,
    );
    if (transcodeStatus === "pending") {
      this.transcode.enqueue(created.attachment.id, jobSource);
    }
    if (derivativeStatus === "pending") {
      this.media.enqueue(created.attachment.id, jobSource);
    }
    if (created.activityId !== null)
      this.publish(
        card.column.boardId,
        cardId,
        created.activityId,
        user.id,
        "attachment_added",
        created.attachment.id,
        attribution,
      );
    await touchAgentSessionAfterWrite(
      this.prisma,
      this.realtime,
      attribution.agentSessionId,
      this.policy,
    );
    return created.attachment;
  }

  async list(
    cardId: string,
    detached = false,
    createdBefore?: Date,
  ): Promise<AttachmentDto[]> {
    const rows = await this.prisma.attachment.findMany({
      where: {
        cardId,
        ...CARD_ATTACHMENT_WHERE,
        descriptionDetached: detached,
        ...(createdBefore ? { createdAt: { lte: createdBefore } } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    return rows.map(toAttachmentDto);
  }

  /**
   * TASK-180.2 L20: the per-card budget counts every live blob, including
   * inline/description media that the list endpoint deliberately hides. The
   * UI reads this alongside the list so its cap is the server's cap, not
   * `items.length`.
   */
  async countLive(cardId: string): Promise<number> {
    return this.prisma.attachment.count({
      where: { cardId, deletedAt: null },
    });
  }

  /**
   * Resolve a live attachment for streaming — the guard has already proven
   * the caller is a member of the owning board.
   */
  async content(attachmentId: string): Promise<{
    meta: AttachmentDto;
    storedName: string;
  }> {
    const row = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, deletedAt: null },
    });
    if (!row) throw new NotFoundException();
    return { meta: toAttachmentDto(row), storedName: row.storedName };
  }

  /**
   * TASK-180.2 L19: a deleted attachment must not leave a dead
   * `/attachments/<id>/content` URL in a description or comment. The row is
   * already soft-deleted and stays readable for the retention/undo window;
   * this only scrubs the bodies that still point at it and re-runs the
   * existing reconcile so the other embedded files keep their detached
   * state and the card badge stays honest.
   *
   * TASK-185.1: every changed live comment goes through the common history
   * writer (`cause: attachment_deleted`) so the scrub is a normal, auditable
   * edit. Pre-flight runs before the attachment row is touched: one history
   * gap aborts the deletion and persists only the `writer_gap` marks.
   */
  private async preflightCommentHistory(
    tx: Prisma.TransactionClient,
    boardId: string,
    attachmentId: string,
  ): Promise<boolean> {
    const comments = await this.affectedComments(tx, boardId, attachmentId);
    const gaps = await findCommentHistoryGaps(tx, comments);
    for (const commentId of gaps) {
      await markHistoryIncomplete(tx, commentId, "writer_gap");
    }
    return gaps.length > 0;
  }

  private async affectedComments(
    tx: Prisma.TransactionClient,
    boardId: string,
    attachmentId: string,
  ): Promise<CommentHistoryState[]> {
    const url = `/attachments/${attachmentId}/content`;
    return tx.comment.findMany({
      where: {
        card: {
          column: { boardId, deletedAt: null },
          deletedAt: null,
        },
        deletedAt: null,
        text: { contains: url },
      },
      select: {
        id: true,
        cardId: true,
        text: true,
        kind: true,
        editedAt: true,
        lastRevisionNumber: true,
        historyCutoverAt: true,
        historyVerifiedEditedAt: true,
        historyVerifiedRevisionNumber: true,
        historyIncompleteReason: true,
      },
    });
  }

  private async scrubDeletedAttachment(
    tx: Prisma.TransactionClient,
    boardId: string,
    attachmentId: string,
    initiatorId: string,
    attribution: RequestAttribution,
  ): Promise<
    Array<{
      commentId: string;
      cardId: string;
      activityId: string;
      revisionId: string | null;
      at: number;
    }>
  > {
    const url = `/attachments/${attachmentId}/content`;
    const cards = await tx.card.findMany({
      where: {
        column: { boardId },
        deletedAt: null,
        description: { contains: url },
      },
      select: { id: true, description: true },
    });
    for (const card of cards) {
      const before = card.description ?? undefined;
      const after = stripAttachmentReference(before, attachmentId);
      if (after === before) continue;
      await tx.card.update({
        where: { id: card.id },
        data: { description: after ?? null, version: { increment: 1 } },
      });
      await reconcileDescriptionAttachments(tx, boardId, before, after);
    }
    const comments = await this.affectedComments(tx, boardId, attachmentId);
    const updates: Array<{
      commentId: string;
      cardId: string;
      activityId: string;
      revisionId: string | null;
      at: number;
    }> = [];
    for (const comment of comments) {
      const after = stripAttachmentReference(comment.text, attachmentId);
      if (after === comment.text) continue;
      const written = await writeCommentUpdate(tx, {
        commentId: comment.id,
        boardId,
        text: after ?? "",
        editorId: initiatorId,
        attribution,
        cause: "attachment_deleted",
        reconcileMedia: async (beforeText, afterText) => {
          await reconcileDescriptionAttachments(
            tx,
            boardId,
            beforeText,
            afterText,
          );
        },
      });
      // The pre-flight verified this row under the same board lock; a gap
      // here is a programming/writer error, so rolling the transaction back
      // is safer than publishing a partially scrubbed attachment.
      if (written.status === "gap") throw commentHistoryGapException();
      if (written.status === "written") {
        updates.push({
          commentId: comment.id,
          cardId: comment.cardId,
          activityId: written.activityId,
          revisionId: written.revisionId,
          at: written.at,
        });
      }
    }
    return updates;
  }

  async remove(
    attachmentId: string,
    user: AuthUser,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
    principal?: AuthPrincipal,
    approvalId?: string,
  ): Promise<void> {
    const row = await this.prisma.attachment.findFirst({
      where: { id: attachmentId },
      select: {
        id: true,
        cardId: true,
        boardId: true,
        uploadedById: true,
        uploadedByTokenId: true,
        fileName: true,
        isInline: true,
        deletedAt: true,
        card: { select: { deletedAt: true } },
      },
    });
    if (!row || row.card.deletedAt !== null) throw new NotFoundException();

    // Uploader or board ADMIN — the comments rule (author-only) does not
    // fit files, where cleanup is a board-management concern. TASK-166:
    // a PAT "owns" only an upload attributed to the same token; a browser
    // session keeps the historical userId rule, and a legacy row without a
    // token id falls back to it.
    const ownUpload =
      attribution.actorType === "agent"
        ? row.uploadedByTokenId !== null
          ? row.uploadedByTokenId === attribution.apiTokenId
          : row.uploadedById === user.id
        : row.uploadedById === user.id;
    if (!ownUpload) {
      const membership = await this.prisma.boardMember.findFirst({
        where: {
          boardId: row.boardId,
          userId: user.id,
          acceptedAt: { not: null },
        },
        select: { role: true },
      });
      if (membership?.role !== "ADMIN") throw new ForbiddenException();
    }
    // A repeated DELETE is an idempotent no-op rather than a 404, but only
    // after the uploader/admin check above. It never claims an approval.
    if (row.deletedAt !== null) return;
    let approval: Awaited<ReturnType<ApprovalsService["authorizeOperation"]>> =
      null;
    if (!ownUpload) {
      // TASK-166: deleting another user's upload is admin + destructive.
      // The board role was checked first; the approval gate then applies the
      // token preset (admin), the board policy and the exact
      // `attachment.delete` plan. Without a header it creates the request and
      // refuses; with one it validates ownership/hash/status.
      approval = await this.approvals.authorizeOperation({
        boardId: row.boardId,
        userId: user.id,
        role: "ADMIN",
        principal,
        agentSessionId: attribution.agentSessionId,
        op: "attachment.delete",
        target: { boardId: row.boardId, attachmentId },
        body: {},
        ...(approvalId !== undefined ? { approvalId } : {}),
      });
    }

    const removed = await this.approvals.performOperation(approval, () =>
      this.boardWrite.run(
        row.boardId,
        async (tx) => {
          await assertBoardAcceptsWrites(tx, row.boardId);
          // Resolve the live row under the board lock first. A concurrent
          // repeat delete sees `null` here and skips the history preflight.
          const current = await tx.attachment.findFirst({
            where: {
              id: attachmentId,
              boardId: row.boardId,
              deletedAt: null,
              card: {
                deletedAt: null,
                column: { boardId: row.boardId, deletedAt: null },
              },
            },
            select: {
              id: true,
              cardId: true,
              descriptionDetached: true,
              mimeType: true,
              sizeBytes: true,
            },
          });
          if (current === null) return { kind: "noop" as const };
          // TASK-185.1: verify every affected comment before the attachment
          // row or any text moves. A gap commits only the marks and aborts.
          if (
            await this.preflightCommentHistory(tx, row.boardId, attachmentId)
          ) {
            return { kind: "gap" as const };
          }
          const updated = await tx.attachment.updateMany({
            where: { id: attachmentId, deletedAt: null },
            data: { deletedAt: new Date() },
          });
          if (updated.count === 0) return { kind: "noop" as const };
          await this.policy?.direct(tx, {
            operation: "attachment.delete",
            actorId: user.id,
            apiTokenId: attribution.apiTokenId,
            boardId: row.boardId,
            cardId: current.cardId,
            attachmentId,
            bytes: current.sizeBytes,
            media: current.mimeType.startsWith("video/") ? "video" : "file",
          });
          // TASK-108: inline media never incremented the counter, so they must
          // not decrement it either — that drift went negative over time.
          if (!row.isInline && !current.descriptionDetached) {
            await tx.card.update({
              where: { id: row.cardId },
              data: { attachmentCount: { decrement: 1 } },
            });
          }
          const commentUpdates = await this.scrubDeletedAttachment(
            tx,
            row.boardId,
            attachmentId,
            user.id,
            attribution,
          );
          const activity = await tx.activity.create({
            data: {
              boardId: row.boardId,
              cardId: row.cardId,
              type: "attachment_deleted",
              actorId: user.id,
              actorType: attribution.actorType,
              apiTokenId: attribution.apiTokenId,
              agentSessionId: attribution.agentSessionId,
              agentName: attribution.agentName,
              details: { attachmentId, fileName: row.fileName },
            },
          });
          return {
            kind: "ok" as const,
            activityId: activity.id,
            at: activity.createdAt.getTime(),
            commentUpdates,
          };
        },
        pauseGateFor(
          principal,
          attribution.agentSessionId,
          !ownUpload
            ? {
                action: "attachment.delete",
                approvalApplied: approval !== null,
              }
            : undefined,
        ),
        { lockUserId: user.id },
      ),
    );
    if (removed.kind === "noop") {
      noteFacts({ change: "unchanged" });
      // A concurrent request already removed the row; the approval was not
      // used, so make it usable again rather than leaving it consumed.
      if (approval !== null) {
        await this.approvals.releaseOperation(approval);
        // An approved destructive retry keeps main's contract: the claim is
        // released, but the caller learns the row was already removed.
        throw new NotFoundException("Attachment was already removed");
      }
      // A plain repeated delete (no approval claimed) stays an idempotent 200.
      return;
    }
    if (removed.kind === "gap") {
      // The approval was claimed before the transaction. A gap aborts the
      // destructive operation, so release the claim before the 409.
      if (approval !== null) await this.approvals.releaseOperation(approval);
      throw commentHistoryGapException();
    }
    if (approval !== null) {
      await this.approvals.consumeOperation(approval, user.id, principal, {
        operation: "attachment.delete",
        attachmentId,
      });
    }

    // TASK-88: the blob and its derivatives stay on disk — soft-delete is
    // reversible (`POST /admin/entities/attachments/:id/restore`), so a
    // restored attachment must still stream. The purge sweep reclaims the
    // files once the retention window passes.
    this.publish(
      row.boardId,
      row.cardId,
      removed.activityId,
      user.id,
      "attachment_deleted",
      attachmentId,
      attribution,
      removed.at,
    );
    for (const update of removed.commentUpdates) {
      this.publish(
        row.boardId,
        update.cardId,
        update.activityId,
        user.id,
        "comment_updated",
        update.commentId,
        attribution,
        update.at,
        update.revisionId,
      );
    }
    await touchAgentSessionAfterWrite(
      this.prisma,
      this.realtime,
      attribution.agentSessionId,
      this.policy,
    );
  }

  /**
   * TASK-177.7: restore a normally-listed card file that was soft-deleted
   * within the retention window. Inline/description uploads are excluded by
   * the Recently deleted listing, so this path only has to keep the file
   * list + badge consistent. The blob was never removed on delete (TASK-88).
   */
  async restoreItem(
    boardId: string,
    attachmentId: string,
    actorId: string,
    deletedAfter: Date,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
    principal?: AuthPrincipal,
  ): Promise<void> {
    const preRead = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, boardId },
      select: { cardId: true, deletedAt: true },
    });
    if (!preRead) {
      throw new NotFoundException("Attachment not found");
    }
    // Repeated restore after a lost response is a no-op, not a 404.
    if (preRead.deletedAt === null) return;

    const restored = await this.boardWrite.run(
      boardId,
      async (tx) => {
        await assertBoardAcceptsWrites(tx, boardId);
        const row = await tx.attachment.findFirst({
          where: {
            id: attachmentId,
            boardId,
            isInline: false,
            descriptionEmbed: false,
            descriptionDetached: false,
            card: { deletedAt: null, column: { boardId, deletedAt: null } },
          },
          select: {
            id: true,
            cardId: true,
            fileName: true,
            deletedAt: true,
            mimeType: true,
            sizeBytes: true,
          },
        });
        if (!row) throw new NotFoundException("Attachment not found");
        if (row.deletedAt === null) return null;
        if (row.deletedAt < deletedAfter) {
          throw new GoneException({
            message:
              "This file is past the retention period and can no longer be restored",
            code: "retention_expired",
          });
        }
        const live = await tx.attachment.count({
          where: { cardId: row.cardId, deletedAt: null },
        });
        if (live >= LIMITS.attachmentsPerCard) {
          throw new ConflictException({
            message: `Card already holds ${LIMITS.attachmentsPerCard} files`,
            code: "attachment_limit",
            limit: LIMITS.attachmentsPerCard,
          });
        }
        await tx.attachment.update({
          where: { id: row.id, deletedAt: row.deletedAt },
          data: { deletedAt: null },
        });
        await this.policy?.direct(tx, {
          operation: "attachment.restore",
          actorId,
          apiTokenId: attribution.apiTokenId,
          boardId,
          cardId: row.cardId,
          attachmentId,
          bytes: row.sizeBytes,
          media: row.mimeType.startsWith("video/") ? "video" : "file",
        });
        await tx.card.update({
          where: { id: row.cardId },
          data: { attachmentCount: { increment: 1 } },
        });
        const activity = await tx.activity.create({
          data: {
            boardId,
            cardId: row.cardId,
            type: "attachment_restored",
            actorId,
            actorType: attribution.actorType,
            apiTokenId: attribution.apiTokenId,
            agentSessionId: attribution.agentSessionId,
            agentName: attribution.agentName,
            details: { attachmentId: row.id, fileName: row.fileName },
          },
        });
        return {
          cardId: row.cardId,
          activityId: activity.id,
          at: activity.createdAt.getTime(),
        };
      },
      pauseGateFor(principal, attribution.agentSessionId),
      { lockUserId: actorId },
    );
    if (restored === null) return;

    this.publish(
      boardId,
      restored.cardId,
      restored.activityId,
      actorId,
      "attachment_restored",
      attachmentId,
      attribution,
      restored.at,
    );
    await touchAgentSessionAfterWrite(
      this.prisma,
      this.realtime,
      attribution.agentSessionId,
      this.policy,
    );
  }

  private publish(
    boardId: string,
    cardId: string,
    activityId: string,
    actorId: string,
    kind:
      | "attachment_added"
      | "attachment_deleted"
      | "attachment_restored"
      | "comment_updated",
    detail: string,
    attribution: RequestAttribution,
    at: number = Date.now(),
    revisionId?: string | null,
  ): void {
    noteEntity("card", cardId, "parent", boardId);
    noteEntity(
      kind === "comment_updated" ? "comment" : "attachment",
      detail,
      "target",
      boardId,
    );
    noteEntity("activity", activityId, "returned", boardId);
    noteEntity("revision", revisionId, "target", boardId);
    if (kind !== "comment_updated")
      noteFacts({
        change:
          kind === "attachment_added"
            ? "created"
            : kind === "attachment_deleted"
              ? "deleted"
              : "restored",
      });
    // TASK-185.2: an attachment scrub that made a real text edit is a
    // comment update too — the frame carries both ids, never the text.
    const commentId = kind === "comment_updated" ? detail : undefined;
    this.realtime.publish(boardId, {
      type: "activity",
      id: activityId,
      boardId,
      cardId,
      actorId,
      actorType: attribution.actorType,
      at,
      kind,
      detail,
      ...(commentId !== undefined
        ? { commentId, ...(revisionId ? { revisionId } : {}) }
        : {}),
      ...(attribution.apiTokenId ? { apiTokenId: attribution.apiTokenId } : {}),
      ...(attribution.agentSessionId
        ? { agentSessionId: attribution.agentSessionId }
        : {}),
      ...(attribution.agentName ? { agentName: attribution.agentName } : {}),
    });
  }
}

export function toAttachmentDto(row: {
  id: string;
  cardId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedById: string;
  uploadedByTokenId?: string | null;
  uploadedBySessionId?: string | null;
  transcodeStatus: string;
  thumbnailName?: string | null;
  posterName?: string | null;
  createdAt: Date;
}): AttachmentDto {
  return {
    id: row.id,
    cardId: row.cardId,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    uploadedById: row.uploadedById,
    uploadedByTokenId: row.uploadedByTokenId ?? null,
    uploadedBySessionId: row.uploadedBySessionId ?? null,
    transcodeStatus: row.transcodeStatus as AttachmentDto["transcodeStatus"],
    hasThumbnail: Boolean(row.thumbnailName),
    hasPoster: Boolean(row.posterName),
    createdAt: row.createdAt.getTime(),
  };
}

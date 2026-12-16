import { noteFacts } from "@/common/journal-entities";
import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import type { Request, Response } from "express";
import type { AttachmentDto } from "@janosik/shared";

import { BoardRoles } from "@/common/board-roles.decorator";
import { CardAccessGuard } from "@/common/card-access.guard";
import { CurrentMembership } from "@/common/current-membership.decorator";
import type { BoardMember } from "@prisma/client";
import {
  hashUploadRequest,
  idempotencyActorKey,
  IdempotencyService,
  normalizeIdempotencyKey,
} from "@/common/idempotency.service";
import { CurrentUser } from "@/auth/current-user.decorator";
import type { AuthUser } from "@/auth/auth.types";
import type { AgentSessionContext, AuthPrincipal } from "@/auth/auth-principal";
import { CurrentAgentSession, CurrentPrincipal } from "@/auth/auth-principal";
import { requestAttribution } from "@/auth/request-attribution";
import { AttachmentsService } from "./attachments.service";
import {
  AttachmentUploadInterceptor,
  type AttachmentUploadRequest,
} from "./attachment-upload.interceptor";
import { MediaService } from "./media.service";
import { StorageService } from "./storage.service";
import { UploadRateGuard } from "./upload-rate.guard";

/**
 * Card file attachments (TASK-47). REST like the comments (§7.6.1) — the
 * command loop carries no binaries. `CardAccessGuard` resolves the owning
 * board from `cardId`/`attachmentId` and enforces membership + `@BoardRoles`.
 */
@Controller()
@UseGuards(CardAccessGuard)
export class AttachmentsController {
  constructor(
    private readonly attachments: AttachmentsService,
    private readonly storage: StorageService,
    private readonly media: MediaService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get("attachments/:attachmentId/board-context")
  boardContext(@CurrentMembership() membership: BoardMember): {
    boardId: string;
  } {
    return { boardId: membership.boardId };
  }

  /** Upload one file (multipart field `file`); ≤ `LIMITS.attachmentSize`.
   *  `?inline=1` marks the blob as body-embedded media (pasted into the
   *  description/comment): hidden from the list, no counter/activity. */
  @Post("cards/:cardId/attachments")
  @BoardRoles("ADMIN", "MEMBER")
  // The upload budget runs before the multipart body is read (TASK-147
  // follow-up): a guard, not a service check, is what bounds peak memory.
  @UseGuards(UploadRateGuard)
  @UseInterceptors(AttachmentUploadInterceptor)
  async create(
    @Param("cardId") cardId: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @CurrentAgentSession() session: AgentSessionContext | undefined,
    @Req() request: AttachmentUploadRequest,
    @Query("inline") inline?: string,
    @Query("description") description?: string,
    @Headers("idempotency-key") rawKey?: string,
  ): Promise<AttachmentDto> {
    const isInline = inline === "1" || inline === "true";
    const isDescription = description === "1" || description === "true";
    const { file, uploadAdmission } = request;
    const reservation =
      uploadAdmission?.kind === "reserved"
        ? uploadAdmission.reservation
        : undefined;
    if (!file?.path)
      throw new BadRequestException({
        message: "File is required",
        field: "file",
      });
    const scratch = await this.storage.temporaryUpload(file.path);
    try {
      const key = normalizeIdempotencyKey(rawKey);
      if (key === undefined) {
        return await this.attachments.create(
          cardId,
          user,
          file,
          isInline,
          requestAttribution(principal, session?.id),
          isDescription,
          principal,
          undefined,
          reservation,
        );
      }
      // The fingerprint covers the blob bytes too: the same key with another
      // file is a client bug, not a retry, and must not return the first file.
      const requestHash = await hashUploadRequest(
        {
          cardId,
          inline: isInline,
          description: isDescription,
          fileName: file.originalname,
          mimeType: file.mimetype,
          size: file.size,
        },
        await scratch.stream(),
      );
      const uploadResult = (body: AttachmentDto) => ({
        body,
        status: HttpStatus.CREATED,
        resourceId: body.id,
      });
      const outcome = await this.idempotency.run<AttachmentDto>({
        scope: "upload_attachment",
        key,
        actorKey: idempotencyActorKey(user.id, principal),
        requestHash,
        replayOnly: uploadAdmission?.kind === "replay",
        run: async (complete) => {
          const attachment = await this.attachments.create(
            cardId,
            user,
            file,
            isInline,
            requestAttribution(principal, session?.id),
            isDescription,
            principal,
            async (tx, body) => complete?.(tx, uploadResult(body)),
            reservation,
          );
          return uploadResult(attachment);
        },
      });
      if (outcome.replayed) noteFacts({ change: "replayed" });
      return outcome.body;
    } finally {
      // A bad Idempotency-Key, a replay, a conflict or a hashing failure never
      // reaches the service cleanup, so the retry's temporary upload must
      // still be dropped here. A successful create has already renamed it,
      // and `force` makes that a no-op.
      await scratch.remove();
    }
  }

  /** Live attachments of one card, newest-first. */
  @Get("cards/:cardId/attachments")
  async list(
    @Param("cardId") cardId: string,
    @Query("detached") detached: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttachmentDto[]> {
    const [items, total] = await Promise.all([
      this.attachments.list(cardId, detached === "1"),
      this.attachments.countLive(cardId),
    ]);
    // L20: the UI's cap must include inline/description media, which the
    // list hides. A header keeps the body shape (and every existing client)
    // unchanged.
    res.setHeader("X-Attachment-Count", String(total));
    return items;
  }

  /**
   * Stream the blob to board members. `storedName` is server-generated, so
   * the metadata join is trusted; `Content-Disposition: attachment` keeps
   * browsers from rendering scriptable payloads inline.
   */
  @Get("attachments/:attachmentId/content")
  async content(
    @Param("attachmentId") attachmentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const { meta, storedName } = await this.attachments.content(attachmentId);
    res.setHeader("Content-Type", meta.mimeType);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(meta.fileName)}`,
    );
    // Range-aware (TASK-107): video/audio players can seek.
    await this.storage.send(this.storage.attachmentPath(storedName), res, req);
  }

  /**
   * TASK-70 thumbnail: the ffmpeg-made preview when ready, otherwise the
   * original blob for images (the UI always has *something* to show). Videos
   * have no thumbnail — the poster route covers them.
   */
  @Get("attachments/:attachmentId/thumbnail")
  async thumbnail(
    @Param("attachmentId") attachmentId: string,
    @Res() res: Response,
  ): Promise<void> {
    const derivative = await this.media.derivativePath(
      attachmentId,
      "thumbnail",
    );
    if (derivative !== null) {
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=86400");
      await this.storage.send(derivative, res);
      return;
    }
    const { meta, storedName } = await this.attachments.content(attachmentId);
    if (!meta.mimeType.startsWith("image/")) throw new NotFoundException();
    res.setHeader("Content-Type", meta.mimeType);
    // TASK-76: the fallback serves the raw original (server-sniffed type);
    // `attachment` + `nosniff` keeps a mislabeled blob from ever rendering.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(meta.fileName)}`,
    );
    res.setHeader("Cache-Control", "private, max-age=3600");
    await this.storage.send(this.storage.attachmentPath(storedName), res);
  }

  /** TASK-70 poster: the first meaningful frame of a video, if generated. */
  @Get("attachments/:attachmentId/poster")
  async poster(
    @Param("attachmentId") attachmentId: string,
    @Res() res: Response,
  ): Promise<void> {
    const derivative = await this.media.derivativePath(attachmentId, "poster");
    if (derivative === null) throw new NotFoundException();
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "private, max-age=86400");
    await this.storage.send(derivative, res);
  }

  @Delete("attachments/:attachmentId")
  @BoardRoles("ADMIN", "MEMBER")
  @HttpCode(HttpStatus.OK)
  async remove(
    @Param("attachmentId") attachmentId: string,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
    @CurrentAgentSession() session: AgentSessionContext | undefined,
    @Headers("x-approval-id") approvalId: string | undefined,
  ): Promise<{ status: "ok" }> {
    await this.attachments.remove(
      attachmentId,
      user,
      requestAttribution(principal, session?.id),
      principal,
      approvalId,
    );
    return { status: "ok" };
  }
}

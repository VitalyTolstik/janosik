import {
  BadRequestException,
  ConflictException,
  type CallHandler,
  type ExecutionContext,
  Injectable,
  Logger,
  type NestInterceptor,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
  UnauthorizedException,
} from "@nestjs/common";
import {
  applyDefaultLimits,
  runMulter,
} from "@nestjs/platform-express/multer/multer/multer.utils";
import type { BoardMember } from "@prisma/client";
import { LIMITS } from "@janosik/shared";
import type { Request, Response } from "express";
import multer from "multer";
import { defer, lastValueFrom } from "rxjs";
import type { PrincipalRequest } from "@/auth/auth-principal";
import type { AuthUser } from "@/auth/auth.types";
import {
  IdempotencyService,
  idempotencyActorKey,
  normalizeIdempotencyKey,
} from "@/common/idempotency.service";
import { PolicyGate, WritePolicyDenied } from "@/common/write-policy";
import {
  AttachmentsService,
  type AttachmentReservation,
} from "./attachments.service";
import { StorageService } from "./storage.service";

type UploadAdmission =
  | { kind: "reserved"; reservation: AttachmentReservation }
  | { kind: "replay"; bytes: number };

export interface AttachmentUploadRequest extends Request, PrincipalRequest {
  user?: AuthUser;
  boardMembership?: BoardMember;
  uploadAdmission?: UploadAdmission;
}

@Injectable()
export class AttachmentUploadInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AttachmentUploadInterceptor.name);

  constructor(
    private readonly attachments: AttachmentsService,
    private readonly storage: StorageService,
    private readonly idempotency: IdempotencyService,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const http = context.switchToHttp();
    const request = http.getRequest<AttachmentUploadRequest>();
    const response = http.getResponse<Response>();
    return defer(async () => {
      const admission = this.policy ? await this.admit(request) : undefined;
      request.uploadAdmission = admission;
      const reservation =
        admission?.kind === "reserved" ? admission.reservation : undefined;
      try {
        if (
          request.aborted ||
          response.destroyed ||
          (request.destroyed && !request.complete)
        ) {
          throw new BadRequestException("Upload ended before file intake");
        }
        await this.receive(request, response, admission);
        return await lastValueFrom(next.handle());
      } finally {
        // The controller cleans up after validation or commit. This also covers
        // an exception before parameter binding or when the request is aborted.
        if (request.file?.path) {
          await this.storage
            .temporaryUpload(request.file.path)
            .then((file) => file.remove())
            .catch(() => undefined);
        }
        if (reservation) {
          await this.attachments.releaseUpload(reservation).catch(() => {
            this.logger.warn(
              "Could not release upload reservation; it will expire",
            );
          });
        }
      }
    });
  }

  private async admit(
    request: AttachmentUploadRequest,
  ): Promise<UploadAdmission> {
    const { user, auth, agentSession, boardMembership } = request;
    const { cardId } = request.params;
    if (!user || !boardMembership) throw new UnauthorizedException();
    if (typeof cardId !== "string") throw new NotFoundException();
    const key = normalizeIdempotencyKey(request.get("idempotency-key"));
    if (key !== undefined) {
      const bytes = await this.idempotency.completedUploadBytes(
        idempotencyActorKey(user.id, auth),
        key,
      );
      if (bytes !== null) return { kind: "replay", bytes };
    }

    const reservation = await this.attachments.reserveUpload(
      {
        actorId: user.id,
        apiTokenId: auth?.apiTokenId ?? null,
        boardId: boardMembership.boardId,
        cardId,
      },
      auth,
      agentSession?.id,
    );
    return { kind: "reserved", reservation };
  }

  private async receive(
    request: AttachmentUploadRequest,
    response: Response,
    admission: UploadAdmission | undefined,
  ) {
    const sizeRule =
      admission?.kind === "reserved"
        ? admission.reservation.limits.fileSize
        : undefined;
    const planBytes = sizeRule?.bytes;
    const maxBytes = Math.min(
      LIMITS.attachmentSize,
      planBytes ??
        (admission?.kind === "replay"
          ? admission.bytes
          : LIMITS.attachmentSize),
    );
    const options = applyDefaultLimits({
      ...this.storage.createMulterOptions(),
      limits: { files: 1, fileSize: maxBytes },
    });
    try {
      await runMulter(multer(options).single("file"), request, response);
    } catch (error) {
      if (
        error instanceof PayloadTooLargeException &&
        admission?.kind === "replay"
      ) {
        throw new ConflictException({
          message:
            "Idempotency-Key was already used with a different request body",
          code: "idempotency_conflict",
          field: "Idempotency-Key",
          retryable: false,
        });
      }
      if (
        error instanceof PayloadTooLargeException &&
        sizeRule !== undefined &&
        sizeRule.bytes < LIMITS.attachmentSize
      ) {
        throw new WritePolicyDenied(
          {
            message: "The file exceeds the plan's size limit",
            code: sizeRule.code,
          },
          413,
          sizeRule.quota,
          sizeRule.audit ? [sizeRule.audit] : undefined,
        );
      }
      throw error;
    }
  }
}

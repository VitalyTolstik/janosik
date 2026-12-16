import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";

import { ApprovalsModule } from "@/approvals/approvals.module";
import { AuthModule } from "@/auth/auth.module";
import { CardAccessGuard } from "@/common/card-access.guard";
import { RealtimeModule } from "@/realtime/realtime.module";
import { queuesEnabled } from "@/ops/queue-core";
import { AttachmentsController } from "./attachments.controller";
import { AttachmentUploadInterceptor } from "./attachment-upload.interceptor";
import { AttachmentsService } from "./attachments.service";
import { MediaService } from "./media.service";
import { MediaCommit } from "./media-commit";
import { MediaProcessor } from "./media.processor";
import { UploadModule } from "./upload.module";
import { TranscodeProcessor } from "./transcode.processor";
import { TRANSCODE_QUEUE, TranscodeService } from "./transcode.service";
import { MEDIA_QUEUE } from "./media.service";
import { UploadRateGuard } from "./upload-rate.guard";

/** Card file attachments (TASK-47): upload/stream/delete on local disk.
 * TASK-50 adds the background video transcode ("ужиматор"); TASK-66 moves
 * it (and TASK-70 image/video derivatives) onto BullMQ when Redis is set. */
@Module({
  imports: [
    AuthModule,
    UploadModule,
    ApprovalsModule,
    RealtimeModule,
    ...(queuesEnabled
      ? [
          BullModule.registerQueue({ name: TRANSCODE_QUEUE }),
          BullModule.registerQueue({ name: MEDIA_QUEUE }),
        ]
      : []),
  ],
  controllers: [AttachmentsController],
  providers: [
    AttachmentsService,
    AttachmentUploadInterceptor,
    MediaCommit,
    TranscodeService,
    MediaService,
    CardAccessGuard,
    UploadRateGuard,
    ...(queuesEnabled ? [TranscodeProcessor, MediaProcessor] : []),
  ],
  exports: [AttachmentsService, UploadModule, TranscodeService, MediaService],
})
export class AttachmentsModule {}

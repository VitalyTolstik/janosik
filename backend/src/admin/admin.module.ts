import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { BullModule } from "@nestjs/bullmq";
import type { StringValue } from "ms";
import { queuesEnabled } from "@/ops/queue-core";
import { AttachmentsModule } from "@/attachments/attachments.module";
import { AuthModule } from "@/auth/auth.module";
import { BoardsModule } from "@/boards/boards.module";
import { CommandsModule } from "@/commands/commands.module";
import { CommentsModule } from "@/comments/comments.module";
import { env } from "@/config/env";
import { OAuthModule } from "@/oauth/oauth.module";
import { RealtimeModule } from "@/realtime/realtime.module";
import { ShareModule } from "@/share/share.module";
import { AdminAuthController } from "./admin-auth.controller";
import { AdminAuthService } from "./admin-auth.service";
import { JournalCapacityService } from "./journal-capacity.service";
import { AdminJournalController } from "./admin-journal.controller";
import { AdminController } from "./admin.controller";
import { AdminExtensionKeysController } from "./admin-extension-keys.controller";
import { AdminJwtAuthGuard } from "./admin-jwt-auth.guard";
import { AdminJwtStrategy } from "./admin-jwt.strategy";
import { AdminFilterOptionsService } from "./admin-filter-options.service";
import { AdminEntitiesService } from "./admin-entities.service";
import { AdminService } from "./admin.service";
import { AnnouncementsController } from "./announcements.controller";
import { CommsService } from "./comms.service";
import { DemoService } from "./demo.service";
import { DemoQueueService, DEMO_QUEUE } from "./demo-queue.service";
import { DemoProcessor } from "./demo.processor";
import { ExportsService, EXPORTS_QUEUE } from "./exports.service";
import { ExportsProcessor } from "./exports.processor";
import { ObservabilityService } from "./observability.service";
import { SecurityService } from "./security.service";
import { SecurityEventsService } from "./security-events.service";
import { ThrottleSettingsService } from "./throttle-settings.service";

/**
 * Master-account module (TASK-36): its own auth contour and data plane.
 * `BoardsModule`/`CommandsModule` are imported so board content is created
 * and moderated through the very same services the user API uses — the
 * command log stays the single source of truth, nothing is written twice.
 * TASK-59…65 add user support, moderation, ops flags, comms, compliance,
 * observability and security to the panel.
 */
@Module({
  imports: [
    JwtModule.register({
      secret: env.JWT_SECRET,
      signOptions: { expiresIn: env.ACCESS_TOKEN_TTL as StringValue },
    }),
    BoardsModule,
    CommandsModule,
    CommentsModule,
    AttachmentsModule,
    AuthModule,
    OAuthModule,
    ShareModule,
    RealtimeModule,
    ...(queuesEnabled
      ? [
          BullModule.registerQueue({ name: DEMO_QUEUE }),
          BullModule.registerQueue({ name: EXPORTS_QUEUE }),
        ]
      : []),
  ],
  controllers: [
    AdminAuthController,
    AdminController,
    AdminExtensionKeysController,
    AdminJournalController,
    AnnouncementsController,
  ],
  providers: [
    AdminEntitiesService,
    AdminFilterOptionsService,
    AdminAuthService,
    AdminJwtStrategy,
    AdminJwtAuthGuard,
    AdminService,
    ThrottleSettingsService,
    DemoService,
    DemoQueueService,
    ExportsService,
    ...(queuesEnabled ? [DemoProcessor, ExportsProcessor] : []),
    CommsService,
    SecurityService,
    SecurityEventsService,
    JournalCapacityService,
    ObservabilityService,
  ],
  exports: [ExportsService],
})
export class AdminModule {}

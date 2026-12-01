import { Global, Module } from "@nestjs/common";
import { AuthModule } from "@/auth/auth.module";
import { CommandsModule } from "@/commands/commands.module";
import { RealtimeModule } from "@/realtime/realtime.module";
import { AttentionService } from "./attention.service";
import { NotificationsController } from "./notifications.controller";
import { UserEventsController } from "./user-events.controller";

/**
 * TASK-166.9 attention inbox. Global like `SecurityAuditModule`: approvals,
 * comments, board-quota errors and the maintenance sweep all record attention
 * events without threading the provider through every feature module.
 *
 * INBOX-09 adds the session-only personal stream. It imports the command
 * module only for `StreamAccessService`, which owns the shared SSE
 * re-validation rules (token expiry, stamp, logout family).
 */
@Global()
@Module({
  imports: [AuthModule, RealtimeModule, CommandsModule],
  controllers: [NotificationsController, UserEventsController],
  providers: [AttentionService],
  exports: [AttentionService],
})
export class NotificationsModule {}

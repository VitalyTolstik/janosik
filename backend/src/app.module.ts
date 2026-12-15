import { Module, type DynamicModule } from "@nestjs/common";
import type { RuntimeHost } from "./runtime";
import { WritePolicyModule } from "./common/write-policy";
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { BullModule } from "@nestjs/bullmq";
import { ThrottlerModule } from "@nestjs/throttler";
import { env } from "@/config/env";
import { throttleLimit } from "@/config/throttle";
import { AgentRateLimitInterceptor } from "@/common/agent-rate-limit.interceptor";
import { ApiExceptionFilter } from "@/common/api-exception.filter";
import {
  createSharedThrottlerStorage,
  SHARED_THROTTLER_STORAGE,
  SharedThrottlerShutdown,
} from "@/common/shared-throttler";
import { principalTracker } from "@/common/throttle-tracker";
import { PrismaModule } from "@/common/prisma/prisma.module";
import { SecurityAuditModule } from "@/common/security-audit/security-audit.module";
import { BoardWriteModule } from "@/common/board-write.module";
import { HotPathCacheModule } from "@/common/hot-path-cache.module";
import { BoardAggregateCacheModule } from "@/boards/board-aggregate-cache.module";
import { IdempotencyModule } from "@/common/idempotency.module";
import { TrafficModule } from "@/common/traffic.module";
import { HealthModule } from "@/health/health.module";
import { MailerModule } from "@/mailer/mailer.module";
import { PasswordResetThrottlerGuard } from "@/auth/password-reset-throttler.guard";
import { PasswordResetAuditService } from "@/auth/password-reset-audit.service";
import { AuthModule } from "@/auth/auth.module";
import { UsersModule } from "@/users/users.module";
import { AccountDeletionModule } from "@/users/account-deletion.module";
import { BoardsModule } from "@/boards/boards.module";
import { CommandsModule } from "@/commands/commands.module";
import { ApprovalsModule } from "@/approvals/approvals.module";
import { PlansModule } from "@/plans/plans.module";
import { RunsModule } from "@/runs/runs.module";
import { AgentSessionsModule } from "@/agent-sessions/agent-sessions.module";
import { AgentsModule } from "@/agents/agents.module";
import { ActivityModule } from "@/activity/activity.module";
import { NotificationsModule } from "@/notifications/notifications.module";
import { CommentsModule } from "@/comments/comments.module";
import { AttachmentsModule } from "@/attachments/attachments.module";
import { InvitationsModule } from "@/invitations/invitations.module";
import { OAuthModule } from "@/oauth/oauth.module";
import { ShareModule } from "@/share/share.module";
import { AdminModule } from "@/admin/admin.module";
import { OpsModule } from "@/ops/ops.module";
import { QueuesModule } from "@/queues/queues.module";
import { MaintenanceGuard } from "@/ops/maintenance.guard";
import { PerUserRateLimitInterceptor } from "@/ops/per-user-rate-limit.interceptor";

/**
 * TASK-36 state: auth, boards/membership, commands (columns/cards/labels/
 * checklists), activity feeds, comments, file attachments (TASK-47) and the
 * master-account admin module are live.
 */
// TASK-200.12: one optional adapter shared by every replica. `undefined`
// when REDIS_URL is empty, which keeps the stock in-process storage for a
// bare single-node self-host.
const sharedThrottler = createSharedThrottlerStorage();

@Module({
  imports: [
    // B-8: buckets are per principal (user / known PAT, else IP — see
    // `principalTracker`) and shared across nodes through Redis when one is
    // configured.
    ThrottlerModule.forRoot({
      throttlers: [
        { name: "default", ttl: 60_000, limit: () => throttleLimit() },
      ],
      getTracker: (req) => principalTracker(req),
      ...(sharedThrottler !== undefined
        ? { storage: sharedThrottler.storage }
        : {}),
    }),
    PrismaModule,
    HotPathCacheModule,
    BoardAggregateCacheModule,
    SecurityAuditModule,
    BoardWriteModule,
    IdempotencyModule,
    TrafficModule,
    MailerModule,
    HealthModule,
    AuthModule,
    UsersModule,
    AccountDeletionModule,
    BoardsModule,
    CommandsModule,
    ApprovalsModule,
    PlansModule,
    RunsModule,
    AgentSessionsModule,
    AgentsModule,
    ActivityModule,
    NotificationsModule,
    CommentsModule,
    AttachmentsModule,
    InvitationsModule,
    OAuthModule,
    ShareModule,
    AdminModule,
    OpsModule,
    QueuesModule,
    // BullMQ root config (TASK-62) — only when a Redis URL is configured;
    // `OpsModule` then registers the broadcast queue and its worker.
    ...(env.REDIS_URL.trim().length > 0
      ? [
          BullModule.forRootAsync({
            useFactory: () => ({
              connection: { url: env.REDIS_URL },
            }),
          }),
        ]
      : []),
  ],
  providers: [
    // TASK-200.12: close the shared Redis throttler connection on shutdown so
    // a rolling replica restart can finish without SIGKILL.
    ...(sharedThrottler !== undefined
      ? [
          {
            provide: SHARED_THROTTLER_STORAGE,
            useValue: sharedThrottler.storage,
          },
          SharedThrottlerShutdown,
        ]
      : []),
    PasswordResetAuditService,
    { provide: APP_GUARD, useClass: PasswordResetThrottlerGuard },
    { provide: APP_GUARD, useClass: MaintenanceGuard },
    { provide: APP_INTERCEPTOR, useClass: PerUserRateLimitInterceptor },
    // TASK-166.10: per-session and per-board agent budgets. Runs after the
    // guards so the resolved session/board attribution is available.
    { provide: APP_INTERCEPTOR, useClass: AgentRateLimitInterceptor },
    // TASK-166.4: one envelope for every REST error. Registered after the
    // modules so `TrafficService` is injectable.
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
})
export class AppModule {
  static register(host: RuntimeHost): DynamicModule {
    return {
      module: AppModule,
      imports:
        host.mode === "extended" ? [WritePolicyModule.register(host)] : [],
    };
  }
}

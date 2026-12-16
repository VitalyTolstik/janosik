import type {
  OnApplicationBootstrap,
  OnModuleInit,
  Type,
} from "@nestjs/common";
import { BullRegistrar, type WorkerHost } from "@nestjs/bullmq";
import { DemoProcessor } from "@/admin/demo.processor";
import { DemoService } from "@/admin/demo.service";
import { ExportsProcessor } from "@/admin/exports.processor";
import { ExportsService } from "@/admin/exports.service";
import { JournalCapacityService } from "@/admin/journal-capacity.service";
import { ThrottleSettingsService } from "@/admin/throttle-settings.service";
import { MediaProcessor } from "@/attachments/media.processor";
import { MediaService } from "@/attachments/media.service";
import { TranscodeProcessor } from "@/attachments/transcode.processor";
import { TranscodeService } from "@/attachments/transcode.service";
import { ApiTokenService } from "@/auth/api-token.service";
import { PasswordResetThrottlerGuard } from "@/auth/password-reset-throttler.guard";
import { CardIssueKeyRepairService } from "@/cards/card-issue-key-repair.service";
import { JournalHistoryService } from "@/common/journal-history.service";
import { JournalService } from "@/common/journal.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { EmailSettingsService } from "@/mailer/email-settings.service";
import { MailQueueService } from "@/mailer/mail-queue.service";
import { MailProcessor } from "@/mailer/mail.processor";
import { NotificationDeliveryService } from "@/mailer/notification-delivery.service";
import { BroadcastQueueService } from "@/ops/broadcast-queue.service";
import { BroadcastProcessor } from "@/ops/broadcast.processor";
import {
  CommsSchedulerService,
  type CommsJobKind,
} from "@/ops/comms-scheduler.service";
import { CommsProcessor } from "@/ops/comms.processor";
import { MaintenanceQueueService } from "@/ops/maintenance-queue.service";
import { MaintenanceProcessor } from "@/ops/maintenance.processor";
import {
  MaintenanceService,
  type MaintenanceJobName,
} from "@/ops/maintenance.service";
import type { QueueName } from "@/ops/queue-core";
import { QueuesBoardService } from "@/queues/queues.module";
import { PresenceService } from "@/realtime/presence.service";
import { RealtimeService } from "@/realtime/realtime.service";
import { AccountDeletionService } from "@/users/account-deletion.service";
import {
  exempt,
  operation,
  type Decision,
  type Method,
  type Review,
} from "./decision";

function startup(owner: Type<OnModuleInit>, decision: Decision): Review {
  return { owner, method: "onModuleInit", source: "startup", decision };
}

function bootstrap(
  owner: Type<OnApplicationBootstrap>,
  decision: Decision,
): Review {
  return {
    owner,
    method: "onApplicationBootstrap",
    source: "startup",
    decision,
  };
}

// These hooks are registered even when their timers are disabled in tests.
// The dashboard is mounted on Express inside the hook, outside Nest routes.
export const startupReviews = [
  startup(PasswordResetThrottlerGuard, exempt("Configure throttle buckets.")),
  startup(PrismaService, exempt("Open the database connection.")),
  startup(RealtimeService, exempt("Manage pub/sub connections and liveness.")),
  startup(PresenceService, exempt("Expire transient presence.")),
  startup(
    JournalHistoryService,
    exempt("Initialize journal namespace and history reader."),
  ),
  startup(EmailSettingsService, exempt("Load transport configuration.")),
  startup(ThrottleSettingsService, exempt("Load rate limits.")),
  bootstrap(JournalCapacityService, exempt("Poll journal capacity.")),
  startup(
    QueuesBoardService,
    operation(
      "QueuesBoardService",
      "Mount the optional OWNER queue dashboard",
      "Reauthorize every request. Redelivery uses the queue's operation identity.",
    ),
  ),
  startup(
    CardIssueKeyRepairService,
    operation(
      "CardIssueKeyRepairService.repair",
      "Repair missing keys in board batches",
      "Restrict each pass to remaining keyless cards.",
    ),
  ),
  startup(
    NotificationDeliveryService,
    operation(
      "NotificationDeliveryService.kick",
      "Resume durable notification dispatch",
      "Recover by delivery ID and lease.",
    ),
  ),
  startup(
    MediaService,
    operation(
      "MediaService.enqueue",
      "Recover pending derivatives on startup and retry stranded work periodically",
      "Resume by attachment ID and source version.",
    ),
  ),
  startup(
    TranscodeService,
    operation(
      "TranscodeService.enqueue",
      "Recover pending encodes on startup and retry stranded work periodically",
      "Resume by attachment ID and source version.",
    ),
  ),
  startup(
    ExportsService,
    operation(
      "ExportsService.onModuleInit",
      "Requeue pending stored exports on startup and retry stranded reservations periodically",
      "Resume by export ID. Verify current requester access before publication.",
    ),
  ),
  startup(
    MaintenanceQueueService,
    operation(
      "MaintenanceQueueService.applySchedule",
      "Reconcile local or Redis maintenance schedule",
      "Reuse the scheduler identity.",
    ),
  ),
  startup(
    CommsSchedulerService,
    operation(
      "CommsSchedulerService.applySchedule",
      "Reconcile local or Redis mail schedules",
      "Reuse one schedule per job kind.",
    ),
  ),
];

export const redisStartup = startup(
  BullRegistrar,
  exempt("Register BullMQ workers. Each processor is inventoried separately."),
);

// Explicit service boundaries for local dispatch. Nest discovers registered
// methods, not a private timer callback or an arbitrary Promise continuation.
function target<T>(
  owner: Type<T>,
  method: Method<T>,
  effects: string,
  retry: string,
): Review {
  return {
    owner,
    method,
    source: "local",
    decision: operation(owner.name + "." + method, effects, retry),
  };
}

export const sharedPaths = [
  target(
    DemoService,
    "start",
    "Provision resources and launch local demo tasks when Redis is absent",
    "Use the same run and cleanup manifest as the worker.",
  ),
  target(
    JournalHistoryService,
    "begin",
    "Record request or job attempts",
    "Use the same attempt identity on retry.",
  ),
  target(
    JournalHistoryService,
    "finish",
    "Complete attempt and link references",
    "Reconcile by attempt identity before retrying.",
  ),
  target(
    JournalHistoryService,
    "onModuleDestroy",
    "Drain pending journal history",
    "Flush remaining attempts during shutdown.",
  ),
  target(
    JournalService,
    "onApplicationShutdown",
    "Publish lifecycle event and drain transport",
    "Flush pending browser and API events.",
  ),
  target(
    ApiTokenService,
    "authenticate",
    "PAT last-use timestamp on authenticated requests including GET",
    "A cache hit may skip the touch. Do not allocate a key.",
  ),
  target(
    CardIssueKeyRepairService,
    "repair",
    "Backfill missing issue keys",
    "Check the board namespace and remaining rows on each pass.",
  ),
  target(
    NotificationDeliveryService,
    "kick",
    "Drain pending mail after commit or from the recovery loop",
    "Reclaim stale deliveries by ID.",
  ),
];

function queue(owner: Type<WorkerHost>, first: Review, ...rest: Review[]) {
  return { owner, targets: [first, ...rest] };
}

const notification = target(
  NotificationDeliveryService,
  "deliver",
  "Claim delivery, send mail and record status",
  "Recheck eligibility and reuse the delivery ID across attempts.",
);

export const jobs = {
  media: queue(
    MediaProcessor,
    target(
      MediaService,
      "process",
      "Write thumbnails and posters, update metadata and publish activity",
      "Revalidate authority, source and status. Reconcile files after ambiguous commit.",
    ),
  ),
  transcode: queue(
    TranscodeProcessor,
    target(
      TranscodeService,
      "process",
      "Replace video metadata, publish activity and retire old bytes",
      "Revalidate authority, source and status. Finalize only the winning generation.",
    ),
  ),
  exports: queue(
    ExportsProcessor,
    target(
      ExportsService,
      "build",
      "Build stored export inline or asynchronously and retire stale artifacts",
      "Verify authority and pending export ID. Reconcile uncertain publication before cleanup.",
    ),
  ),
  demo: queue(
    DemoProcessor,
    target(
      DemoService,
      "executeRun",
      "Queued synthetic commands and comments",
      "Check run ID and manifest before each step.",
    ),
  ),
  mail: queue(
    MailProcessor,
    notification,
    target(
      MailQueueService,
      "deliver",
      "Send transactional mail",
      "Honor suppression. An ambiguous transport result can lead to redelivery.",
    ),
  ),
  broadcast: queue(
    BroadcastProcessor,
    notification,
    target(
      BroadcastQueueService,
      "deliver",
      "Send a legacy broadcast payload",
      "Retain job identity. A transport retry can repeat delivery.",
    ),
  ),
  comms: queue(
    CommsProcessor,
    target(
      CommsSchedulerService,
      "run",
      "Dispatch digest or reminder from scheduler or local timer",
      "Recheck eligible users and reserve mail per delivery.",
    ),
  ),
  maintenance: queue(
    MaintenanceProcessor,
    target(
      MaintenanceQueueService,
      "process",
      "Run a named job from timer, console or queue",
      "Recompute the eligible rows when resuming.",
    ),
  ),
} satisfies Record<QueueName, ReturnType<typeof queue>>;

export const comms = {
  digest: target(
    CommsSchedulerService,
    "run",
    "Stage scheduled digests",
    "Reserve per recipient and digest window.",
  ),
  "due-reminders": target(
    CommsSchedulerService,
    "run",
    "Stage card reminders",
    "Check current membership and reminder reservations.",
  ),
} satisfies Record<CommsJobKind, Review>;

function sweep(
  method: Method<MaintenanceService>,
  effects: string,
  retry = "Reapply the retention predicate to remaining rows.",
) {
  return target(MaintenanceService, method, effects, retry);
}

export const maintenance = {
  all: sweep(
    "run",
    "Dispatch the ordered maintenance list",
    "Resume by each job's own predicate.",
  ),
  "ensure-command-key-index": sweep(
    "ensureCommandKeyIndex",
    "Build deferred command index",
    "Inspect index state before repair.",
  ),
  "ensure-command-partitions": sweep(
    "ensureCommandPartitions",
    "Create command partitions",
    "Ensure missing partitions only.",
  ),
  "sweep-comment-history": sweep(
    "sweepCommentHistory",
    "Repair activity references and trim revisions",
  ),
  "purge-soft-deleted": sweep(
    "purgeSoftDeleted",
    "Purge board trees and children",
    "Recheck deletion markers and reconcile detached blobs.",
  ),
  "sweep-codes": sweep("sweepCodes", "Expire verification and recovery codes"),
  "sweep-tokens": sweep("sweepTokens", "Expire refresh credentials"),
  "sweep-shares": sweep(
    "sweepShares",
    "Expire shares and account for snapshot references",
  ),
  "sweep-invitations": sweep("sweepInvitations", "Remove expired invitations"),
  "sweep-claims": sweep(
    "sweepClaims",
    "Release leases and notify",
    "Recheck holder and deadline under the board lock.",
  ),
  "sweep-exports": sweep(
    "sweepExports",
    "Expire exports and files",
    "Reconcile expired IDs and detached artifacts.",
  ),
  "sweep-commands": sweep("sweepCommands", "Prune commands and partitions"),
  "sweep-runs": sweep("sweepRuns", "Trim run history and preimages"),
  "sweep-agent-sessions": sweep("sweepAgentSessions", "Expire agent sessions"),
  "sweep-approvals": sweep(
    "sweepApprovals",
    "Expire approvals and notify",
    "Use the same conditional transition as approval reads.",
  ),
  "sweep-reminders": sweep("sweepReminders", "Prune reminder markers"),
  "sweep-activity": sweep("sweepActivity", "Prune activity"),
  "sweep-audit": sweep("sweepAudit", "Prune master audit records"),
  "sweep-accounts": sweep(
    "sweepAccounts",
    "Erase scheduled accounts and reconcile ownership",
    "Recheck users and boards in lock order. Retry file cleanup separately.",
  ),
  "sweep-unverified-users": sweep(
    "sweepUnverifiedUsers",
    "Remove unverified accounts",
    "Recheck verification and account dependencies.",
  ),
  "sweep-orphan-boards": target(
    AccountDeletionService,
    "reapOrphanBoards",
    "Remove orphan boards",
    "Repeat owner discovery before deletion.",
  ),
  "sweep-security-audit": sweep(
    "sweepSecurityAudit",
    "Prune security audit records",
  ),
  "sweep-orphan-blobs": sweep(
    "sweepOrphanBlobs",
    "Remove abandoned staged and permanent files",
    "Recheck references and protect unresolved writes.",
  ),
  "sweep-idempotency": sweep("sweepIdempotency", "Expire request identities"),
  "sweep-attention": sweep("sweepAttention", "Prune attention records"),
} satisfies Record<MaintenanceJobName, Review>;

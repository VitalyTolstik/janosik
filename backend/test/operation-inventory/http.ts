import { RequestMethod } from "@nestjs/common";
import { ActivityController } from "@/activity/activity.controller";
import {
  AccountAgentsController,
  BoardAgentsController,
} from "@/agent-sessions/agent-pause.controller";
import { AgentSessionsController } from "@/agent-sessions/agent-sessions.controller";
import { AgentsOverviewController } from "@/agents/agents-overview.controller";
import { ApprovalsController } from "@/approvals/approvals.controller";
import { AttachmentsController } from "@/attachments/attachments.controller";
import { AuthController } from "@/auth/auth.controller";
import { BoardsController } from "@/boards/boards.controller";
import { CardIntentsController } from "@/commands/card-intents.controller";
import { CommandsController } from "@/commands/commands.controller";
import { EventsController } from "@/commands/events.controller";
import { PresenceController } from "@/commands/presence.controller";
import { CommentsController } from "@/comments/comments.controller";
import { BrowserDiagnosticsController } from "@/common/browser-diagnostics.controller";
import { HealthController } from "@/health/health.controller";
import { InvitationsController } from "@/invitations/invitations.controller";
import { NotificationsController } from "@/notifications/notifications.controller";
import { UserEventsController } from "@/notifications/user-events.controller";
import { OAuthController } from "@/oauth/oauth.controller";
import { PlansController } from "@/plans/plans.controller";
import { RunsController } from "@/runs/runs.controller";
import { BoardSharesController } from "@/share/board-shares.controller";
import { ShareController } from "@/share/share.controller";
import { AgentDiagnosticsController } from "@/users/agent-diagnostics.controller";
import { UsersController } from "@/users/users.controller";
import { exempt, operation, routes } from "./decision";

const { GET, POST, PATCH, DELETE } = RequestMethod;

// Classify the handler's own work. The separate guard and job decisions
// also apply to projections, including membership expiry during a GET.
const read = exempt("Projection only. Recheck access on every read.");
const stream = exempt("Transient stream. Reconnect under current access.");
const safety = exempt(
  "Safety control or resource release. Recheck permissions, revoke access and release claims even when over capacity.",
);
const credentials = operation(
  "AuthService",
  "Credentials, codes, refresh families, key revocation, audit and mail",
  "Respect one-use codes and token rotation. Never replay secrets.",
);
const token = operation(
  "ApiTokenService",
  "Key state, session and approval cancellation, claim release and events",
  "Serialize owner changes. Never replay the plaintext key.",
);
const session = operation(
  "AgentSessionsService",
  "Session, pause state, claims and activity events",
  "Keep token and session identity. A renewal does not allocate a new session.",
);
const member = operation(
  "BoardsService",
  "Membership, invitation mail, activity and access events",
  "Lock the affected users and board. Deduplicate by mutation and check current membership.",
);
const invitation = operation(
  "InvitationsService",
  "Invitation transition and membership events",
  "Recheck the pending invitation under lock before changing the seat count.",
);
const comment = operation(
  "CommentsService",
  "Comment, revisions, inline links, activity and notifications",
  "Match actor, operation and payload. Count actual changes only.",
);
const share = operation(
  "ShareService",
  "Share, snapshot references, blob copies and audit",
  "Count unrevoked, unexpired rows. Deduplicate mutations and reconcile staged files by snapshot identity.",
);
const approval = operation(
  "ApprovalsService",
  "Approval state, activity, attention and events",
  "Recheck state and expiry. Notify once per transition.",
);
const commands = operation(
  "CommandsService",
  "Board batch, claims, run, approvals and events",
  "Check authorized fresh commands only. Keep command IDs and run identity.",
);

export const httpReviews = [
  ...routes(HealthController, [
    GET,
    exempt("Liveness and readiness probes."),
    "live",
    "ready",
  ]),
  ...routes(BrowserDiagnosticsController, [
    POST,
    operation(
      "JournalService",
      "Browser diagnostic",
      "Retain the incident ID through acknowledgement.",
    ),
    "report",
  ]),
  ...routes(
    AuthController,
    [GET, read, "config", "me"],
    [
      POST,
      operation(
        "AuthService.register / beginRegistration",
        "Account, bootstrap, credentials and mail",
        "Provision once per account.",
      ),
      "register",
    ],
    [
      POST,
      credentials,
      "login",
      "refresh",
      "logout",
      "changePassword",
      "requestPasswordReset",
      "confirmPasswordReset",
      "requestEmailChange",
      "confirmEmailChange",
      "verifyEmail",
      "resendEmailVerification",
      "confirmRegistration",
      "resendRegistration",
    ],
  ),
  ...routes(
    OAuthController,
    [GET, read, "listProviders"],
    [
      GET,
      operation(
        "OAuthService",
        "Authorization handoff and cookie",
        "Issue fresh state.",
      ),
      "start",
    ],
    [
      POST,
      operation(
        "OAuthService",
        "Account linking handoff",
        "Bind state to the current account.",
      ),
      "startLink",
    ],
    [
      GET,
      operation(
        "OAuthService",
        "Consume state, link identity, revoke stale keys or provision account and session",
        "Verify provider identity and one-time state before provisioning.",
      ),
      "callback",
    ],
  ),
  ...routes(
    UsersController,
    [
      GET,
      read,
      "avatar",
      "listTokens",
      "latestExport",
      "exportStatus",
      "downloadExport",
    ],
    [
      PATCH,
      operation(
        "UsersService",
        "Profile and preferences",
        "Admit one change per effective update in the user transaction.",
      ),
      "updateProfile",
    ],
    [
      PATCH,
      operation(
        "UsersService",
        "Avatar storage",
        "Replace only the current object. Recover obsolete files.",
      ),
      "uploadAvatar",
    ],
    [
      POST,
      operation(
        "AccountDataService → ExportsService",
        "Stored export and build",
        "Serialize pending exports by user.",
      ),
      "requestExport",
    ],
    [
      POST,
      operation(
        "AccountDataService",
        "Verification code and mail",
        "Invalidate older codes.",
      ),
      "requestDeletionCode",
    ],
    [
      DELETE,
      operation(
        "AccountDataService → AccountDeletionService",
        "Schedule erasure and revoke access",
        "Consume the code once. Continue from the deletion marker.",
      ),
      "deleteAccount",
    ],
    [POST, token, "createToken", "replaceToken"],
    [POST, safety, "pauseToken"],
    [POST, token, "resumeToken"],
    [PATCH, token, "updateToken"],
    [DELETE, safety, "revokeToken", "deleteRevokedToken"],
  ),
  ...routes(AgentDiagnosticsController, [GET, read, "find"]),
  ...routes(
    BoardsController,
    [
      GET,
      read,
      "list",
      "deletedBoards",
      "searchAcrossBoards",
      "listReady",
      "readyCards",
      "summary",
      "cards",
      "labelAssignments",
      "resolveCardIssueKey",
      "cardDetail",
      "epicDetail",
      "get",
      "search",
      "searchCardFaces",
      "agentPolicy",
      "members",
      "pendingInvitations",
      "deleted",
    ],
    [
      GET,
      exempt(
        "Synchronous export. Recheck access and size each time. No stored artifact.",
      ),
      "export",
    ],
    [
      POST,
      operation(
        "BoardsService",
        "New boards, members, starter commands and import mapping",
        "Retain keyed request identity across the whole creation.",
      ),
      "create",
      "import",
    ],
    [
      PATCH,
      operation(
        "BoardsService",
        "Agent policy and board events",
        "Require the current version and admit changes to the stored policy.",
      ),
      "updateAgentPolicy",
    ],
    [
      DELETE,
      operation(
        "BoardsService",
        "Board cascade and cache invalidation",
        "Count one cascade by deletion marker.",
      ),
      "remove",
    ],
    [
      POST,
      operation(
        "BoardTrashService → BoardWriteService",
        "Restore the board and its deletion cascade, and journal the restored entities",
        "Recheck ownership, retention and deletion revision under the board lock.",
      ),
      "restoreBoard",
    ],
    [
      POST,
      operation(
        "DeletedItemsService",
        "Dispatch child restore to its board writer",
        "Recheck retention and process only restored rows.",
      ),
      "restoreDeleted",
    ],
    [POST, member, "invite"],
    [PATCH, member, "updateMember"],
    [DELETE, safety, "leaveBoard", "removeMember"],
  ),
  ...routes(
    InvitationsController,
    [GET, read, "list"],
    [POST, invitation, "accept", "decline"],
  ),
  ...routes(
    CommandsController,
    [GET, read, "list"],
    [POST, commands, "create", "batch"],
  ),
  ...routes(
    CardIntentsController,
    [GET, read, "context"],
    [POST, commands, "claim", "move"],
    [PATCH, commands, "patch"],
  ),
  ...routes(
    PlansController,
    [POST, exempt("Simulate commands without applying them."), "preview"],
    [POST, commands, "apply"],
  ),
  ...routes(
    RunsController,
    [GET, read, "list", "get"],
    [POST, read, "preview"],
    [POST, commands, "revert"],
  ),
  ...routes(
    ApprovalsController,
    [POST, approval, "create", "decide", "cancel"],
    // Reading approvals can expire them and notify the requester.
    [
      GET,
      operation(
        "ApprovalsService.expireOverdue",
        "Expire pending approvals and notify",
        "Race the same conditional transition as maintenance.",
      ),
      "list",
      "get",
    ],
  ),
  ...routes(
    AgentSessionsController,
    [GET, read, "list", "get"],
    [POST, session, "start", "heartbeat", "resume"],
    [POST, safety, "end", "pause"],
  ),
  ...routes(
    BoardAgentsController,
    [POST, safety, "pause"],
    [POST, session, "resume"],
  ),
  ...routes(
    AccountAgentsController,
    [POST, safety, "pauseAll"],
    [POST, token, "resumeAll"],
  ),
  ...routes(AgentsOverviewController, [GET, read, "getOverview"]),
  ...routes(
    CommentsController,
    [GET, read, "boardContext", "list", "revisions"],
    [POST, comment, "create"],
    [PATCH, comment, "update"],
    [DELETE, comment, "remove"],
  ),
  ...routes(
    AttachmentsController,
    [GET, read, "boardContext", "list", "content", "thumbnail", "poster"],
    [
      POST,
      operation(
        "AttachmentsService",
        "Upload, metadata, card badge and media work",
        "Match payload including bytes. Reconcile uncertain commits before cleanup.",
      ),
      "create",
    ],
    [
      DELETE,
      operation(
        "AttachmentsService",
        "Soft deletion, links, badge and events",
        "Count the transition once and retain restorable bytes.",
      ),
      "remove",
    ],
  ),
  ...routes(
    BoardSharesController,
    [GET, read, "list"],
    [POST, share, "create", "refresh"],
    [PATCH, share, "update"],
    [DELETE, safety, "revoke", "deleteRevoked"],
  ),
  ...routes(
    ShareController,
    [
      GET,
      operation(
        "ShareService.publicBoard",
        "View count and last view timestamp",
        "Each successful public read counts a view.",
      ),
      "board",
    ],
    [GET, stream, "events"],
    [GET, read, "og", "comments", "attachments", "attachment"],
    [POST, exempt("Public shares reject writes."), "writeToken", "writeRest"],
  ),
  ...routes(ActivityController, [GET, read, "boardFeed", "cardFeed"]),
  ...routes(EventsController, [GET, stream, "events"]),
  ...routes(UserEventsController, [GET, stream, "events"]),
  ...routes(PresenceController, [
    POST,
    exempt("Transient presence heartbeat with a TTL."),
    "ping",
  ]),
  ...routes(
    NotificationsController,
    [GET, read, "list", "settings"],
    [
      POST,
      operation(
        "AttentionService",
        "Inbox read state and events",
        "Apply the requested state to matching rows.",
      ),
      "readAll",
      "read",
      "unread",
    ],
    [
      PATCH,
      operation(
        "AttentionService",
        "Notification preferences",
        "Replace the requested settings for this user.",
      ),
      "updateSettings",
    ],
  ),
];

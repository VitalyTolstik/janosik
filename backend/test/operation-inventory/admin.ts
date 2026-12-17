import { RequestMethod } from "@nestjs/common";
import { AdminAuthController } from "@/admin/admin-auth.controller";
import { AdminExtensionKeysController } from "@/admin/admin-extension-keys.controller";
import { AdminJournalController } from "@/admin/admin-journal.controller";
import { AdminController } from "@/admin/admin.controller";
import { AnnouncementsController } from "@/admin/announcements.controller";
import { exempt, operation, routes } from "./decision";

const { GET, POST, PUT, PATCH, DELETE } = RequestMethod;
const read = exempt(
  "Console projection. Apply the current master permissions on every request.",
);
const master = operation(
  "AdminService",
  "Master accounts, credentials, session revocation and audit",
  "Preserve the last owner and never replay a generated password.",
);
const security = operation(
  "SecurityService",
  "Master allowlist, TOTP configuration and audit",
  "Revalidate the principal and setup state. Do not replay secrets.",
);
const account = operation(
  "AdminService",
  "Account changes, session revocation, verification mail and audit",
  "Recheck the target account. Never replay a credential or impersonation ticket.",
);
const tokens = operation(
  "AdminService",
  "Key revocation, dependent sessions, approvals and audit",
  "Reconcile claims by revoked key. Do not count an already revoked key.",
);
const members = operation(
  "AdminService",
  "Board membership, ownership transfer and audit",
  "Lock affected users then board. Recheck access and ownership before applying the delta.",
);
const commands = operation(
  "AdminService → CommandsService",
  "Board changes with master attribution",
  "Reuse the board command decision. Require matching actor and command identity.",
);
const bulk = operation(
  "AdminService.setDeletedAt / setArchived",
  "Dispatch board cascades, children, comments and attachments to their writers",
  "Retry individual targets. Use the deletion marker and reconcile only changed rows.",
);
const settings = operation(
  "AdminService",
  "Provider, SMTP, throttle configuration and audit",
  "Recheck authority and reload the saved configuration on retry.",
);
const comms = operation(
  "CommsService",
  "Announcement translations, templates, notification delivery and audit",
  "Check current version and deduplicate staged mail per recipient.",
);
const demo = operation(
  "DemoService",
  "Run manifest, synthetic resources, queued work and cleanup",
  "Resume by run ID and manifest. Check provisioning before exposing resources.",
);

export const adminReviews = [
  ...routes(AdminExtensionKeysController, [
    PUT,
    operation(
      "ApiTokenService.pauseSelectedForMaster",
      "Pause selected user keys with owner attribution and audit",
      "Revalidate the owner session, revision and key sets under lock.",
    ),
    "pauseUserKeys",
  ]),
  ...routes(
    AdminAuthController,
    [GET, read, "me"],
    [
      POST,
      operation(
        "AdminAuthService",
        "Master refresh families, lockout and audit",
        "Respect rotation and reuse detection.",
      ),
      "login",
      "refresh",
      "logout",
    ],
  ),
  ...routes(
    AdminJournalController,
    [GET, read, "timeline", "list"],
    [
      PUT,
      operation(
        "AdminJournalController",
        "Retention configuration and master audit",
        "Reconcile the retention audit before resubmission.",
      ),
      "updateRetention",
    ],
  ),
  ...routes(
    AnnouncementsController,
    [GET, exempt("Current announcements for the signed-in user."), "active"],
    [
      POST,
      operation(
        "CommsService",
        "Dismissal record",
        "Match user, announcement and version.",
      ),
      "dismiss",
    ],
  ),
  ...routes(
    AdminController,
    [
      GET,
      read,
      "metrics",
      "listEntity",
      "listFilterOptions",
      "search",
      "userDetail",
      "cardDetail",
      "boardDetail",
      "listCards",
      "listSessions",
      "listTokens",
      "listComments",
      "commentRevisionsPage",
      "getMasterAllowlist",
      "listMasters",
      "listUsers",
      "listBoards",
      "boardContent",
      "listCommands",
      "listAudit",
      "getEmailSettings",
      "getOAuthProviders",
      "getThrottleSettings",
      "traffic",
      "getDemo",
      "listShares",
      "listExports",
      "listFlags",
      "getOps",
      "listAnnouncements",
      "listEmailTemplates",
      "getRetention",
      "observability",
      "getSecurity",
    ],
    [GET, read, "downloadAttachment"],
    [
      GET,
      operation(
        "AdminController",
        "Serve synchronous bundle or stored export and write audit",
        "Authorize every download. No stored export allocation.",
      ),
      "downloadExport",
      "exportUser",
    ],
    [
      POST,
      operation(
        "ExportsService.request",
        "Stored export and build",
        "Serialize pending exports by user across both APIs.",
      ),
      "requestExport",
    ],
    [
      POST,
      master,
      "createMaster",
      "resetMasterPassword",
      "revokeMasterSessions",
      "promoteUser",
    ],
    [PATCH, master, "updateMaster"],
    [DELETE, master, "demoteMaster"],
    [POST, security, "setupTotp", "verifyTotp"],
    [PUT, security, "updateMasterAllowlist", "updateSecurity"],
    [
      POST,
      operation(
        "AdminService.createUser",
        "Account provisioning and audit",
        "Provision once. Return a generated password only on first success.",
      ),
      "createUser",
    ],
    [PATCH, account, "updateUser"],
    [
      POST,
      account,
      "revokeSession",
      "revokeSessions",
      "resendVerification",
      "resetPassword",
      "impersonateUser",
    ],
    [
      DELETE,
      operation(
        "AccountDeletionService",
        "Schedule account erasure and revoke access",
        "Resume by account and deletion marker.",
      ),
      "deleteUser",
    ],
    [POST, tokens, "revokeToken", "revokeTokens"],
    [
      POST,
      operation(
        "AdminService → BoardsService",
        "Board creation and owner membership",
        "Keep a single board creation identity.",
      ),
      "createBoard",
    ],
    [POST, members, "addBoardMember", "transferOwner"],
    [PATCH, members, "updateBoardMember"],
    [DELETE, members, "removeBoardMember"],
    [
      POST,
      commands,
      "boardCommand",
      "archiveCard",
      "unarchiveCard",
      "archiveBoard",
      "unarchiveBoard",
    ],
    [DELETE, commands, "deleteCard"],
    [
      DELETE,
      operation(
        "BoardsService.deleteBoard",
        "Board cascade and cache invalidation",
        "Count the deletion marker once.",
      ),
      "deleteBoard",
    ],
    [
      DELETE,
      operation(
        "AdminService.deleteComment",
        "Moderation, comment history and activity",
        "Recheck deletion state under the board lock.",
      ),
      "deleteComment",
    ],
    [
      DELETE,
      operation(
        "AdminService.deleteAttachment",
        "Attachment marker and card badge",
        "Retain restorable bytes and count only a live attachment.",
      ),
      "deleteAttachment",
    ],
    [POST, bulk, "restoreEntity", "bulkEntity"],
    [
      POST,
      operation(
        "AdminService.revokeShare",
        "Share revocation and audit",
        "Check existing revocation under lock.",
      ),
      "revokeShare",
    ],
    [
      PUT,
      settings,
      "updateEmailSettings",
      "updateOAuthProvider",
      "updateThrottleSettings",
    ],
    [
      POST,
      operation(
        "AdminService.testEmailSettings",
        "Test mail and audit",
        "Explicit resubmission may send another message.",
      ),
      "testEmailSettings",
    ],
    [POST, demo, "startDemo", "stopDemo"],
    [
      PATCH,
      operation(
        "FeatureFlagsService",
        "Flag, cache invalidation and audit",
        "Apply the requested flag state.",
      ),
      "updateFlag",
    ],
    [
      PUT,
      operation(
        "OpsSettingsService",
        "Operational settings and schedules",
        "Reconcile schedulers against the saved configuration.",
      ),
      "updateOps",
    ],
    [POST, comms, "createAnnouncement", "sendEmail"],
    [PATCH, comms, "updateAnnouncement"],
    [PUT, comms, "updateEmailTemplate"],
    [DELETE, comms, "deleteAnnouncement", "resetEmailTemplate"],
    [
      POST,
      operation(
        "MaintenanceService",
        "Retention purge or selected maintenance job",
        "Check master permissions then follow the target job decision.",
      ),
      "purgeSoftDeleted",
      "runMaintenance",
    ],
    [
      POST,
      operation(
        "AdminController.queueTicket",
        "Short-lived queue dashboard cookie",
        "Reauthorize each issuance and never replay the ticket.",
      ),
      "queueTicket",
    ],
  ),
];

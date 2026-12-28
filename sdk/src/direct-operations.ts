/** Server-owned facts only. Never include a key, file name, invite address or body. */
interface BoardActor {
  readonly actorId: string;
  readonly apiTokenId: string | null;
  readonly boardId: string;
}

interface Attachment extends BoardActor {
  readonly cardId: string;
  readonly attachmentId: string;
}

type FileChange =
  | (Attachment & {
      /** Reserve the slot before multipart parsing. The ID is server-generated. */
      readonly operation: "attachment.reserve";
    })
  | (Attachment & {
      /** Release an unconsumed reservation. Safe to repeat after commit. */
      readonly operation: "attachment.cancel";
    })
  | (Attachment & {
      readonly operation:
        "attachment.create" | "attachment.delete" | "attachment.restore";
      readonly bytes: number;
      readonly media: "video" | "file";
    })
  | (Attachment & {
      readonly operation: "attachment.process";
      readonly job: "preview" | "transcode";
      readonly status: "ready" | "failed";
    })
  | {
      readonly operation: "avatar.update";
      readonly actorId: string;
      readonly bytes: number;
    }
  | {
      readonly operation: "export.request" | "export.finish";
      readonly actorId: string;
      readonly userId: string;
      readonly exportId: string;
      readonly status: "pending" | "ready" | "failed" | "rejected";
    };

type SettingsChange =
  | {
      /** One change to the signed-in user's profile or preferences. */
      readonly operation: "profile.update";
      readonly actorId: string;
    }
  | (BoardActor & {
      /** Changes to the stored policy, excluding version-only saves. */
      readonly operation: "board.agent-policy.update";
    });

type CollaborationChange =
  | (BoardActor & {
      /** One newly staged outbox row, never an SMTP retry or deduplicated letter. */
      readonly operation: "invitation.mail";
      /** False when an identical pending invitation staged a new letter by itself. */
      readonly membershipChanged: boolean;
    })
  | (BoardActor & {
      /** Reserve before writing. Unknown recipients roll the reservation back. */
      readonly operation: "member.invite";
      /** Unix milliseconds. Null means no expiry. Compare both after taking the usage lock. */
      readonly previousExpiry: number | null | "absent";
      readonly expiresAt: number | null;
    })
  | (BoardActor & {
      readonly operation: "member.update";
      readonly membershipId: string;
      /** Expiry before the update in Unix milliseconds. Null means no expiry. */
      readonly previousExpiry?: number | null;
      readonly state: "pending" | "accepted";
      /** True only when the update staged a fresh invitation email. */
      readonly invitationStaged?: boolean;
    })
  | (BoardActor & {
      readonly operation:
        | "comment.create"
        | "comment.update"
        | "comment.delete"
        | "comment.restore";
      readonly cardId: string;
      readonly commentId: string;
      /** Unicode code points in the stored text. */
      readonly characters: number;
      /** Only on comment.update. Count before this edit under the board lock. */
      readonly previousCharacters?: number;
      /** Only on comment.update. False when the edit changed only the kind. */
      readonly textChanged?: boolean;
    })
  | {
      readonly operation: "invitation.accept" | "invitation.decline";
      readonly actorId: string;
      readonly boardId: string;
      readonly invitationId: string;
    }
  | (BoardActor & {
      /** Permission check before snapshot capture. Charge the subsequent write only. */
      readonly operation: "share.capture";
      /** Null for a new snapshot, otherwise the share being refreshed. */
      readonly shareId: string | null;
    })
  | (BoardActor & {
      readonly operation: "share.create" | "share.update";
      readonly shareId: string;
      readonly kind: "live" | "snapshot";
      /** Metadata PATCH only. Unix milliseconds, or null for a permanent link. */
      readonly previousExpiry?: number | null;
      /** Metadata PATCH only. Any newly enabled content or extended expiry. */
      readonly accessExpanded?: boolean;
      /** Metadata PATCH only. Any disabled content or shortened expiry. */
      readonly accessReduced?: boolean;
      /** Metadata PATCH only. Whether the stored title changed after normalization. */
      readonly titleChanged?: boolean;
    });

type AgentChange =
  | {
      readonly operation: "token.create";
      readonly actorId: string;
      readonly tokenId: string;
      /** Present when this transaction revoked an active key it replaced. */
      readonly replacedTokenId?: string;
    }
  | {
      readonly operation: "token.update";
      readonly actorId: string;
      readonly tokenId: string;
    }
  | ({
      readonly actorId: string;
      readonly apiTokenId: string;
      readonly boardId: string;
      readonly sessionId: string;
    } & (
      | { readonly operation: "session.start" }
      | {
          readonly operation: "session.resume";
          readonly reason: "explicit" | "heartbeat";
          /** The session's account, which may differ from the requesting actor. */
          readonly sessionOwnerId: string;
        }
      | {
          readonly operation: "session.heartbeat";
          readonly source: "heartbeat" | "write";
          /** Previous persisted heartbeat in Unix milliseconds. */
          readonly previousHeartbeatAt: number;
        }
    ))
  | {
      readonly operation: "session.resumeScope";
      readonly actorId: string;
      readonly scope: "board";
      readonly boardId: string;
    }
  | {
      readonly operation: "session.resumeScope";
      readonly actorId: string;
      readonly scope: "keys";
      readonly apiTokenIds: readonly string[];
    };

type AdministrativeChange =
  | {
      readonly operation: "admin.tokens.pauseSelected";
      readonly actorId: string;
      readonly userId: string;
      readonly extensionKey: string;
      readonly expectedRevision: number;
      readonly issuedCount: number;
      readonly keepCount: number;
    }
  | {
      readonly operation: "admin.member.add" | "admin.member.update";
      readonly actorId: string;
      readonly boardId: string;
      readonly membershipId: string;
      /** Only on update. Previous expiry in Unix milliseconds, or null for no expiry. */
      readonly previousExpiry?: number | null;
    }
  | {
      readonly operation: "admin.restore";
      readonly actorId: string;
      readonly boardId: string;
      readonly entityType: string;
      readonly entityId: string;
    }
  | {
      readonly operation: "board.restore";
      readonly actorId: string;
      readonly boardId: string;
    };

/** A single direct mutation within the caller's transaction. */
export type DirectIntent =
  | FileChange
  | SettingsChange
  | CollaborationChange
  | AgentChange
  | AdministrativeChange;

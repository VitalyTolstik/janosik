import { createHash } from "node:crypto";
import type { Role } from "@prisma/client";

/**
 * Durable outbox id. The prefix keeps even an all-decimal hash valid as a
 * BullMQ custom id.
 */
export function notificationMailId(...key: string[]): string {
  return `notification-${createHash("sha256")
    .update(JSON.stringify(key))
    .digest("hex")}`;
}

/**
 * INBOX-10 dedupe identity: one letter per `(boardMemberId, role, expiresAt)`.
 * The id is global and survives delivery (the outbox keeps finished rows), so
 * a retried invite or a repeated enqueue cannot add a second letter. A new
 * invitation row, a changed role or a fresh VIEWER expiry changes the key.
 */
export function invitationMailId(
  boardMemberId: string,
  role: Role,
  expiresAt: Date | null,
): string {
  return notificationMailId(
    "invitation",
    boardMemberId,
    role,
    expiresAt?.toISOString() ?? "none",
  );
}

import { Prisma, type Role } from "@prisma/client";
import { appBasePath } from "@/common/ui-base";
import { env } from "@/config/env";
import type { MailLocale } from "@/mailer/mail.types";
import { notificationMailId } from "@/mailer/notification-delivery.service";
import { invitationEmail } from "@/mailer/templates";

/** The invitee fields the letter needs; all optional fields are nullable. */
export interface InvitationMailRecipient {
  id: string;
  email: string;
  emailVerifiedAt: Date | null;
  disabledAt: Date | null;
  locale: string | null;
}

export interface InvitationMailInviter {
  displayName: string | null;
  email: string;
}

export interface InvitationMailRow {
  id: string;
  boardId: string;
  userId: string;
  role: Role;
  expiresAt: Date | null;
}

export interface StageInvitationMailInput {
  invitation: InvitationMailRow;
  boardTitle: string;
  inviter: InvitationMailInviter | null;
  recipient: InvitationMailRecipient;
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

/** Link to the signed-in invitations tab: no token, no acceptance secret. */
export function invitationInboxUrl(): string {
  const origin = env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  return `${origin}${appBasePath()}/inbox?tab=invitations`;
}

/** One readable instant for the letter; UTC keeps every server consistent. */
export function invitationExpiryLabel(
  expiresAt: Date,
  locale: MailLocale,
): string {
  const label = new Intl.DateTimeFormat(locale === "ru" ? "ru-RU" : "en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(expiresAt);
  return `${label} UTC`;
}

function inviterLabel(
  inviter: InvitationMailInviter | null,
  locale: MailLocale,
): string {
  const displayName = inviter?.displayName?.trim() ?? "";
  if (displayName !== "") return displayName;
  const email = inviter?.email.trim() ?? "";
  if (email !== "") return email;
  return locale === "ru" ? "Администратор доски" : "A board administrator";
}

/**
 * Stage the invitation letter in the same transaction as the pending
 * `BoardMember` row. Eligibility deliberately ignores `notifyAttention`,
 * `notifyDigest`, `notifyMentions` and board membership: an invitation is
 * transactional and only an existing, verified, enabled account owns the
 * mailbox we may contact. An unknown or unverified address returns `null`
 * without revealing anything to the inviter.
 *
 * A changed invitation supersedes older *pending* letters for the same
 * board/account (different identity); the identical id is skipped by the
 * unique outbox key instead of being cancelled and re-created.
 */
export async function stageInvitationMail(
  tx: Prisma.TransactionClient,
  input: StageInvitationMailInput,
): Promise<string | null> {
  const { recipient, invitation } = input;
  if (recipient.emailVerifiedAt === null || recipient.disabledAt !== null) {
    return null;
  }
  const locale: MailLocale = recipient.locale === "ru" ? "ru" : "en";
  const id = invitationMailId(
    invitation.id,
    invitation.role,
    invitation.expiresAt,
  );
  const expiresAt =
    invitation.role === "VIEWER" && invitation.expiresAt !== null
      ? invitationExpiryLabel(invitation.expiresAt, locale)
      : undefined;
  const letter = invitationEmail(
    {
      board: input.boardTitle,
      inviter: inviterLabel(input.inviter, locale),
      role: invitation.role,
      expiresAt,
      link: invitationInboxUrl(),
    },
    locale,
  );
  const now = new Date();
  // A role/TTL change replaced the invitation the older pending letter
  // described. Cancel it before inserting the new identity; an already-sent
  // letter is untouched (finished rows are never picked up again).
  await tx.notificationMail.updateMany({
    where: {
      kind: "invitation",
      userId: recipient.id,
      boardIds: { has: invitation.boardId },
      finishedAt: null,
      id: { not: id },
    },
    data: {
      finishedAt: now,
      message: Prisma.DbNull,
      userId: null,
      boardIds: [],
    },
  });
  await tx.notificationMail.createMany({
    data: [
      {
        id,
        kind: "invitation",
        userId: recipient.id,
        boardIds: [invitation.boardId],
        message: { to: recipient.email, ...letter },
      },
    ],
    skipDuplicates: true,
  });
  return id;
}

/** Cancel still-pending invitation letters after accept/decline. */
export async function cancelInvitationMail(
  tx: Prisma.TransactionClient,
  userId: string,
  boardId: string,
): Promise<void> {
  await tx.notificationMail.updateMany({
    where: {
      kind: "invitation",
      userId,
      boardIds: { has: boardId },
      finishedAt: null,
    },
    data: {
      finishedAt: new Date(),
      message: Prisma.DbNull,
      userId: null,
      boardIds: [],
    },
  });
}

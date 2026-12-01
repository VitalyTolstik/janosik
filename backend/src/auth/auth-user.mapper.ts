import type { Prisma } from "@prisma/client";
import type { UserAvatarColor } from "@janosik/shared";
import type { AuthUser } from "./auth.types";

/**
 * The fields {@link toAuthUser} reads. PAT authentication selects exactly
 * these instead of pulling the whole `User` row (including the password
 * hash — still needed for `hasPassword`, but nothing else) into an agent
 * request that runs dozens of times a second (TASK-200.4).
 */
export const AUTH_USER_SELECT = {
  id: true,
  email: true,
  displayName: true,
  avatarColor: true,
  avatarPath: true,
  passwordHash: true,
  disabledAt: true,
  emailVerifiedAt: true,
  notifyDigest: true,
  notifyAttention: true,
  notifyMentions: true,
  locale: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

/** A `User` row narrowed to the public projection's inputs. */
export type AuthUserRow = Prisma.UserGetPayload<{
  select: typeof AUTH_USER_SELECT;
}>;

/**
 * Public user projection (TASK-36.1). The single mapper from a `User` row to
 * the wire shape, so `AuthService`, `JwtStrategy` and `ApiTokenService` all
 * drop the password hash and keep `avatarColor`/`createdAt` in sync.
 */
export function toAuthUser(user: AuthUserRow): AuthUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    avatarColor: (user.avatarColor as UserAvatarColor | null) ?? null,
    avatarPath: user.avatarPath,
    // TASK-153: the account digest opt-out reaches the client; the default
    // (on) is omitted like every other optional field.
    ...(user.notifyDigest ? {} : { notifyDigest: false }),
    // TASK-166.9: same convention for the immediate attention e-mails.
    ...(user.notifyAttention ? {} : { notifyAttention: false }),
    // INBOX-08: mention e-mails default on; the in-app row is unaffected.
    ...(user.notifyMentions ? {} : { notifyMentions: false }),
    // Announcement localization: omitted while the account has not chosen a
    // language yet, so old accounts keep their browser language until the
    // client adopts it once on the next sign-in.
    ...(user.locale === "en" || user.locale === "ru"
      ? { locale: user.locale }
      : {}),
    createdAt: user.createdAt.getTime(),
    // TASK-53: null → the address is not confirmed yet, the UI shows the
    // verification gate instead of the boards.
    emailVerifiedAt: user.emailVerifiedAt?.getTime() ?? null,
    // TASK-166.6: session-independent account capability. The deletion flow
    // must follow this, not the login method.
    hasPassword: user.passwordHash !== null,
  };
}

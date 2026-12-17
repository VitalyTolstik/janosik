import type { Prisma } from "@prisma/client";
import type { PrismaService } from "@/common/prisma/prisma.service";

export interface AdminTokenPayload {
  sub: string;
  typ?: string;
  sid?: string;
}

/** Server-side authentication context. Never part of the public admin DTO. */
export interface AdminSessionRequest {
  adminSession?: { adminId: string; familyId: string };
}

/** A rotation and every revocation lock the account before touching cookies.
 * Revoking a family cannot miss a successor being inserted on another node. */
export async function lockAdmin(tx: Prisma.TransactionClient, adminId: string) {
  await tx.$queryRaw`SELECT "id" FROM "AdminUser" WHERE "id" = ${adminId} FOR UPDATE`;
}

export function revokeAdminSessions(prisma: PrismaService, adminId: string) {
  return prisma.$transaction(async (tx) => {
    await lockAdmin(tx, adminId);
    return tx.adminRefreshToken.updateMany({
      where: { adminId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  });
}

/** Passport and the separately mounted queue dashboard share the same gate.
 * A pre-migration JWT has no family and must be renewed with its cookie. */
export async function liveAdminSession(
  prisma: Pick<Prisma.TransactionClient, "adminUser">,
  { sub, sid }: AdminTokenPayload,
  at = new Date(),
) {
  if (typeof sub !== "string" || !sub || typeof sid !== "string" || !sid)
    return null;
  const admin = await prisma.adminUser.findFirst({
    where: {
      id: sub,
      disabledAt: null,
      refreshTokens: {
        some: { familyId: sid, revokedAt: null, expiresAt: { gt: at } },
      },
    },
    select: {
      id: true,
      disabledAt: true,
      role: true,
      ipAllowlist: true,
      email: true,
      displayName: true,
      createdAt: true,
      lastLoginAt: true,
    },
  });
  return admin && { admin, familyId: sid };
}

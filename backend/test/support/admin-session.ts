import type { JwtService } from "@nestjs/jwt";
import { createHash, randomBytes } from "node:crypto";
import { ADMIN_JWT_AUDIENCE, ADMIN_TOKEN_TYPE } from "@/admin/admin.types";
import { PrismaService } from "@/common/prisma/prisma.service";
import { lockAdmin } from "@/admin/admin-session";
import { setTimeout as sleep } from "node:timers/promises";

/** Tests that bypass password login still need a live server-side session. */
export async function testAdminAccess(
  prisma: PrismaService,
  jwt: JwtService,
  adminId: string,
) {
  const { familyId } = await prisma.adminRefreshToken.create({
    data: {
      adminId,
      tokenHash: createHash("sha256").update(randomBytes(32)).digest("hex"),
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });
  return jwt.signAsync(
    { sub: adminId, typ: ADMIN_TOKEN_TYPE, sid: familyId },
    { audience: ADMIN_JWT_AUDIENCE },
  );
}

/** Queue two real transactions on a master row in a known order. Waiting for
 * PostgreSQL makes the race independent of password hashing and CLI startup. */
export async function inAdminLockOrder<A, B>(
  id: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  const barrier = new PrismaService();
  let firstResult!: Promise<A>;
  let secondResult!: Promise<B>;
  try {
    await barrier.$transaction(
      async (tx) => {
        await lockAdmin(tx, id);
        async function waitForLock(count: number, operation: Promise<unknown>) {
          const deadline = Date.now() + 7000;
          const waiting = async () => {
            while (Date.now() < deadline) {
              const [row] = await tx.$queryRaw<{ total: number }[]>`
              SELECT count(DISTINCT held.pid)::int AS total
              FROM pg_locks held JOIN pg_locks pending ON pending.pid = held.pid
              WHERE held.relation = '"AdminUser"'::regclass
                AND held.granted AND NOT pending.granted
            `;
              if (row.total >= count) return;
              await sleep(20);
            }
            throw new Error("Timed out waiting for master row locks");
          };
          await Promise.race([
            waiting(),
            operation.then(() => {
              throw new Error(
                "Operation completed before taking the master lock",
              );
            }),
          ]);
        }
        firstResult = first();
        await waitForLock(1, firstResult);
        secondResult = second();
        await waitForLock(2, secondResult);
      },
      { timeout: 16000 },
    );
    return await Promise.all([firstResult, secondResult]);
  } finally {
    await barrier.$disconnect();
  }
}

import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { NewAccount } from "@janosik/sdk";
import { Prisma, type User } from "@prisma/client";
import type { PrismaService } from "@/common/prisma/prisma.service";
import type { PolicyGate } from "@/common/write-policy";

/** Only this conflict permits OAuth to retry as an existing-account login. */
export class AccountEmailTaken extends ConflictException {
  constructor() {
    super("Email is already registered");
  }
}

/** Commit the account, any provider identity and extension state together. */
export function createAccount(
  prisma: PrismaService,
  policy: PolicyGate | undefined,
  source: NewAccount["source"],
  data: Prisma.UserCreateInput,
  admit?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<User> {
  return prisma.$transaction(async (tx) => {
    // Bootstrap must see an earlier concurrent signup on any route. Ordinary
    // signups share the lock and can still proceed in parallel.
    if (source === "bootstrap") {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('janosik:bootstrap-user'))::text`;
      if ((await tx.user.count()) > 0) {
        throw new ServiceUnavailableException(
          "Bootstrap is already complete; configure email delivery and use the normal sign-up flow",
        );
      }
    } else {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtext('janosik:bootstrap-user'))::text`;
    }

    let user: User;
    try {
      user = await tx.user.create({ data });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002" &&
        error.meta?.modelName === "User" &&
        Array.isArray(error.meta.target) &&
        error.meta.target.length === 1 &&
        error.meta.target[0] === "email"
      ) {
        throw new AccountEmailTaken();
      }
      throw error;
    }

    await admit?.(tx);
    await policy?.provision(tx, { userId: user.id, source });
    return user;
  });
}

import { ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";

/** Read the database instant after any locks needed by the caller. */
export async function databaseNow(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
): Promise<Date> {
  const [row] = await db.$queryRaw<
    { now: Date }[]
  >`SELECT statement_timestamp() AS "now"`;
  if (!(row?.now instanceof Date) || !Number.isFinite(row.now.getTime()))
    throw new ServiceUnavailableException("Database clock unavailable");
  return row.now;
}

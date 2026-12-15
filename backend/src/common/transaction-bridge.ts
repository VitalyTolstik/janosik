import type { Prisma } from "@prisma/client";
import type { DbValue, SqlPort } from "@janosik/sdk";

const statements = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "WITH"]);

/** The policy is trusted application code. Keep transaction ownership here. */
export async function withSqlPort<T>(
  tx: Prisma.TransactionClient,
  use: (port: SqlPort) => Promise<T>,
): Promise<T> {
  let active = true;
  const port: SqlPort = {
    async query<Row>(parts: TemplateStringsArray, ...values: DbValue[]) {
      if (!active) throw new Error("The policy transaction has ended.");
      const verb = parts[0]?.trimStart().split(/\s+/, 1)[0]?.toUpperCase();
      if (
        !verb ||
        !statements.has(verb) ||
        parts.some((part) => part.includes(";"))
      ) {
        throw new Error("Use a single parameterized data statement.");
      }
      return tx.$queryRaw<Row[]>(parts, ...values);
    },
  };
  try {
    return await use(port);
  } finally {
    active = false;
  }
}

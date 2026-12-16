import { ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { markGuaranteedRollback } from "@/common/rollback-certainty";

type Work<T> = (tx: Prisma.TransactionClient) => Promise<T>;

/**
 * The callback can finish before the client loses the COMMIT reply. Reacquire
 * the same transaction lock before deciding whether the write became visible.
 * If verification itself fails, leave the file for the orphan sweep and keep
 * any request key reserved. Never run the original write as the probe.
 */
export async function commitFile<T>(
  locked: <R>(work: Work<R>) => Promise<R>,
  write: Work<T>,
  saved: (tx: Prisma.TransactionClient, value: T) => Promise<boolean>,
  discard?: () => Promise<void>,
): Promise<T> {
  let prepared: { value: T } | undefined;
  try {
    return await locked(async (tx) => {
      // The board writer can retry a rolled-back serialization conflict.
      prepared = undefined;
      const value = await write(tx);
      prepared = { value };
      return value;
    });
  } catch (error) {
    const result = prepared;
    if (result) {
      try {
        if (await locked((tx) => saved(tx, result.value))) return result.value;
      } catch {
        throw new ServiceUnavailableException(
          "Could not verify the file operation",
        );
      }
    }
    await discard?.().catch(() => undefined);
    markGuaranteedRollback(error);
    throw error;
  }
}

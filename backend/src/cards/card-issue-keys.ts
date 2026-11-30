import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import {
  cardKeyPrefixWithSuffix,
  formatCardIssueKey,
  normalizeCardKeyPrefix,
} from "@janosik/shared";

type Tx = Prisma.TransactionClient;

/**
 * Global advisory-lock key for prefix reservation. Prefix uniqueness spans
 * boards, so the check-then-insert has to be serialized across every process
 * sharing the database. The lock is only taken while a board is being created
 * or a namespace is lazily initialised — card counter allocation stays on the
 * per-board lock, so hot paths never contend on this global key.
 *
 * The lock is transaction-scoped (`pg_advisory_xact_lock`): commit/rollback
 * releases it, and a crashed transaction cannot leave it held.
 */
const PREFIX_LOCK_NAMESPACE = "janosik:board-card-key-prefix";

/** Stable error code returned while a board's old range is being backfilled. */
export const CARD_KEYS_BACKFILLING_CODE = "card_keys_backfilling";

export interface CardKeyNamespace {
  id: string;
  prefix: string;
  boardId: string | null;
  lastNumber: number;
  backfillCompletedAt: Date | null;
}

/**
 * Return the board's namespace, creating it with a unique prefix when it does
 * not exist yet. Callers that create a board should reserve the namespace in
 * the same transaction as the Board row, so a board is never observable
 * without its key registry.
 *
 * `title` is supplied by the caller when it already has the board row; a
 * missing title is read from the database. The prefix is derived only from
 * the title, never from the UI language.
 */
export async function ensureCardKeyNamespace(
  tx: Tx,
  boardId: string,
  title?: string,
  options: {
    /**
     * The caller is creating a board/import that fills every card in the same
     * transaction, so the old numbering is already complete. Old boards use
     * the default `false` and must pass the backfill before allocation.
     */
    backfillCompleted?: boolean;
  } = {},
): Promise<CardKeyNamespace> {
  const existing = await tx.boardCardKeyNamespace.findUnique({
    where: { boardId },
  });
  if (existing !== null) return existing;

  const boardTitle =
    title ??
    (
      await tx.board.findUnique({
        where: { id: boardId },
        select: { title: true },
      })
    )?.title;
  if (boardTitle === undefined) {
    throw new Error(`Board ${boardId} not found while reserving a card key`);
  }

  // Serialize the candidate check across boards and processes.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${PREFIX_LOCK_NAMESPACE}, 0))`;

  // Another writer may have created the row while this transaction waited.
  const raced = await tx.boardCardKeyNamespace.findUnique({
    where: { boardId },
  });
  if (raced !== null) return raced;

  const base = normalizeCardKeyPrefix(boardTitle);
  for (let suffix = 1; ; suffix += 1) {
    const candidate =
      suffix === 1 ? base : cardKeyPrefixWithSuffix(base, suffix);
    const taken = await tx.boardCardKeyNamespace.findUnique({
      where: { prefix: candidate },
      select: { id: true },
    });
    if (taken !== null) continue;
    return tx.boardCardKeyNamespace.create({
      data: {
        boardId,
        prefix: candidate,
        lastNumber: 0,
        backfillCompletedAt:
          options.backfillCompleted === true ? new Date() : null,
      },
    });
  }
}

/**
 * Reserve `count` consecutive sequence numbers for a board and return the
 * formatted keys. Must run inside the board write transaction (or a
 * transaction that owns the board): the counter update and the card inserts
 * commit or roll back together.
 *
 * A retry of an already-applied command never reaches this function — the
 * command log returns its stored result before the writer runs. A retried
 * transaction that lost a race is replayed by `BoardWriteService` from
 * scratch, so its first counter update was rolled back and is re-issued.
 *
 * >999 keeps counting (`1000`, `1001`, …); numbers are never reused.
 */
export async function allocateCardIssueKeys(
  tx: Tx,
  boardId: string,
  count: number,
  title?: string,
  options: {
    /**
     * Only the backfill itself may allocate while the board still has
     * unkeyed cards. It stamps `backfillCompletedAt` in the final batch.
     */
    allowIncompleteBackfill?: boolean;
  } = {},
): Promise<string[]> {
  if (count <= 0) return [];
  const namespace = await ensureCardKeyNamespace(tx, boardId, title);
  if (
    namespace.backfillCompletedAt === null &&
    options.allowIncompleteBackfill !== true
  ) {
    // An old board may still have unkeyed cards. Refuse to issue a live
    // number ahead of them: the backfill owns the whole old range and stamps
    // the marker in the same transaction as its final batch. A board with no
    // missing cards (e.g. empty, or created before this check existed) is
    // completed lazily.
    const missing = await tx.card.count({
      where: { issueKey: null, column: { boardId } },
    });
    if (missing > 0) {
      throw new ConflictException({
        message: "Card keys are being backfilled; retry shortly",
        code: CARD_KEYS_BACKFILLING_CODE,
        retryable: true,
      });
    }
    await tx.boardCardKeyNamespace.update({
      where: { boardId },
      data: { backfillCompletedAt: new Date() },
    });
  }
  const updated = await tx.boardCardKeyNamespace.update({
    where: { boardId },
    data: { lastNumber: { increment: count } },
    select: { prefix: true, lastNumber: true },
  });
  const first = updated.lastNumber - count + 1;
  return Array.from({ length: count }, (_, index) =>
    formatCardIssueKey(updated.prefix, first + index),
  );
}

/** The current prefix for a board, or null when the board has no registry. */
export async function readCardKeyPrefix(
  tx: Prisma.TransactionClient,
  boardId: string,
): Promise<string | null> {
  const namespace = await tx.boardCardKeyNamespace.findUnique({
    where: { boardId },
    select: { prefix: true },
  });
  return namespace?.prefix ?? null;
}

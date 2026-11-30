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

/**
 * How many old NULL rows one live allocation catches up before issuing the
 * new key. The periodic repair service sweeps the rest; bounding the read
 * keeps an old rolling-deploy burst from holding the board lock too long.
 */
export const CARD_KEY_CATCHUP_BATCH = 200;

export interface CardKeyNamespace {
  id: string;
  prefix: string;
  boardId: string | null;
  lastNumber: number;
  backfillCompletedAt: Date | null;
  /** Transient: this call created the row (the board had no registry). */
  createdNow: boolean;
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
  if (existing !== null) return { ...existing, createdNow: false };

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
  if (raced !== null) return { ...raced, createdNow: false };

  const base = normalizeCardKeyPrefix(boardTitle);
  for (let suffix = 1; ; suffix += 1) {
    const candidate =
      suffix === 1 ? base : cardKeyPrefixWithSuffix(base, suffix);
    const taken = await tx.boardCardKeyNamespace.findUnique({
      where: { prefix: candidate },
      select: { id: true },
    });
    if (taken !== null) continue;
    const created = await tx.boardCardKeyNamespace.create({
      data: {
        boardId,
        prefix: candidate,
        lastNumber: 0,
        backfillCompletedAt:
          options.backfillCompleted === true ? new Date() : null,
      },
    });
    return { ...created, createdNow: true };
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
/** Reserve a range without looking at card rows; caller owns the board lock. */
async function incrementCardIssueKeys(
  tx: Tx,
  boardId: string,
  count: number,
): Promise<string[]> {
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

export async function allocateCardIssueKeys(
  tx: Tx,
  boardId: string,
  count: number,
  title?: string,
  options: {
    /**
     * Only the backfill itself may allocate while the board still has
     * unkeyed cards. It stamps `backfillCompletedAt` in the final batch and
     * does not need the catch-up lookup (it already has its own batch).
     */
    allowIncompleteBackfill?: boolean;
    /** Sink receiving caught-up key pairs (`cardId → JC-002`). */
    issued?: Record<string, string>;
  } = {},
): Promise<string[]> {
  if (count <= 0) return [];
  // A backfill owns its own ordered batch and marker; no extra NULL scan.
  if (options.allowIncompleteBackfill === true) {
    await ensureCardKeyNamespace(tx, boardId, title);
    return incrementCardIssueKeys(tx, boardId, count);
  }
  await catchUpCardIssueKeys(tx, boardId, options.issued, title);
  return incrementCardIssueKeys(tx, boardId, count);
}

/** Fill legacy rows in allocation order without reserving a new-card number. */
export async function catchUpCardIssueKeys(
  tx: Tx,
  boardId: string,
  issued?: Record<string, string>,
  title?: string,
): Promise<void> {
  const namespace = await ensureCardKeyNamespace(tx, boardId, title);

  // Always look for NULL keys, even after `backfillCompletedAt`. A rolling
  // deploy can run an old backend that creates a card without the column;
  // that card must not stay keyless, and the live number must not jump over
  // it. Fetch one extra row so an oversized backlog is refused instead of
  // being partially caught up ahead of the live number; the periodic repair
  // service/backfill owns that case.
  const missing = await tx.card.findMany({
    where: { issueKey: null, column: { boardId } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: CARD_KEY_CATCHUP_BATCH + 1,
    select: { id: true },
  });
  if (missing.length > CARD_KEY_CATCHUP_BATCH) {
    throw new ConflictException({
      message: "Card keys are being backfilled; retry shortly",
      code: CARD_KEYS_BACKFILLING_CODE,
      retryable: true,
    });
  }

  if (missing.length > 0) {
    // A newly created namespace on a board whose rows predate the registry
    // (admin/test fixtures, a legacy self-host) may catch up a small board
    // inline. An existing namespace with the marker still NULL is a partial
    // operator backfill and must not be completed out of band.
    if (namespace.backfillCompletedAt === null && !namespace.createdNow) {
      throw new ConflictException({
        message: "Card keys are being backfilled; retry shortly",
        code: CARD_KEYS_BACKFILLING_CODE,
        retryable: true,
      });
    }
    // Completed board with a NULL created by an old writer during the
    // rolling deploy (or a new registry for a small existing board): catch
    // those cards up now, in creation order, then issue the live number.
    const keys = await incrementCardIssueKeys(tx, boardId, missing.length);
    for (const [index, card] of missing.entries()) {
      const key = keys[index]!;
      await tx.$executeRaw`
        UPDATE "Card" SET "issueKey" = ${key} WHERE "id" = ${card.id}
      `;
      if (issued !== undefined) issued[card.id] = key;
    }
    if (namespace.backfillCompletedAt === null) {
      await tx.boardCardKeyNamespace.update({
        where: { boardId },
        data: { backfillCompletedAt: new Date() },
      });
    }
  } else if (namespace.backfillCompletedAt === null) {
    // A board with no missing cards (empty, or all rows already keyed) is
    // complete lazily without consuming a number.
    await tx.boardCardKeyNamespace.update({
      where: { boardId },
      data: { backfillCompletedAt: new Date() },
    });
  }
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

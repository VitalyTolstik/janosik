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

export interface CardKeyNamespace {
  id: string;
  prefix: string;
  boardId: string | null;
  lastNumber: number;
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
      data: { boardId, prefix: candidate, lastNumber: 0 },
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
): Promise<string[]> {
  if (count <= 0) return [];
  await ensureCardKeyNamespace(tx, boardId, title);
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

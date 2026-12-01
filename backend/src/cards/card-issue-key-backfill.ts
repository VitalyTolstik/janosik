import type { PrismaClient } from "@prisma/client";
import { lockBoardWrites } from "@/common/board-locks";
import { reserveCardIssueKeyRange } from "./card-issue-keys";

export interface BackfillOptions {
  /** Cards processed in one transaction/commit. Defaults to 200. */
  batchSize?: number;
  /** Count what would be issued without writing or consuming numbers. */
  dryRun?: boolean;
  /** Restrict to one board (support/ops); all boards otherwise. */
  boardId?: string;
  /** Progress logger; defaults to a no-op (the CLI passes console.log). */
  log?: (message: string) => void;
  /** Stop after this many cards (tests/ops). Omitted = all. */
  limit?: number;
}

export interface BackfillResult {
  boards: number;
  cards: number;
  batches: number;
}

/**
 * Assign issue keys to existing cards, deterministically and resumably.
 *
 * - Order: boards by `createdAt` then `id`; within a board, cards by
 *   `createdAt` then `id` — the rule from the product spec.
 * - Scope: every board row (including soft-deleted boards waiting for purge)
 *   and every card row, including archived and soft-deleted cards. A card
 *   that already has a key is never touched, so a rerun after a partial run
 *   continues with the next missing rows.
 * - Concurrency: each batch takes the same per-board advisory lock as every
 *   writer, so the backfill cannot interleave with a card create/restore. It
 *   can run while the app is live.
 * - Every board needs a reserved prefix before its first write batch.
 *   `dryRun` only counts missing card keys.
 * - Bounded batches keep a large board (up to 12 000 cards) from holding one
 *   long transaction; each batch commits and the next one resumes.
 */
export async function backfillCardIssueKeys(
  prisma: PrismaClient,
  options: BackfillOptions = {},
): Promise<BackfillResult> {
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 200, 2_000));
  const log = options.log ?? (() => undefined);
  const boards = await prisma.board.findMany({
    where: options.boardId !== undefined ? { id: options.boardId } : undefined,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, title: true },
  });

  let cards = 0;
  let batches = 0;
  for (const board of boards) {
    if (options.limit !== undefined && cards >= options.limit) break;
    if (options.dryRun === true) {
      // Count-only path: no namespace, no counter update, no card write.
      const missing = await prisma.card.count({
        where: { issueKey: null, column: { boardId: board.id } },
      });
      const counted =
        options.limit === undefined
          ? missing
          : Math.min(missing, options.limit - cards);
      cards += counted;
      if (counted > 0) {
        log(
          `would assign ${counted} key(s) on board ${board.id} (${board.title})`,
        );
      }
      continue;
    }
    for (;;) {
      const remaining =
        options.limit === undefined
          ? batchSize
          : Math.min(batchSize, options.limit - cards);
      if (remaining <= 0) break;

      const result = await prisma.$transaction(
        async (tx) => {
          // Same advisory lock key as BoardWriteService: never hand out a key
          // while a writer is editing the same board.
          await lockBoardWrites(tx, [board.id]);
          const namespace = await tx.boardCardKeyNamespace.findUnique({
            where: { boardId: board.id },
            select: { backfillCompletedAt: true },
          });
          if (namespace === null) {
            throw new Error(
              `Board ${board.id} has no reserved card-key prefix. Run prefix reservation before backfill.`,
            );
          }
          const missing = await tx.card.findMany({
            where: { issueKey: null, column: { boardId: board.id } },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            take: remaining,
            select: { id: true },
          });
          if (missing.length === 0) {
            if (namespace.backfillCompletedAt === null) {
              await tx.boardCardKeyNamespace.update({
                where: { boardId: board.id },
                data: { backfillCompletedAt: new Date() },
              });
            }
            return { count: 0 };
          }

          const keys = await reserveCardIssueKeyRange(
            tx,
            board.id,
            missing.length,
          );
          // One UPDATE per row keeps the statement simple and bounded; the
          // batch size caps it. `updatedAt` is intentionally untouched: the
          // backfill is not a user edit and must not reorder "recently
          // updated" surfaces or create history entries.
          for (const [index, card] of missing.entries()) {
            await tx.$executeRaw`
            UPDATE "Card" SET "issueKey" = ${keys[index]!} WHERE "id" = ${card.id}
          `;
          }
          const stillMissing = await tx.card.count({
            where: { issueKey: null, column: { boardId: board.id } },
          });
          if (stillMissing === 0) {
            await tx.boardCardKeyNamespace.update({
              where: { boardId: board.id },
              data: { backfillCompletedAt: new Date() },
            });
          }
          return { count: missing.length };
        },
        { timeout: 15_000, maxWait: 5_000 },
      );

      if (result.count === 0) break;
      batches += 1;
      cards += result.count;
      log(
        `assigned ${result.count} key(s) on board ${board.id} (${board.title})`,
      );
    }
  }
  return { boards: boards.length, cards, batches };
}

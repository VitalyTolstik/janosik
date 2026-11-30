import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "@/common/prisma/prisma.service";
import { ReconcileLoop } from "@/ops/reconcile-loop";
import { backfillCardIssueKeys } from "./card-issue-key-backfill";

/** How often a running API sweeps NULL keys left by an old writer. */
export const CARD_KEY_REPAIR_INTERVAL_MS = 60_000;

/** Boards repaired in one pass; the next tick picks up the rest. */
const REPAIR_BOARDS_PER_PASS = 100;
const REPAIR_BATCH_SIZE = 200;

/**
 * Repair cards that have no issue key even though their board's namespace is
 * already marked complete.
 *
 * A rolling deploy can keep an old API replica alive for a few minutes. That
 * replica does not know `Card.issueKey`, so a card it creates is NULL. Live
 * allocation catches such rows up when the next key is issued, but the very
 * last NULL (no later allocation/restore/backfill run) would otherwise stay
 * keyless forever. This loop is the safety net: it scans only boards whose
 * marker says "complete" and runs the same bounded, per-board-locked backfill
 * on them. It never advances the marker for a board that is still in its
 * initial backfill.
 */
@Injectable()
export class CardIssueKeyRepairService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(CardIssueKeyRepairService.name);
  private readonly loop = new ReconcileLoop(this.logger, () => this.repair());

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    // E2E suites create boards, cards and admin fixtures directly through
    // Prisma between assertions; a background writer in the same test
    // database would race those fixtures. The repair path stays callable
    // explicitly (`repair()`); production (and browser-e2e) keeps the timer.
    if (process.env.NODE_ENV === "test") return;
    this.loop.start(CARD_KEY_REPAIR_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    void this.loop.stop();
  }

  /** One repair pass; public for tests and explicit ops calls. */
  async repair(): Promise<void> {
    const boards = await this.prisma.$queryRaw<Array<{ boardId: string }>>(
      Prisma.sql`
        SELECT DISTINCT col."boardId" AS "boardId"
        FROM "Card" card
        JOIN "Column" col ON col."id" = card."columnId"
        JOIN "BoardCardKeyNamespace" ns ON ns."boardId" = col."boardId"
        WHERE card."issueKey" IS NULL
          AND ns."backfillCompletedAt" IS NOT NULL
        LIMIT ${REPAIR_BOARDS_PER_PASS}
      `,
    );
    for (const { boardId } of boards) {
      const result = await backfillCardIssueKeys(this.prisma, {
        boardId,
        batchSize: REPAIR_BATCH_SIZE,
      });
      if (result.cards > 0) {
        this.logger.log(
          `repaired ${result.cards} keyless card(s) on board ${boardId}`,
        );
      }
    }
  }
}

import { PrismaClient } from "@prisma/client";
import { backfillCardIssueKeys } from "@/cards/card-issue-key-backfill";
import { parseBackfillArgs } from "@/cards/backfill-cli-args";

/**
 * One-shot backfill for `Card.issueKey` (deploy step 4 in the migration).
 *
 * Usage (after `npm run build:backend`):
 *   npm run backfill:card-keys -w backend
 *   npm run backfill:card-keys -w backend -- --dry-run
 *   npm run backfill:card-keys -w backend -- --batch 500 --board <id>
 *
 * Both `--batch 500` and `--batch=500` are accepted. Idempotent/resumable:
 * rerunning skips every card that already has a key.
 */
async function main(): Promise<void> {
  const args = parseBackfillArgs(process.argv.slice(2));
  const prisma = new PrismaClient();
  try {
    const result = await backfillCardIssueKeys(prisma, {
      batchSize: args.batchSize,
      dryRun: args.dryRun,
      boardId: args.boardId,
      limit: args.limit,
      log: (message) => console.log(message),
    });
    console.log(
      `${result.cards} card(s) ${args.dryRun ? "would get" : "got"} a key across ${result.boards} board(s) in ${result.batches} batch(es).`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

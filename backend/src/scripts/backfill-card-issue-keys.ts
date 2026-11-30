import { PrismaClient } from "@prisma/client";
import { backfillCardIssueKeys } from "@/cards/card-issue-key-backfill";

/**
 * One-shot backfill for `Card.issueKey` (deploy step 3 in the migration).
 *
 * Usage (after `npm run build:backend`):
 *   npm run backfill:card-keys -w backend
 *   npm run backfill:card-keys -w backend -- --dry-run
 *   npm run backfill:card-keys -w backend -- --batch 500 --board <id>
 *
 * Idempotent/resumable: rerunning skips every card that already has a key.
 */
function intArg(name: string): number | undefined {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (raw === undefined) return undefined;
  const value = Number(raw.slice(name.length + 3));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return value;
}

function stringArg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index !== -1) return process.argv[index + 1];
  const inline = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return inline?.slice(name.length + 3);
}

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const result = await backfillCardIssueKeys(prisma, {
      batchSize: intArg("batch"),
      dryRun: process.argv.includes("--dry-run"),
      boardId: stringArg("board"),
      limit: intArg("limit"),
      log: (message) => console.log(message),
    });
    console.log(
      `${result.cards} card(s) ${process.argv.includes("--dry-run") ? "would get" : "got"} a key across ${result.boards} board(s) in ${result.batches} batch(es).`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

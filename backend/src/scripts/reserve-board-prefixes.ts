import { randomUUID } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import {
  assertAllBoardPrefixesReserved,
  assertBoardPrefixSnapshot,
  reserveBoardPrefixes,
  snapshotBoardIds,
} from "@/cards/board-prefix-reservation";

async function main(): Promise<void> {
  const [phase, path, ...extra] = process.argv.slice(2);
  if (
    (phase !== "snapshot" && phase !== "reserve" && phase !== "verify") ||
    !path ||
    extra.length > 0
  ) {
    throw new Error(
      "Usage (from the backend directory): node dist/scripts/reserve-board-prefixes.js <snapshot|reserve|verify> <snapshot-file>",
    );
  }

  const prisma = new PrismaClient();
  try {
    if (phase === "snapshot") {
      const boardIds = await snapshotBoardIds(prisma);
      // Publish a complete snapshot atomically and fail if one already exists.
      const temporaryPath = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporaryPath, `${JSON.stringify(boardIds)}\n`, {
          flag: "wx",
          mode: 0o600,
        });
        await link(temporaryPath, path);
      } finally {
        await rm(temporaryPath, { force: true });
      }
      console.log(`Captured ${boardIds.length} board ID(s) in ${path}.`);
      return;
    }

    const boardIds: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      !Array.isArray(boardIds) ||
      !boardIds.every((id): id is string => typeof id === "string" && id !== "")
    ) {
      throw new Error(
        "Expected an ordered array of board IDs in the snapshot.",
      );
    }

    if (phase === "reserve") {
      const count = await reserveBoardPrefixes(prisma, boardIds, console.log);
      console.log(`Reserved ${count} new prefix(es).`);
    }
    await assertBoardPrefixSnapshot(prisma, boardIds);
    await assertAllBoardPrefixesReserved(prisma);
    console.log(
      `Verified prefixes for all ${boardIds.length} frozen board(s).`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

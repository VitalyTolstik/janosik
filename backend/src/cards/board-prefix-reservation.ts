import type { PrismaClient } from "@prisma/client";
import { lockBoardWrites } from "@/common/board-locks";
import { ensureCardKeyNamespace } from "./card-issue-keys";

/** Snapshot all boards, including archived and soft-deleted boards. */
export async function snapshotBoardIds(
  prisma: PrismaClient,
): Promise<string[]> {
  const boards = await prisma.board.findMany({
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  return boards.map(({ id }) => id);
}

export async function assertBoardPrefixSnapshot(
  prisma: PrismaClient,
  boardIds: readonly string[],
): Promise<void> {
  const currentIds = await snapshotBoardIds(prisma);
  if (
    currentIds.length !== boardIds.length ||
    currentIds.some((id, index) => id !== boardIds[index])
  ) {
    throw new Error(
      "Board set or order changed since the prefix snapshot. Keep the rollout closed and investigate.",
    );
  }
}

export async function assertAllBoardPrefixesReserved(
  prisma: PrismaClient,
): Promise<void> {
  const missing = await prisma.board.findFirst({
    where: { cardKeyNamespace: null },
    select: { id: true },
  });
  if (missing !== null) {
    throw new Error(
      `Board ${missing.id} has no reserved card-key prefix. Follow deploy/board-prefix-reservation/README.md before starting the API or backfill.`,
    );
  }
}

/** Run with all application writers stopped. Each board commits independently. */
export async function reserveBoardPrefixes(
  prisma: PrismaClient,
  boardIds: readonly string[],
  log: (message: string) => void = () => undefined,
): Promise<number> {
  await assertBoardPrefixSnapshot(prisma, boardIds);
  let reserved = 0;
  for (const boardId of boardIds) {
    const namespace = await prisma.$transaction(async (tx) => {
      await lockBoardWrites(tx, [boardId]);
      return ensureCardKeyNamespace(tx, boardId);
    });
    if (namespace.createdNow) {
      reserved += 1;
      log(`reserved ${namespace.prefix} for board ${boardId}`);
    }
  }
  return reserved;
}

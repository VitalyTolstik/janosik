import {
  ConflictException,
  GoneException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { Role, type Prisma } from "@prisma/client";
import type { WorkspaceDeletedBoardsDto } from "@janosik/shared";
import { BoardWriteService } from "@/common/board-write.service";
import { activeMembershipWhere } from "@/common/membership";
import { PrismaService } from "@/common/prisma/prisma.service";
import { PolicyGate } from "@/common/write-policy";
import { env } from "@/config/env";
import { OpsSettingsService } from "@/ops/ops-settings.service";
import { assertBoardQuota, lockBoardQuota } from "./board-limits";
import { restoreBoardCascade } from "./board-restore";

const DAY_MS = 86_400_000;
const PAGE_SIZE = 200;

function projection(now: Date) {
  return {
    id: true,
    title: true,
    version: true,
    deletedAt: true,
    members: {
      where: { role: Role.ADMIN, ...activeMembershipWhere(now) },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 1,
      select: { userId: true },
    },
  } satisfies Prisma.BoardSelect;
}

type Candidate = Prisma.BoardGetPayload<{
  select: ReturnType<typeof projection>;
}>;

@Injectable()
export class BoardTrashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ops: OpsSettingsService,
    private readonly writes: BoardWriteService,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  private async owned(
    tx: Prisma.TransactionClient,
    actorId: string,
    rows: Candidate[],
  ) {
    if (!this.policy)
      return rows.filter((row) => row.members[0]?.userId === actorId);
    const ids = await this.policy.ownedDeletedBoards(
      tx,
      actorId,
      rows.map(({ id }) => id),
    );
    return rows.filter(({ id }) => ids.has(id));
  }

  async list(actorId: string): Promise<WorkspaceDeletedBoardsDto> {
    const retentionDays =
      (await this.ops.retentionDays()) ?? env.PURGE_AFTER_DAYS;
    const now = new Date();
    const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
    const items: WorkspaceDeletedBoardsDto["items"] = [];
    if (this.policy && !this.policy.hasDeletedBoardOwnership) {
      return { retentionDays, limit: PAGE_SIZE, truncated: false, items };
    }
    let cursor: string | undefined;
    // The host can reject a candidate for being owned by another member.
    // Apply the workspace page limit to the authorized rows, not candidates.
    while (items.length <= PAGE_SIZE) {
      const candidates = await this.prisma.board.findMany({
        where: {
          deletedAt: { gte: cutoff },
          members: { some: { userId: actorId, ...activeMembershipWhere(now) } },
        },
        select: projection(now),
        orderBy: [{ deletedAt: "desc" }, { id: "asc" }],
        take: PAGE_SIZE + 1,
        ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
      });
      for (const board of await this.owned(this.prisma, actorId, candidates)) {
        if (board.deletedAt === null) continue;
        const deletedAt = board.deletedAt.getTime();
        items.push({
          type: "boards",
          id: board.id,
          title: board.title,
          deletedAt,
          purgeAt: deletedAt + retentionDays * DAY_MS,
          revision: board.version,
          restorable: true,
        });
      }
      if (candidates.length <= PAGE_SIZE) break;
      cursor = candidates.at(-1)?.id;
    }
    return {
      retentionDays,
      limit: PAGE_SIZE,
      truncated: items.length > PAGE_SIZE,
      items: items.slice(0, PAGE_SIZE),
    };
  }

  async restore(
    actorId: string,
    boardId: string,
    revision: number,
  ): Promise<{ status: "ok" }> {
    const retentionDays =
      (await this.ops.retentionDays()) ?? env.PURGE_AFTER_DAYS;
    const cascade = await this.writes.run(
      boardId,
      async (tx) => {
        const now = new Date();
        const board = await tx.board.findFirst({
          where: {
            id: boardId,
            members: {
              some: { userId: actorId, ...activeMembershipWhere(now) },
            },
          },
          select: projection(now),
        });
        if (
          !board ||
          board.deletedAt === null ||
          (await this.owned(tx, actorId, [board])).length === 0
        ) {
          throw new NotFoundException("Board not found in Recently deleted");
        }
        if (
          board.deletedAt.getTime() <
          now.getTime() - retentionDays * DAY_MS
        ) {
          throw new GoneException({
            code: "retention_expired",
            message: "The board retention window has expired",
          });
        }
        if (board.version !== revision) {
          throw new ConflictException({
            code: "version_conflict",
            message: "The deleted board has changed",
          });
        }
        await assertBoardQuota(tx, actorId, 1);
        const journal = await restoreBoardCascade(tx, boardId, board.deletedAt);
        await this.policy?.direct(tx, {
          operation: "board.restore",
          actorId,
          boardId,
        });
        return journal;
      },
      undefined,
      {
        // Match create/import: quota lock before membership and board locks.
        admitExecution: (tx) => lockBoardQuota(tx, actorId),
        lockUserId: actorId,
      },
    );
    cascade.committed("restored");
    return { status: "ok" };
  }
}

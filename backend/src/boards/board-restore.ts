import type { Prisma } from "@prisma/client";
import { catchUpCardIssueKeys } from "@/cards/card-issue-keys";
import { BoardCascadeJournal } from "@/common/board-cascade-journal";
import { activeMembershipWhere } from "@/common/membership";

/** Undo only the cascade with the current deletion stamp, under the board lock. */
export async function restoreBoardCascade(
  tx: Prisma.TransactionClient,
  id: string,
  stamp: Date,
): Promise<BoardCascadeJournal> {
  const journal = new BoardCascadeJournal(id);
  const stale = { deletedAt: stamp } as const;
  if (
    await tx.card.findFirst({
      where: { ...stale, column: { boardId: id }, issueKey: null },
      select: { id: true },
    })
  ) {
    await catchUpCardIssueKeys(tx, id);
  }
  journal.record(
    "item",
    await tx.checklistItem.updateManyAndReturn({
      select: { id: true },
      where: {
        ...stale,
        checklist: { card: { column: { boardId: id } } },
      },
      data: { deletedAt: null, version: { increment: 1 } },
    }),
  );
  journal.record(
    "checklist",
    await tx.checklist.updateManyAndReturn({
      select: { id: true },
      where: { ...stale, card: { column: { boardId: id } } },
      data: { deletedAt: null, version: { increment: 1 } },
    }),
  );
  journal.record(
    "link",
    await tx.cardLink.updateManyAndReturn({
      select: { id: true },
      where: { boardId: id, ...stale },
      data: { deletedAt: null },
    }),
  );
  journal.record(
    "card",
    await tx.card.updateManyAndReturn({
      select: { id: true, issueKey: true },
      where: { ...stale, column: { boardId: id } },
      data: { deletedAt: null, version: { increment: 1 } },
    }),
  );
  journal.record(
    "column",
    await tx.column.updateManyAndReturn({
      select: { id: true },
      where: { boardId: id, ...stale },
      data: { deletedAt: null, version: { increment: 1 } },
    }),
  );
  journal.record(
    "label",
    await tx.label.updateManyAndReturn({
      select: { id: true },
      where: { boardId: id, ...stale },
      data: { deletedAt: null, version: { increment: 1 } },
    }),
  );
  journal.record(
    "epic",
    await tx.epic.updateManyAndReturn({
      select: { id: true, issueNumber: true },
      where: { boardId: id, ...stale },
      data: { deletedAt: null, version: { increment: 1 } },
    }),
  );
  journal.record(
    "share",
    await tx.boardShare.updateManyAndReturn({
      select: { id: true },
      where: { boardId: id, mode: "live", revokedAt: stamp },
      data: { revokedAt: null },
    }),
  );
  // TASK-147 (B5): `RESTORE_CARD` drops an assignee who is no
  // longer an active member — a board restore must not resurrect
  // one either. One membership set, one bulk write (the restore
  // above already bumped every card's `version` for this frame).
  const members = await tx.boardMember.findMany({
    where: { boardId: id, ...activeMembershipWhere() },
    select: { userId: true },
  });
  await tx.card.updateMany({
    where: {
      column: { boardId: id },
      deletedAt: null,
      assigneeId: { notIn: members.map((member) => member.userId) },
    },
    data: { assigneeId: null },
  });
  await tx.board.update({
    where: { id },
    data: { deletedAt: null, version: { increment: 1 } },
  });
  return journal;
}

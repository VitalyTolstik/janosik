import type { CardClaim, ClaimChange } from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import type { PreparedCommand } from "./command-validation";

type BoardClaims = ReadonlyMap<string, CardClaim>;

/** Copies and restores can carry a claim without an explicit CLAIM_CARD. */
export function affectsClaims({ action }: PreparedCommand): boolean {
  switch (action.type) {
    case "CLAIM_CARD":
    case "ADD_CARD":
    case "DELETE_CARD":
    case "DUPLICATE_CARD":
    case "RESTORE_CARD":
    case "DELETE_COLUMN":
    case "DUPLICATE_COLUMN":
    case "RESTORE_COLUMN":
    case "RESTORE_COLUMN_CARDS":
      return true;
    default:
      return false;
  }
}

/**
 * Read both snapshots under the board lock. Archived cards can live in a
 * soft-deleted column. Keep expired leases for the host to compare at one time.
 */
export async function readBoardClaims(
  tx: Prisma.TransactionClient,
  boardId: string,
): Promise<BoardClaims> {
  const rows = await tx.card.findMany({
    where: {
      column: { boardId },
      deletedAt: null,
      claimedBy: { not: null },
      leaseUntil: { not: null },
    },
    select: { id: true, claimedBy: true, leaseUntil: true },
  });
  const claims = new Map<string, CardClaim>();
  for (const { id, claimedBy, leaseUntil } of rows) {
    if (claimedBy === null || leaseUntil === null) {
      throw new Error("Incomplete card claim");
    }
    claims.set(
      id,
      Object.freeze({ holderId: claimedBy, leaseUntil: leaseUntil.getTime() }),
    );
  }
  return claims;
}

export function claimChanges(
  before: BoardClaims,
  after: BoardClaims,
): readonly ClaimChange[] {
  const changes: ClaimChange[] = [];
  const ids = new Set([...before.keys(), ...after.keys()]);
  for (const cardId of ids) {
    const previous = before.get(cardId) ?? null;
    const current = after.get(cardId) ?? null;
    if (
      previous?.holderId !== current?.holderId ||
      previous?.leaseUntil !== current?.leaseUntil
    ) {
      changes.push(Object.freeze({ cardId, before: previous, after: current }));
    }
  }
  return Object.freeze(changes);
}

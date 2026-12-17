import type { Prisma } from "@prisma/client";
import { affectsClaims, claimChanges, readBoardClaims } from "./claim-usage";
import type { PreparedCommand } from "./command-validation";

it("tracks direct claims, copies, deletions and inverse commands", () => {
  const tracks = (type: PreparedCommand["action"]["type"]) =>
    affectsClaims({ action: { type } } as PreparedCommand);
  for (const type of [
    "CLAIM_CARD",
    "ADD_CARD",
    "DUPLICATE_CARD",
    "DUPLICATE_COLUMN",
    "DELETE_CARD",
    "DELETE_COLUMN",
    "RESTORE_CARD",
    "RESTORE_COLUMN",
    "RESTORE_COLUMN_CARDS",
  ] as const) {
    expect(tracks(type)).toBe(true);
  }
  expect(tracks("UPDATE_CARD")).toBe(false);
  expect(tracks("ARCHIVE_CARD")).toBe(false);
  expect(tracks("MOVE_CARD")).toBe(false);
});

it("keeps archived and expired claims for the affected board only", async () => {
  const findMany = jest
    .fn()
    .mockResolvedValue([
      { id: "archived", claimedBy: "holder", leaseUntil: new Date(123) },
    ]);
  const tx = { card: { findMany } } as unknown as Prisma.TransactionClient;
  const snapshot = await readBoardClaims(tx, "board");
  expect(findMany).toHaveBeenCalledWith({
    where: {
      column: { boardId: "board" },
      deletedAt: null,
      claimedBy: { not: null },
      leaseUntil: { not: null },
    },
    select: { id: true, claimedBy: true, leaseUntil: true },
  });
  expect(snapshot.get("archived")).toEqual({
    holderId: "holder",
    leaseUntil: 123,
  });
});

it("reports immutable net changes per card even when totals stay equal", async () => {
  const row = (id: string, claimedBy: string, until: number) => ({
    id,
    claimedBy,
    leaseUntil: new Date(until),
  });
  const findMany = jest
    .fn()
    .mockResolvedValueOnce([
      row("same", "alice", 100),
      row("release", "alice", 100),
      row("renew", "alice", 100),
      row("transfer", "alice", 100),
    ])
    .mockResolvedValueOnce([
      row("same", "alice", 100),
      row("restore", "alice", 100),
      row("renew", "alice", 200),
      row("transfer", "bob", 100),
    ]);
  const tx = { card: { findMany } } as unknown as Prisma.TransactionClient;
  const before = await readBoardClaims(tx, "board");
  const after = await readBoardClaims(tx, "board");
  const changes = claimChanges(before, after);
  const alice = { holderId: "alice", leaseUntil: 100 };
  expect(changes).toEqual([
    { cardId: "release", before: alice, after: null },
    { cardId: "renew", before: alice, after: { ...alice, leaseUntil: 200 } },
    { cardId: "transfer", before: alice, after: { ...alice, holderId: "bob" } },
    { cardId: "restore", before: null, after: alice },
  ]);
  expect(Object.isFrozen(changes)).toBe(true);
  for (const change of changes) {
    expect(Object.isFrozen(change)).toBe(true);
    if (change.before) expect(Object.isFrozen(change.before)).toBe(true);
    if (change.after) expect(Object.isFrozen(change.after)).toBe(true);
  }
});

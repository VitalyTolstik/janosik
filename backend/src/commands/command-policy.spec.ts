import type { Board } from "@janosik/shared";
import type { Prisma } from "@prisma/client";
import type { PolicyGate } from "@/common/write-policy";
import { CommandPolicy } from "./command-policy";

function board(leaseUntil?: number): Board {
  return {
    id: "board",
    title: "Test board",
    columns: [{ id: "list", title: "List", cardIds: ["card"], createdAt: 1 }],
    cards: {
      card: {
        id: "card",
        title: "Test card",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
        ...(leaseUntil === undefined ? {} : { claimedBy: "user", leaseUntil }),
      },
    },
    labels: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

it("reports a claim release only when the writer clears the previous claim", async () => {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ cards: 1 }]),
  } as unknown as Prisma.TransactionClient;
  const check = jest.fn();
  const gate = { check } as unknown as PolicyGate;
  const actor = {
    boardId: "board",
    actorId: "user",
    actorType: "human",
    actorRole: "MEMBER",
    adminId: null,
    initialBatch: false,
    submittedCommands: 4,
    executionKind: null,
    apiTokenId: null,
    agentSessionId: null,
  } as const;
  const policy = await CommandPolicy.start(tx, gate, actor, []);
  const transitions = [
    { changed: true, before: board(), after: board(100) },
    { changed: true, before: board(100), after: board(200) },
    { changed: true, before: board(200), after: board() },
    { changed: false, before: board(), after: board() },
  ];
  for (const [index, step] of transitions.entries()) {
    const commandId = "claim-" + index;
    // The request alone must never establish that the holder was cleared.
    const action = {
      type: "CLAIM_CARD",
      boardId: actor.boardId,
      cardId: "card",
      claimedBy: null,
      leaseUntil: null,
      at: 1,
    } as const;
    await policy.record(
      tx,
      { action, dto: { action, commandId }, fingerprint: commandId },
      step,
    );
  }
  await policy.check(tx, transitions.length);
  expect(check).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      ...actor,
      checklistChanges: [],
      claimChanges: [],
      commands: [false, false, true, false].map((releasesClaim) =>
        expect.objectContaining({ releasesClaim }),
      ),
    }),
  );
});

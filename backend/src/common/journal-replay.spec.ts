import { randomUUID } from "node:crypto";
import type { Board } from "@janosik/shared";
import type { Request, Response } from "express";
import { CommandsController } from "@/commands/commands.controller";
import {
  currentJournalCapture,
  requestContext,
  type CapturedJournalStep,
} from "./request-context";
import { beginCommand, commandSummary } from "./journal-commands";
import {
  JournalLinks,
  commandRef,
  commandLinks,
  entityRef,
  storedCommandLinks,
} from "./journal-entities";
import {
  rememberRemoval,
  replayRemovals,
  type RemovedLink,
} from "./journal-replay";

const boardId = randomUUID();
const cardId = randomUUID();
const linkId = randomUUID();
const other = randomUUID();
const destination = "legacy-private-id";
const id = "client-private-id";
const stored = {
  id,
  boardId,
  seq: 123n,
  touches: ["board:" + boardId, "card:" + cardId],
  runId: randomUUID(),
  payload: {
    type: "REMOVE_CARD_LINK",
    cardId,
    boardId,
    at: 1,
    linkId,
    targetCardId: other,
    linkType: "relates_to",
  } as const,
};
const step: CapturedJournalStep = {
  command: commandRef(id),
  type: "REMOVE_CARD_LINK",
  outcome: "changed",
};
const evidence: RemovedLink = {
  seq: "123",
  ref: entityRef("link", linkId),
  destination: entityRef("card", destination),
  key: "JC-5",
};
function refs(
  payload: object,
  touches = stored.touches,
  removal?: RemovedLink,
  scope = boardId,
) {
  const links = new JournalLinks();
  storedCommandLinks(
    links,
    boardId,
    { ...stored, payload, touches, boardId: scope },
    removal,
  );
  return [...links.refs.values()];
}
it("keeps the original endpoint private even after a later rollback", () => {
  const board = {
    id: boardId,
    cards: {
      [cardId]: {
        id: cardId,
        links: [{ id: linkId, targetCardId: destination }],
      },
      [destination]: { id: destination, issueKey: "JC-5" },
    },
  } as unknown as Board;
  const item = { ...step };
  rememberRemoval(item, stored.payload, board, stored.touches, 123);
  expect(item.removedLink).toEqual(evidence);
  expect(JSON.stringify(item)).not.toMatch(/private/);
  const summary = commandSummary([item], true);
  expect(summary?.steps[0]).toMatchObject({ outcome: "rolled_back" });
  expect(summary?.steps[0]).not.toHaveProperty("removedLink");
  expect(item.removedLink).toEqual(evidence);
  const ignored = { ...step };
  rememberRemoval(ignored, stored.payload, board, [], 123);
  expect(ignored.removedLink).toBeUndefined();
});

it("restores only the matching committed step in a batch by board, command, sequence and link", async () => {
  const wrong = { ...evidence, destination: other };
  const unrelated = [
    { ...step, command: randomUUID(), removedLink: wrong },
    { ...step, type: "ADD_CARD_LINK", removedLink: wrong },
    { ...step, outcome: "rolled_back", removedLink: wrong },
    { ...step, removedLink: { ...wrong, ref: randomUUID() } },
    { ...step, removedLink: { ...wrong, seq: "122" } },
    { ...step },
  ];
  const findMany = jest
    .fn()
    .mockResolvedValueOnce([{ steps: unrelated }])
    .mockResolvedValueOnce([
      { steps: [{ ...step, removedLink: evidence }, ...unrelated] },
    ]);
  const tx = { journalAttempt: { findMany } } as never;
  expect(
    await replayRemovals(tx, boardId, [{ ...stored, boardId: other }]),
  ).toEqual(new Map());
  expect(findMany).not.toHaveBeenCalled();
  expect(await replayRemovals(tx, boardId, [stored])).toEqual(new Map());
  const found = await replayRemovals(tx, boardId, [stored]);
  expect(findMany).toHaveBeenLastCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        outcome: "changed",
        links: {
          some: {
            kind: "command",
            role: "target",
            boardId,
            ref: { in: [step.command] },
          },
        },
      }),
    }),
  );
  expect(found.get(id)).toEqual(evidence);
  const links = refs(stored.payload, stored.touches, found.get(id));
  expect(links).toContainEqual(
    expect.objectContaining({
      kind: "card",
      role: "destination",
      ref: evidence.destination,
      key: "JC-5",
    }),
  );
  expect(JSON.stringify(links)).not.toContain(other);
  for (const invalid of [
    undefined,
    { ...wrong, ref: randomUUID() },
    { ...evidence, destination: "untrusted-private-id" },
  ])
    expect(
      refs(stored.payload, stored.touches, invalid).some(
        (r) => r.role === "destination",
      ),
    ).toBe(false);
});

it.each([
  [
    "ADD_CARD_LINK",
    { cardId, linkId, targetCardId: other },
    "card:" + cardId,
    "card",
    "destination",
    other,
  ],
  [
    "SET_CARD_LABEL",
    { cardId, labelId: other },
    "card:" + cardId,
    "label",
    "target",
    other,
  ],
  [
    "DUPLICATE_CARD",
    { cardId, newCardId: other },
    "card:" + other,
    "card",
    "source",
    cardId,
  ],
  [
    "DUPLICATE_COLUMN",
    { columnId: cardId, newColumnId: other },
    "column:" + other,
    "column",
    "source",
    cardId,
  ],
  [
    "MOVE_CARD",
    { cardId, fromColumnId: linkId, toColumnId: other },
    "column:" + other,
    "column",
    "destination",
    other,
  ],
] as const)(
  "replays verified %s relations only for the stored board and confirmed writes",
  (type, fields, token, kind, role, ref) => {
    const payload = { type, ...fields, boardId };
    expect(refs(payload, [...stored.touches, token])).toContainEqual(
      expect.objectContaining({ kind, role, ref }),
    );
    expect(refs(payload, []).some((r) => r.ref === ref)).toBe(false);
    expect(refs(payload, ["board:" + boardId]).some((r) => r.ref === ref)).toBe(
      false,
    );
    expect(refs(payload, [token], undefined, other)).toHaveLength(0);
    expect(
      refs({ ...payload, boardId: other }, [token]).some(
        (r) => r.kind === kind && r.ref === ref && r.role === role,
      ),
    ).toBe(false);
  },
);

function inRequest<T>(work: () => T): T {
  let result: T;
  requestContext(
    { headers: {} } as Request,
    { setHeader: jest.fn() } as unknown as Response,
    () => {
      result = work();
    },
  );
  return result!;
}

it.each([
  ["missing", undefined, undefined],
  ["tentative", undefined, destination],
  ["removed", destination, undefined],
  ["reused", other, destination],
  ["unchanged", destination, destination],
] as const)(
  "never adopts an unverified endpoint of a %s link on removal",
  (_case, before, live) => {
    const board = (target?: string) =>
      ({
        id: boardId,
        columns: [],
        labels: [],
        cards: {
          [cardId]: {
            id: cardId,
            links: target
              ? [{ id: linkId, type: "relates_to", targetCardId: target }]
              : [],
          },
          [destination]: { id: destination },
          [other]: { id: other },
        },
      }) as unknown as Board;
    inRequest(() => {
      const running = board(live);
      beginCommand(board(before), stored.payload, id, undefined, running);
      const links = new JournalLinks(currentJournalCapture()!.entities);
      const refs = () =>
        [...links.refs.values()]
          .filter((r) => r.role === "destination")
          .map((r) => r.ref);
      const confirmed = before && before === live;
      expect(refs()).toEqual(confirmed ? [evidence.destination] : []);
      expect([...links.refs.values()].some((r) => r.kind === "link")).toBe(
        Boolean(confirmed),
      );
      commandLinks(
        links,
        running,
        board(),
        live ? stored.touches : [],
        stored.payload,
        id,
      );
      expect(refs()).toEqual(live ? [evidence.destination] : []);
      expect(refs()).not.toContain(other);
    });
  },
);

it.each([true, false])(
  "records the REST duplication replay only for a proven copy (written=%s)",
  async (written) => {
    const body = { seq: 2, versions: written ? { ["card:" + other]: 1 } : {} };
    const key = {
      run: jest
        .fn()
        .mockResolvedValue({ body, replayed: true, resourceId: other }),
    };
    const controller = new CommandsController({} as never, key as never);
    const capture = await inRequest(async () => {
      const result = await controller.create(
        boardId,
        { id: "user" } as never,
        undefined,
        undefined,
        {} as never,
        undefined,
        {
          commandId: randomUUID(),
          action: { type: "DUPLICATE_CARD", cardId, newCardId: other },
        },
        randomUUID(),
      );
      expect(result).toBe(body);
      return currentJournalCapture()!;
    });
    expect(capture.facts.change).toBe("replayed");
    expect(
      [...capture.entities.values()].map(({ kind, ref, role }) => [
        kind,
        ref,
        role,
      ]),
    ).toEqual(
      written
        ? [
            ["card", cardId, "source"],
            ["card", other, "target"],
          ]
        : [],
    );
  },
);

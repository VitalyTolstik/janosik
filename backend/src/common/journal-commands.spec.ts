import { randomUUID } from "node:crypto";
import type { Response } from "express";
import type { Board, BoardAction } from "@janosik/shared";
import { JOURNAL_STEP_CHECKS_LIMIT } from "@janosik/shared";
import {
  beginCommand,
  finishCommand,
  commitCommandBatch,
  runCommandTransaction,
  commandSummary,
  noteCommandChecks,
  noteCommandSequence,
} from "./journal-commands";
import { JournalLinks, requestLinks, entityRef } from "./journal-entities";
import { enrichRequest } from "./journal-http-facts";
import { requestContext, currentJournalCapture } from "./request-context";
import type { RequestLogEntry, LoggedRequest } from "./request-log";

const first = randomUUID();
const second = randomUUID();
const column = randomUUID();
const board = {
  id: randomUUID(),
  cards: {
    [first]: {
      id: first,
      issueKey: "JC-129",
      links: [{ id: "link", type: "blocks", targetCardId: second }],
      checklists: [{ id: "list", items: [{ id: "it", done: false }] }],
    },
    [second]: { id: second },
  },
  columns: [{ id: column, cardIds: [first, second], wipLimit: 3 }],
  labels: [{ id: "existing-label" }],
} as unknown as Board;
const action = {
  type: "SET_CHECKLIST_ITEM_DONE",
  boardId: board.id,
  at: 1,
  cardId: first,
  checklistId: "list",
  itemId: "it",
  done: true,
} as const;
const update = {
  type: "UPDATE_CARD",
  boardId: board.id,
  at: 2,
  cardId: second,
  title: "private",
} as const;

function run(status: number, work: () => void) {
  const req = {
    headers: {},
    params: { id: board.id },
    method: "POST",
    boardMembership: { boardId: board.id },
    get: () => undefined,
  } as unknown as LoggedRequest;
  const res = {
    setHeader: jest.fn(),
    getHeader: jest.fn(),
  } as unknown as Response;
  const entry: RequestLogEntry = {
    event: "request",
    requestId: randomUUID(),
    method: "POST",
    status,
    actorType: "human",
    path: "/api/v1/boards/board/commands/batch",
    durationMs: 10,
    context: {
      route: "boards/:id/commands/batch",
      mode: "write",
      boardVersion: 983,
    },
  };
  requestContext(req, res, () => {
    work();
    const capture = currentJournalCapture()!;
    const links = requestLinks(
      req,
      entry,
      new JournalLinks(),
      capture.entities,
    );
    enrichRequest(req, res, entry, capture, links);
  });
  return entry;
}

function toggle() {
  const after = structuredClone(board);
  after.cards[first].checklists![0].items[0].done = true;
  const step = beginCommand(board, action, randomUUID(), {
    ["card:" + first]: 5,
  });
  finishCommand(
    step,
    action,
    board,
    after,
    ["card:" + first, "checklistItem:it"],
    { ["card:" + first]: 6 },
  );
  return after;
}

function checks(
  action: BoardAction,
  kind: string,
  id: string,
  expected: number,
  current?: number,
) {
  noteCommandChecks(
    action,
    new Map([[kind, new Map([[id, expected]])]]),
    new Map([[kind, new Map(current === undefined ? [] : [[id, current]])]]),
  );
}

it("isolates rejected-step facts and never presents tentative versions as committed", () => {
  const entry = run(409, () => {
    toggle();
    beginCommand(board, update, randomUUID(), { ["card:" + second]: 3 });
    checks(update, "card", second, 3, 5);
  });
  expect(entry.context).toMatchObject({
    change: "rolled_back",
    index: 1,
    boardVersion: 983,
    expectedVersion: 3,
    currentVersion: 5,
  });
  for (const key of [
    "done",
    "completed",
    "changedFields",
    "wasDone",
    "total",
    "affected",
  ])
    expect(entry.context).not.toHaveProperty(key);
  expect(entry.steps).toMatchObject([
    { outcome: "rolled_back", expected: 5 },
    {
      outcome: "rejected",
      expected: 3,
      version: 5,
      checks: [{ kind: "card", expected: 3, current: 5, ref: second }],
    },
  ]);
  expect(entry.steps![0]).not.toHaveProperty("version");
  expect(JSON.stringify(entry)).not.toContain("private");
});

it("uses the snapshot at each step, including changes earlier in the batch", () => {
  const entry = run(200, () => {
    const running = toggle();
    const reverse = { ...action, done: false };
    const step = beginCommand(board, reverse, randomUUID(), undefined, running);
    finishCommand(step, reverse, running, board, ["card:" + first], {
      ["card:" + first]: 7,
    });
    commitCommandBatch();
  });
  expect(entry.context).toMatchObject({
    index: 1,
    desired: false,
    wasDone: true,
    done: false,
    completed: 0,
  });
  expect(entry.steps?.map((s) => s.version)).toEqual([6, 7]);
});

it("does not mistake an error after commit for a rollback", () => {
  const entry = run(500, () => {
    toggle();
    commitCommandBatch();
  });
  expect(entry.steps).toMatchObject([{ outcome: "changed", version: 6 }]);
  expect(entry.context).toMatchObject({ change: "updated", done: true });
});

it("does not infer success if a client disconnects before commit", () => {
  const entry = run(0, () => toggle());
  expect(entry.steps).toBeUndefined();
  expect(entry.context?.change).toBeUndefined();
});

it("keeps the board sequence distinct from board or column row versions", () => {
  const entry = run(409, () => {
    beginCommand(board, update, randomUUID(), undefined, board, 982);
    checks(update, "board", board.id, 3, 3);
    noteCommandSequence(982, 983);
  });
  expect(entry.steps).toMatchObject([
    {
      expectedSeq: 982,
      currentSeq: 983,
      checks: [{ kind: "board", ref: board.id, expected: 3, current: 3 }],
    },
  ]);
  expect(entry.context?.currentVersion).toBeUndefined();
});

it.each([
  ["card", first, 10],
  ["column", column, 5],
  ["card", "foreign-private", undefined],
  ["card", "tentative-private", 5],
  ["checklistItem", "it", 3],
] as const)(
  "keeps %s conflicts scoped to the checked object (%s)",
  (kind, id, actual) => {
    const entry = run(409, () => {
      beginCommand(board, update, randomUUID(), { ["card:" + second]: 3 });
      checks(update, kind, id, 3, actual);
      const scoped = [...currentJournalCapture()!.entities.values()].filter(
        (row) => row.role === "scope",
      );
      if (id === first || id === column) {
        expect(scoped).toMatchObject([{ kind, ref: id, boardId: board.id }]);
        if (id === first) expect(scoped[0].key).toBe("JC-129");
      } else expect(scoped).toEqual([]);
    });
    expect(entry.steps![0]).not.toHaveProperty("version");
    expect(entry.context?.currentVersion).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("private");
    expect(entry.steps![0].checks![0].kind).toBe(
      kind === "checklistItem" ? "item" : kind,
    );
    if (actual === undefined)
      expect(entry.steps![0].checks![0]).not.toHaveProperty("current");
  },
);

it("bounds a large set of successful preconditions while retaining the first refusal", () => {
  const entry = run(409, () => {
    beginCommand(board, update, randomUUID(), { ["card:" + second]: 3 });
    const wanted = new Map(
      Array.from({ length: 50 }, () => [randomUUID(), 1] as const),
    );
    const actual = new Map<string, number>(wanted);
    const expected = new Map<string, number>(wanted);
    expected.set(second, 3);
    actual.set(second, 5);
    noteCommandChecks(
      update,
      new Map([["card", expected]]),
      new Map([["card", actual]]),
    );
  });
  const step = entry.steps![0];
  expect(step.checksTruncated).toBe(true);
  expect(step.checks).toHaveLength(JOURNAL_STEP_CHECKS_LIMIT);
  expect(step.checks!.at(-1)).toMatchObject({
    ref: second,
    expected: 3,
    current: 5,
  });
});

it.each([
  ["SET_CARD_LABEL", "label", "existing-label"],
  ["RENAME_LABEL", "label", "existing-label"],
  ["SET_LABEL_COLOR", "label", "existing-label"],
  ["DELETE_LABEL", "label", "existing-label"],
  ["RENAME_CHECKLIST", "checklist", "list"],
  ["DELETE_CHECKLIST", "checklist", "list"],
  ["RENAME_CHECKLIST_ITEM", "item", "it"],
  ["DELETE_CHECKLIST_ITEM", "item", "it"],
  ["REMOVE_CARD_LINK", "link", "link"],
] as const)(
  "keeps verified %s targets available after rollback",
  (type, kind, id) => {
    run(409, () => {
      const fields = {
        label: { labelId: id },
        checklist: { cardId: first, checklistId: id },
        item: { cardId: first, checklistId: "list", itemId: id },
        link: {
          cardId: first,
          linkId: id,
          targetCardId: second,
          linkType: "blocks",
        },
      }[kind];
      const command = {
        type,
        at: 1,
        boardId: board.id,
        ...fields,
      } as BoardAction;
      beginCommand(board, command, randomUUID());
      expect([...currentJournalCapture()!.entities.values()]).toContainEqual(
        expect.objectContaining({
          kind,
          role: "target",
          ref: entityRef(kind, id),
          boardId: board.id,
        }),
      );
    });
  },
);

it("does not adopt targets from another card or from a tentative insert", () => {
  run(409, () => {
    const running = structuredClone(board);
    running.cards[second].checklists = running.cards[first].checklists;
    running.cards[second].links = running.cards[first].links;
    running.labels = structuredClone(board.labels);
    running.labels[0].id = "new-label";
    for (const command of [
      { ...action, cardId: second },
      {
        type: "REMOVE_CARD_LINK",
        at: 1,
        boardId: board.id,
        cardId: second,
        linkId: "link",
        targetCardId: first,
        linkType: "blocks",
      },
      { type: "DELETE_LABEL", at: 1, boardId: board.id, labelId: "new-label" },
    ] as const)
      beginCommand(board, command, randomUUID(), undefined, running);
    const kinds = [...currentJournalCapture()!.entities.values()].map(
      ({ kind }) => kind,
    );
    for (const kind of ["item", "checklist", "link", "label"])
      expect(kinds).not.toContain(kind);
  });
});

it.each([undefined, 9])(
  "compares only the source version on duplication (source result %s)",
  (sourceVersion) => {
    const copy = randomUUID();
    const duplicate = {
      type: "DUPLICATE_CARD",
      at: 1,
      boardId: board.id,
      cardId: first,
      newCardId: copy,
    } as const;
    const entry = run(200, () => {
      const step = beginCommand(board, duplicate, randomUUID(), {
        ["card:" + first]: 8,
      });
      checks(duplicate, "card", first, 8, 8);
      const versions: Record<string, number> = { ["card:" + copy]: 1 };
      if (sourceVersion !== undefined)
        versions["card:" + first] = sourceVersion;
      finishCommand(step, duplicate, board, board, ["card:" + copy], versions);
      commitCommandBatch();
    });
    const step = entry.steps![0];
    expect(step.expected).toBe(8);
    expect(step.version).toBe(sourceVersion);
    expect(step.checks).toEqual([
      { kind: "card", ref: first, expected: 8, current: 8 },
    ]);
  },
);

it("isolates retries and rolls back only the failed transaction in a partial bulk", async () => {
  await new Promise<void>((resolve, reject) => {
    requestContext(
      { headers: {} } as never,
      { setHeader: jest.fn() } as never,
      () => {
        async function testBulk() {
          let retries = 0;
          const writer = {
            async run(_id: string, attempt: (tx: unknown) => Promise<void>) {
              if (retries++ === 0) await attempt({});
              return attempt({});
            },
          };
          const key = randomUUID();
          await runCommandTransaction(writer as never, board.id, async () => {
            const step = beginCommand(board, update, key);
            finishCommand(step, update, board, board, ["card:" + second], {
              ["card:" + second]: 8,
            });
          });
          await expect(
            runCommandTransaction(writer as never, board.id, async () => {
              toggle();
              beginCommand(board, update, randomUUID());
              throw new Error("refused");
            }),
          ).rejects.toThrow("refused");
          const steps = currentJournalCapture()!.steps;
          expect(commandSummary(steps, false)).toMatchObject({
            facts: { change: "updated" },
            steps: [
              { command: key, outcome: "changed", version: 8 },
              { outcome: "rolled_back" },
              { outcome: "rejected" },
            ],
          });
          expect(steps[1]).not.toHaveProperty("version");
        }
        void testBulk().then(resolve, reject);
      },
    );
  });
});

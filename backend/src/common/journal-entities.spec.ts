import { randomUUID } from "node:crypto";
import type { Board } from "@janosik/shared";
import {
  commandLinks,
  JournalLinks,
  boardResponseLinks,
  responseLinks,
} from "./journal-entities";

it("records only verified source and created destination columns when duplicating", () => {
  const id = randomUUID(),
    source = randomUUID(),
    destination = randomUUID(),
    card = randomUUID();
  const before = {
    id,
    columns: [{ id: source, cardIds: [card] }],
    cards: { [card]: { id: card } },
  } as unknown as Board;
  function collect(columnId: string, newColumnId: string, after = before) {
    const links = commandLinks(
      new JournalLinks(),
      before,
      after,
      [],
      {
        type: "DUPLICATE_COLUMN",
        boardId: id,
        at: 1,
        columnId,
        newColumnId,
        newCardIds: [],
      },
      randomUUID(),
    );
    return [...links.refs.values()]
      .filter((r) => r.kind === "column")
      .map((r) => [r.role, r.ref]);
  }
  expect(collect(randomUUID(), destination)).toEqual([]);
  expect(collect(source, destination)).toEqual([["source", source]]);
  expect(collect(source, source)).toEqual([["source", source]]);
  const after = {
    ...before,
    columns: [...before.columns, { ...before.columns[0], id: destination }],
  };
  expect(collect(source, destination, after)).toEqual([
    ["source", source],
    ["destination", destination],
  ]);
});

it("indexes returned active and archived faces without claiming unloaded cards", () => {
  const boardId = randomUUID(),
    columnId = randomUUID(),
    cardId = randomUUID(),
    archivedId = randomUUID(),
    more = randomUUID();
  const links = boardResponseLinks(
    {
      columns: [
        {
          id: columnId,
          cards: [{ id: cardId, issueKey: "JC-011" }],
          cardIds: [cardId, more],
        },
      ],
      archivedCards: [{ id: archivedId, issueKey: "JC-012" }],
      archivedCardIds: [archivedId, more],
    },
    boardId,
  );
  const cards = [...links.refs.values()].filter((item) => item.kind === "card");
  expect(cards.map((c) => c.ref).sort()).toEqual([cardId, archivedId].sort());
  expect(cards.map((c) => c.key).sort()).toEqual(["JC-011", "JC-012"]);
  const ready = responseLinks(
    { method: "GET", route: { path: "/api/v1/boards/ready" } } as never,
    { boards: [{ id: boardId }], cards: [] },
  );
  expect([...ready.refs.values()]).toContainEqual(
    expect.objectContaining({ kind: "board", ref: boardId }),
  );
});

it("indexes only the returned label assignments and typed deleted rows on the verified board", () => {
  const boardId = randomUUID(),
    other = randomUUID(),
    first = randomUUID(),
    second = randomUUID();
  const read = (suffix: string, value: unknown, id: string = boardId) => [
    ...responseLinks(
      {
        method: "GET",
        route: { path: "/api/v1/boards/:id/" + suffix },
        boardMembership: { boardId },
        params: { id },
      } as never,
      value,
    ).refs.values(),
  ];
  const labels = "labels/:labelId/assignments";
  const assignments = [
    { cardId: first },
    { cardId: second },
    { cardId: other, boardId: other },
  ];
  expect(read(labels, assignments)).toEqual(
    [first, second].map((ref) => ({
      kind: "card",
      role: "returned",
      ref,
      boardId,
    })),
  );
  expect(read(labels, [])).toEqual([]);
  expect(read(labels, assignments, other)).toEqual([]);

  const types = ["card", "column", "comment", "attachment"];
  const items = types.map((type) => ({
    type: type + "s",
    id: randomUUID(),
    title: "private filename and content",
  }));
  const result = read("deleted", {
    items: [
      ...items,
      { type: "cards", id: other, boardId: other },
      { type: "unknown", id: other },
    ],
  });
  expect(result).toEqual(
    items.map(({ id }, index) => ({
      kind: types[index],
      role: "returned",
      ref: id,
      boardId,
    })),
  );
  expect(read("deleted", { items: [] })).toEqual([]);
  expect(read("deleted", { items, hasMore: true }, other)).toEqual([]);
  expect(read("deleted", { items: items.slice(0, 1), hasMore: true })).toEqual(
    result.slice(0, 1),
  );
});

it("keeps the shifted list but only restores the items of the requested checklist", () => {
  const boardId = randomUUID(),
    cardId = randomUUID();
  const checklist = () => ({
    id: randomUUID(),
    title: "private",
    items: [{ id: randomUUID(), text: "private", done: false }],
  });
  const a = checklist(),
    b = checklist();
  const before = {
    id: boardId,
    columns: [],
    cards: { [cardId]: { id: cardId, checklists: [a] } },
  } as unknown as Board;
  const after = structuredClone(before);
  after.cards[cardId].checklists = [b, a];
  const refs = commandLinks(
    new JournalLinks(),
    before,
    after,
    ["card:" + cardId, "checklist:" + b.id, "checklistItem:" + b.items[0].id],
    {
      type: "RESTORE_CHECKLIST",
      boardId,
      at: 1,
      cardId,
      checklist: b,
      index: 0,
    },
    randomUUID(),
  ).refs;
  expect(
    [...refs.values()].filter((r) => r.kind === "item").map((r) => r.ref),
  ).toEqual([b.items[0].id]);
  expect([...refs.values()]).toContainEqual(
    expect.objectContaining({ kind: "checklist", ref: a.id }),
  );
  const full = commandLinks(
    new JournalLinks(),
    { ...before, cards: {} },
    after,
    ["card:" + cardId],
    {
      type: "RESTORE_CARD",
      boardId,
      at: 2,
      card: after.cards[cardId],
    },
    randomUUID(),
  ).refs;
  expect(
    [...full.values()]
      .filter((r) => r.kind === "item")
      .map((r) => r.ref)
      .sort(),
  ).toEqual([a.items[0].id, b.items[0].id].sort());
});

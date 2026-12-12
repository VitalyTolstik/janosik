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

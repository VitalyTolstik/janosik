import type { Board } from "@janosik/shared";
import { stripPrivateReferences } from "./private-reference";
import { sanitizePublicBoard } from "./share.service";

describe("public board projection", () => {
  it("clears a private named link saved as escaped clipboard text", () => {
    const text =
      "Private: \\[JC-999 · Confidential]\\(https://kb.example/app/board/b?cardKey=JC-999#janosik-private-reference).";
    expect(stripPrivateReferences(text)).toBe("Private: ….");
  });

  it("strips issue keys and the prefix from live/snapshot payloads", () => {
    const board: Board = {
      id: "board-1",
      title: "Janosik core",
      cardKeyPrefix: "JC",
      columns: [
        { id: "col-1", title: "Todo", cardIds: ["card-1"], createdAt: 1 },
      ],
      cards: {
        "card-1": {
          id: "card-1",
          issueKey: "JC-001",
          title: "Visible card",
          description:
            "See\\![JC-999 · Confidential \\[plan\\]](https://kb.example/app/board/b?cardKey=JC-999#janosik-private-reference) and [docs](https://docs.example).",
          labelIds: [],
          createdAt: 1,
          updatedAt: 1,
        },
      },
      labels: [],
      createdAt: 1,
      updatedAt: 1,
    };

    const publicBoard = sanitizePublicBoard(board);
    expect(publicBoard.cardKeyPrefix).toBeUndefined();
    expect(publicBoard.cards["card-1"]?.issueKey).toBeUndefined();
    expect(publicBoard.cards["card-1"]?.title).toBe("Visible card");
    expect(publicBoard.cards["card-1"]?.description).toBe(
      "See\\!… and [docs](https://docs.example).",
    );
  });
});

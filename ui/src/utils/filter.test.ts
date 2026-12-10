import { describe, expect, it } from "vitest";

import type {
  Board,
  Card,
  Label,
  WorkspaceAttachmentSearchMatch,
  WorkspaceCommentSearchMatch,
} from "@janosik/shared";
import {
  activeFacetCount,
  createdDayRange,
  createdFromMs,
  descriptionSnippet,
  EMPTY_FILTER,
  filterCardIds,
  indexEpicTitlesByCard,
  groupSearchHits,
  isFilterActive,
  matchesCardFilter,
  mergeWorkspaceSearchHits,
  readFilterParams,
  resolveFilterChange,
  searchBoards,
  searchHitBadge,
  splitHighlight,
  writeFilterParams,
  type CardFilter,
} from "@/utils/filter";

const NOW = new Date("2025-06-15T12:00:00").getTime();

describe("resolveFilterChange", () => {
  it("passes a complete filter through unchanged", () => {
    const next = { ...EMPTY_FILTER, due: "overdue" as const };
    expect(resolveFilterChange(next, EMPTY_FILTER)).toBe(next);
  });

  it("applies a reducer to the latest filter", () => {
    const current = { ...EMPTY_FILTER, blocked: true };
    expect(
      resolveFilterChange(
        (latest) => ({
          ...latest,
          labelIds: ["l1"],
        }),
        current,
      ),
    ).toEqual({ ...current, labelIds: ["l1"] });
  });
});

function card(
  id: string,
  title: string,
  labelIds: string[],
  createdAt = NOW,
): Card {
  return {
    id,
    title,
    labelIds,
    createdAt,
    updatedAt: NOW,
  };
}

describe("isFilterActive", () => {
  it("is false for the empty filter", () => {
    expect(isFilterActive(EMPTY_FILTER)).toBe(false);
  });

  it("is true when any facet is set", () => {
    expect(isFilterActive({ ...EMPTY_FILTER, query: "  buy  " })).toBe(true);
    expect(isFilterActive({ ...EMPTY_FILTER, labelIds: ["a"] })).toBe(true);
    expect(isFilterActive({ ...EMPTY_FILTER, noLabel: true })).toBe(true);
    expect(isFilterActive({ ...EMPTY_FILTER, created: "7d" })).toBe(true);
  });

  it("is true when an exact day is set", () => {
    expect(isFilterActive({ ...EMPTY_FILTER, createdOn: "2025-06-15" })).toBe(
      true,
    );
  });

  it("is true when the due facet is set", () => {
    expect(isFilterActive({ ...EMPTY_FILTER, due: "overdue" })).toBe(true);
    expect(isFilterActive({ ...EMPTY_FILTER, due: "none" })).toBe(true);
    expect(isFilterActive({ ...EMPTY_FILTER, due: "any" })).toBe(false);
  });

  it("is true when the priorities facet is set", () => {
    expect(isFilterActive({ ...EMPTY_FILTER, priorities: [] })).toBe(false);
    expect(isFilterActive({ ...EMPTY_FILTER, priorities: ["low"] })).toBe(true);
  });
});

describe("activeFacetCount", () => {
  it("counts each independent facet", () => {
    expect(activeFacetCount(EMPTY_FILTER)).toBe(0);
    expect(activeFacetCount({ ...EMPTY_FILTER, query: "x" })).toBe(1);
    // The whole label picker counts as one facet.
    expect(
      activeFacetCount({
        ...EMPTY_FILTER,
        labelIds: ["a", "b"],
        noLabel: true,
      }),
    ).toBe(1);
    expect(
      activeFacetCount({
        ...EMPTY_FILTER,
        query: "x",
        labelIds: ["a"],
        created: "7d",
        createdOn: "2025-06-15",
        due: "soon",
        priorities: ["high", "highest"],
      }),
    ).toBe(6);
  });
});

describe("createdFromMs", () => {
  it("returns null for any", () => {
    expect(createdFromMs("any", NOW)).toBeNull();
  });

  it("returns local midnight for today", () => {
    const midnight = new Date(NOW).setHours(0, 0, 0, 0);
    expect(createdFromMs("today", NOW)).toBe(midnight);
  });

  it("returns rolling windows", () => {
    expect(createdFromMs("7d", NOW)).toBe(NOW - 7 * 86_400_000);
    expect(createdFromMs("30d", NOW)).toBe(NOW - 30 * 86_400_000);
  });
});

describe("createdDayRange", () => {
  it("returns the local-day range for a valid date", () => {
    expect(createdDayRange("2025-06-15")).toEqual([
      new Date(2025, 5, 15).getTime(),
      new Date(2025, 5, 15).getTime() + 86_400_000,
    ]);
  });

  it("returns null for an invalid date", () => {
    expect(createdDayRange("2025-13-40")).toBeNull();
    expect(createdDayRange("tomorrow")).toBeNull();
    expect(createdDayRange("2025-6-1")).toBeNull();
  });
});

describe("matchesCardFilter", () => {
  const c = card("c1", "Buy milk", ["a"]);

  it("matches an empty filter", () => {
    expect(matchesCardFilter(c, EMPTY_FILTER, NOW)).toBe(true);
  });

  it("matches the priorities facet against the effective priority", () => {
    // Unset = "medium" — selecting only "blocker" hides it, "medium" keeps it.
    expect(
      matchesCardFilter(
        c,
        { ...EMPTY_FILTER, priorities: ["blocker", "highest"] },
        NOW,
      ),
    ).toBe(false);
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, priorities: ["medium"] }, NOW),
    ).toBe(true);
    const urgent = {
      ...card("c2", "Fix outage", []),
      priority: "blocker" as const,
    };
    expect(
      matchesCardFilter(
        urgent,
        { ...EMPTY_FILTER, priorities: ["blocker", "low"] },
        NOW,
      ),
    ).toBe(true);
    expect(
      matchesCardFilter(urgent, { ...EMPTY_FILTER, priorities: ["low"] }, NOW),
    ).toBe(false);
  });

  it("matches the assignee facet (TASK-49)", () => {
    const assigned = { ...c, assigneeId: "u-alice" };
    // Selecting the assignee keeps the card; someone else's id hides it.
    expect(
      matchesCardFilter(
        assigned,
        { ...EMPTY_FILTER, assignees: ["u-alice", "u-boris"] },
        NOW,
      ),
    ).toBe(true);
    expect(
      matchesCardFilter(
        assigned,
        { ...EMPTY_FILTER, assignees: ["u-boris"] },
        NOW,
      ),
    ).toBe(false);
    // An unassigned card only survives through the "unassigned" option.
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, assignees: ["u-alice"] }, NOW),
    ).toBe(false);
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, unassigned: true }, NOW),
    ).toBe(true);
    expect(
      matchesCardFilter(
        assigned,
        { ...EMPTY_FILTER, assignees: ["u-alice"], unassigned: true },
        NOW,
      ),
    ).toBe(true);
    expect(
      matchesCardFilter(
        assigned,
        { ...EMPTY_FILTER, assignees: ["u-boris"], unassigned: true },
        NOW,
      ),
    ).toBe(false);
  });

  it("matches a case-insensitive query substring", () => {
    expect(matchesCardFilter(c, { ...EMPTY_FILTER, query: "MILK" }, NOW)).toBe(
      true,
    );
    expect(matchesCardFilter(c, { ...EMPTY_FILTER, query: "bread" }, NOW)).toBe(
      false,
    );
  });

  it("uses any-match semantics for labels", () => {
    const labeled = card("c2", "T", ["a", "b"]);
    const filter = { ...EMPTY_FILTER, labelIds: ["b", "z"] };
    expect(matchesCardFilter(labeled, filter, NOW)).toBe(true);
    expect(
      matchesCardFilter(labeled, { ...EMPTY_FILTER, labelIds: ["z"] }, NOW),
    ).toBe(false);
  });

  it("uses all-match semantics when labelMatch is all", () => {
    const both = card("c5", "T", ["a", "b"]);
    const one = card("c6", "T", ["a"]);
    const filter = {
      ...EMPTY_FILTER,
      labelIds: ["a", "b"],
      labelMatch: "all" as const,
    };
    expect(matchesCardFilter(both, filter, NOW)).toBe(true);
    expect(matchesCardFilter(one, filter, NOW)).toBe(false);
    // A single selected label behaves the same in both modes.
    expect(
      matchesCardFilter(
        one,
        { ...EMPTY_FILTER, labelIds: ["a"], labelMatch: "all" },
        NOW,
      ),
    ).toBe(true);
  });

  it("matches only unlabeled cards when noLabel is selected alone in ALL mode", () => {
    const filter = {
      ...EMPTY_FILTER,
      labelMatch: "all" as const,
      noLabel: true,
    };
    expect(matchesCardFilter(card("empty", "T", []), filter, NOW)).toBe(true);
    expect(matchesCardFilter(card("labeled", "T", ["a"]), filter, NOW)).toBe(
      false,
    );
  });

  it("keeps noLabel OR-ed with all-match labels", () => {
    const unlabeled = card("c7", "T", []);
    const one = card("c8", "T", ["a"]);
    const filter = {
      ...EMPTY_FILTER,
      labelIds: ["a", "b"],
      labelMatch: "all" as const,
      noLabel: true,
    };
    expect(matchesCardFilter(unlabeled, filter, NOW)).toBe(true);
    // noLabel is OR-ed with the label match: a card with only "a" neither
    // has all of a+b nor lacks labels, so it is excluded in ALL mode.
    expect(matchesCardFilter(one, filter, NOW)).toBe(false);
    const both = card("c10", "T", ["a", "b"]);
    expect(matchesCardFilter(both, filter, NOW)).toBe(true);
    const labeledOther = card("c9", "T", ["z"]);
    expect(matchesCardFilter(labeledOther, filter, NOW)).toBe(false);
  });

  it("handles noLabel combined with selected labels", () => {
    const unlabeled = card("c3", "T", []);
    // OR: no label OR any selected label.
    expect(
      matchesCardFilter(unlabeled, { ...EMPTY_FILTER, noLabel: true }, NOW),
    ).toBe(true);
    const labeled = card("c4", "T", ["a"]);
    expect(
      matchesCardFilter(
        labeled,
        { ...EMPTY_FILTER, noLabel: true, labelIds: ["a"] },
        NOW,
      ),
    ).toBe(true);
    expect(
      matchesCardFilter(
        labeled,
        { ...EMPTY_FILTER, noLabel: true, labelIds: ["z"] },
        NOW,
      ),
    ).toBe(false);
  });

  it("filters by creation window", () => {
    const old = card("c5", "T", [], NOW - 10 * 86_400_000);
    expect(
      matchesCardFilter(old, { ...EMPTY_FILTER, created: "7d" }, NOW),
    ).toBe(false);
    expect(
      matchesCardFilter(old, { ...EMPTY_FILTER, created: "30d" }, NOW),
    ).toBe(true);
  });

  it("filters by an exact creation day", () => {
    const onDay = card("c7", "T", [], new Date(2025, 5, 15, 10, 0).getTime());
    const nextDay = card("c8", "T", [], new Date(2025, 5, 16, 0, 0).getTime());
    const filter = { ...EMPTY_FILTER, createdOn: "2025-06-15" };
    expect(matchesCardFilter(onDay, filter, NOW)).toBe(true);
    expect(matchesCardFilter(nextDay, filter, NOW)).toBe(false);
  });

  it("an exact day overrides the relative window", () => {
    const today = card("c9", "T", [], NOW);
    const filter: CardFilter = {
      ...EMPTY_FILTER,
      created: "today",
      createdOn: "2020-01-01",
    };
    expect(matchesCardFilter(today, filter, NOW)).toBe(false);
  });

  it("an invalid exact day matches nothing but does not crash", () => {
    const c = card("c10", "T", []);
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, createdOn: "nope" }, NOW),
    ).toBe(false);
  });

  describe("due facet", () => {
    const HOUR = 86_400_000 / 24;
    const overdue = { ...card("d1", "T", []), dueDate: NOW - HOUR };
    const soon = { ...card("d2", "T", []), dueDate: NOW + 23 * HOUR };
    const atEdge = { ...card("d3", "T", []), dueDate: NOW + 24 * HOUR };
    const later = { ...card("d4", "T", []), dueDate: NOW + 5 * 86_400_000 };
    const noDue = card("d5", "T", []);

    it("overdue matches only past deadlines", () => {
      const filter = { ...EMPTY_FILTER, due: "overdue" } as CardFilter;
      expect(matchesCardFilter(overdue, filter, NOW)).toBe(true);
      expect(matchesCardFilter(soon, filter, NOW)).toBe(false);
      expect(matchesCardFilter(later, filter, NOW)).toBe(false);
      expect(matchesCardFilter(noDue, filter, NOW)).toBe(false);
    });

    it("soon matches deadlines within the next 24 hours (inclusive)", () => {
      const filter = { ...EMPTY_FILTER, due: "soon" } as CardFilter;
      expect(matchesCardFilter(soon, filter, NOW)).toBe(true);
      expect(matchesCardFilter(atEdge, filter, NOW)).toBe(true);
      expect(matchesCardFilter(overdue, filter, NOW)).toBe(false);
      expect(matchesCardFilter(later, filter, NOW)).toBe(false);
      expect(matchesCardFilter(noDue, filter, NOW)).toBe(false);
    });

    it("none matches only cards without a deadline", () => {
      const filter = { ...EMPTY_FILTER, due: "none" } as CardFilter;
      expect(matchesCardFilter(noDue, filter, NOW)).toBe(true);
      expect(matchesCardFilter(overdue, filter, NOW)).toBe(false);
      expect(matchesCardFilter(later, filter, NOW)).toBe(false);
    });

    it("any does not restrict the board", () => {
      const filter = { ...EMPTY_FILTER, due: "any" } as CardFilter;
      expect(matchesCardFilter(overdue, filter, NOW)).toBe(true);
      expect(matchesCardFilter(noDue, filter, NOW)).toBe(true);
    });

    it("combines with the query facet (AND)", () => {
      const named = { ...card("d6", "Pay rent", []), dueDate: NOW - HOUR };
      expect(
        matchesCardFilter(
          named,
          { ...EMPTY_FILTER, due: "overdue", query: "rent" },
          NOW,
        ),
      ).toBe(true);
      expect(
        matchesCardFilter(
          named,
          { ...EMPTY_FILTER, due: "overdue", query: "milk" },
          NOW,
        ),
      ).toBe(false);
    });
  });

  it("combines facets with AND", () => {
    const c = card("c6", "Buy milk", ["a"], NOW - 3 * 86_400_000);
    expect(
      matchesCardFilter(
        c,
        { ...EMPTY_FILTER, query: "milk", labelIds: ["a"], created: "30d" },
        NOW,
      ),
    ).toBe(true);
    expect(
      matchesCardFilter(
        c,
        { ...EMPTY_FILTER, query: "bread", labelIds: ["a"], created: "30d" },
        NOW,
      ),
    ).toBe(false);
  });
});

describe("filterCardIds", () => {
  const cards: Record<string, Card> = {
    c1: card("c1", "Buy milk", ["a"]),
    c2: card("c2", "Ship feature", ["a", "b"]),
    c3: card("c3", "Refactor", ["b"]),
    c4: card("c4", "Old task", ["b"], NOW - 20 * 86_400_000),
  };

  it("preserves column order and drops missing cards", () => {
    const columns = { col1: ["c3", "c1", "nope", "c2"], col2: ["c4"] };
    const result = filterCardIds(columns, cards, {
      ...EMPTY_FILTER,
      query: "buy",
    });
    expect(result).toEqual({ col1: ["c1"], col2: [] });
  });

  it("applies label any-match per column", () => {
    const columns = { col1: ["c1", "c3", "c2"], col2: ["c4"] };
    const result = filterCardIds(columns, cards, {
      ...EMPTY_FILTER,
      labelIds: ["a"],
    });
    expect(result).toEqual({ col1: ["c1", "c2"], col2: [] });
  });

  it("applies an exact creation day per column", () => {
    const onDay = card(
      "c5",
      "Day task",
      ["a"],
      new Date(2025, 5, 15, 8, 0).getTime(),
    );
    const offDay = card(
      "c6",
      "Off task",
      ["a"],
      new Date(2025, 5, 20, 8, 0).getTime(),
    );
    const columns = { col1: ["c6", "c5"] };
    const result = filterCardIds(
      columns,
      { c5: onDay, c6: offDay },
      { ...EMPTY_FILTER, createdOn: "2025-06-15" },
    );
    expect(result).toEqual({ col1: ["c5"] });
  });

  it("applies the due facet per column", () => {
    const overdue = { ...card("c7", "Late task", ["a"]), dueDate: NOW - 1 };
    const future = {
      ...card("c8", "Future task", ["a"]),
      dueDate: NOW + 5 * 86_400_000,
    };
    const columns = { col1: ["c7", "c8"] };
    const result = filterCardIds(
      columns,
      { c7: overdue, c8: future },
      { ...EMPTY_FILTER, due: "overdue" },
      NOW,
    );
    expect(result).toEqual({ col1: ["c7"] });
  });

  it("adds server-only comment matches without bypassing the other facets", () => {
    const columns = { col1: ["c1", "c3"] };
    const result = filterCardIds(
      columns,
      cards,
      { ...EMPTY_FILTER, query: "flaky" },
      NOW,
      [],
      new Set(["c3"]),
    );
    expect(result).toEqual({ col1: ["c3"] });

    // A comment hit still obeys a contradicting due facet.
    const due = filterCardIds(
      columns,
      { ...cards, c3: { ...cards.c3, dueDate: NOW + 5 * 86_400_000 } },
      { ...EMPTY_FILTER, query: "flaky", due: "overdue" },
      NOW,
      [],
      new Set(["c3"]),
    );
    expect(due).toEqual({ col1: [] });
  });
});

describe("query semantics (title + description + label names)", () => {
  const labels: Label[] = [
    { id: "a", name: "Design", color: "red" },
    { id: "b", name: "Backend", color: "blue" },
  ];
  const c = card("c1", "Buy milk", ["a"]);
  const withDesc = {
    ...card("c2", "Tidy up", []),
    description: "Under the sofa",
  };

  it("matches the card description", () => {
    expect(
      matchesCardFilter(
        withDesc,
        { ...EMPTY_FILTER, query: "sofa" },
        NOW,
        labels,
      ),
    ).toBe(true);
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, query: "sofa" }, NOW, labels),
    ).toBe(false);
  });

  it("matches label names, not just ids", () => {
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, query: "design" }, NOW, labels),
    ).toBe(true);
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, query: "backend" }, NOW, labels),
    ).toBe(false);
  });

  it("matches a checklist item (TASK-157, D11)", () => {
    const withChecklist: Card = {
      ...card("c3", "Release", []),
      checklists: [
        {
          id: "cl1",
          title: "DoD",
          items: [{ id: "i1", text: "run the widget migration", done: false }],
        },
      ],
    };
    expect(
      matchesCardFilter(
        withChecklist,
        { ...EMPTY_FILTER, query: "widget migration" },
        NOW,
        labels,
      ),
    ).toBe(true);
    expect(
      matchesCardFilter(
        withChecklist,
        { ...EMPTY_FILTER, query: "absent" },
        NOW,
        labels,
      ),
    ).toBe(false);
  });
});

describe("searchBoards", () => {
  const labels: Label[] = [{ id: "a", name: "Design", color: "red" }];
  const activeBoard: Board = {
    id: "b1",
    title: "Marketing",
    columns: [
      { id: "col1", title: "To do", cardIds: ["c1", "c2"], createdAt: NOW },
      { id: "col2", title: "Doing", cardIds: ["c3"], createdAt: NOW },
    ],
    cards: {
      c1: card("c1", "Landing redesign", ["a"]),
      c2: { ...card("c2", "Newsletter", []), description: "Q3 plan notes" },
      c3: card("c3", "Old card", []),
    },
    labels,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const archivedBoard: Board = {
    ...activeBoard,
    id: "b2",
    title: "Old Marketing board",
    archivedAt: NOW,
    columns: [{ id: "col1", title: "To do", cardIds: ["c4"], createdAt: NOW }],
    cards: { c4: card("c4", "Marketing retrospective", []) },
  };
  const boards = [archivedBoard, activeBoard];

  it("finds cards by title and reports the board and column", () => {
    const hits = searchBoards(boards, "retro");
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit.kind).toBe("card");
    if (hit.kind !== "card") return;
    expect(hit.card.id).toBe("c4");
    expect(hit.boardId).toBe("b2");
    expect(hit.columnTitle).toBe("To do");
    expect(hit.matchIn).toBe("title");
    expect(hit.boardArchived).toBe(true);
  });

  it("matches descriptions and labels with the right matchIn", () => {
    const hits = searchBoards([activeBoard], "q3 plan");
    expect(hits).toHaveLength(1);
    if (hits[0].kind !== "card") return;
    expect(hits[0].matchIn).toBe("description");

    const byLabel = searchBoards([activeBoard], "design");
    expect(
      byLabel.map((h) => (h.kind === "card" ? h.card.id : h.boardId)),
    ).toContain("c1");
  });

  it("finds archived cards even though they are off every column", () => {
    const board: Board = {
      ...activeBoard,
      columns: [
        { id: "col1", title: "To do", cardIds: ["c1", "c2"], createdAt: NOW },
        // c3 was archived — it is gone from its column's cardIds.
        { id: "col2", title: "Doing", cardIds: [], createdAt: NOW },
      ],
      cards: {
        ...activeBoard.cards,
        c3: { ...card("c3", "Old card", []), archivedAt: NOW },
      },
    };
    const hits = searchBoards([board], "old card");
    expect(hits).toHaveLength(1);
    if (hits[0].kind !== "card") return;
    expect(hits[0].cardArchived).toBe(true);
    expect(hits[0].boardArchived).toBe(false);
    expect(hits[0].columnTitle).toBeUndefined();
  });

  it("dedupes an archived card left in a legacy column", () => {
    const board: Board = {
      ...activeBoard,
      columns: [
        // Legacy exports can leave the archived card in its column.
        { id: "col1", title: "To do", cardIds: ["c1", "c3"], createdAt: NOW },
      ],
      cards: {
        ...activeBoard.cards,
        c3: { ...card("c3", "Old card", []), archivedAt: NOW },
      },
    };

    const hits = searchBoards([board], "old card");

    expect(hits).toHaveLength(1);
    if (hits[0].kind !== "card") return;
    expect(hits[0].card.id).toBe("c3");
    expect(hits[0].cardArchived).toBe(true);
    expect(hits[0].columnTitle).toBeUndefined();
  });

  it("ranks active boards before archived ones", () => {
    const hits = searchBoards(boards, "marketing");
    // Board-title hits: active "Marketing" before archived "Old Marketing board".
    const boardHits = hits
      .filter((h) => h.kind === "board")
      .map((h) => (h.kind === "board" ? h.boardId : ""));
    expect(boardHits).toEqual(["b1", "b2"]);
  });

  it("appends board-title matches after card hits and finds board titles", () => {
    const hits = searchBoards([activeBoard], "newsletter");
    expect(hits).toHaveLength(1);
    expect(hits[0].kind).toBe("card");

    const boardHits = searchBoards(boards, "old marketing board");
    expect(
      boardHits.some((h) => h.kind === "board" && h.boardId === "b2"),
    ).toBe(true);
  });

  it("finds a card by a checklist item and reports the matching text (TASK-157, D11)", () => {
    const board: Board = {
      ...activeBoard,
      columns: [
        { id: "col1", title: "To do", cardIds: ["c5"], createdAt: NOW },
      ],
      cards: {
        c5: {
          ...card("c5", "Release", []),
          checklists: [
            {
              id: "cl1",
              title: "DoD",
              items: [
                { id: "i1", text: "run the widget migration", done: false },
              ],
            },
          ],
        },
      },
    };
    const hits = searchBoards([board], "widget migration");
    expect(hits).toHaveLength(1);
    if (hits[0].kind !== "card") return;
    expect(hits[0].matchIn).toBe("checklist");
    expect(hits[0].matchText).toBe("run the widget migration");
  });

  it("returns nothing for an empty query", () => {
    expect(searchBoards(boards, "  ")).toEqual([]);
  });
});

describe("server search merging (TASK-177.13)", () => {
  const board: Board = {
    id: "b1",
    title: "Alpha",
    columns: [
      { id: "col1", title: "To do", cardIds: ["c1", "c2"], createdAt: NOW },
    ],
    cards: {
      c1: card("c1", "Landing redesign", []),
      c2: card("c2", "Newsletter", []),
    },
    labels: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
  const commentMatch = (
    cardId: string,
    text = "comment",
    commentId = "cm-1",
  ): WorkspaceCommentSearchMatch => ({
    boardId: "b1",
    boardTitle: "Alpha",
    cardId,
    cardTitle: "Newsletter",
    matchIn: "comment",
    text,
    commentId,
  });
  const attachmentMatch = (
    cardId: string,
    text = "file.pdf",
    attachmentId = "at-1",
    boardId = "b1",
  ): WorkspaceAttachmentSearchMatch => ({
    boardId,
    boardTitle: "Alpha",
    cardId,
    cardTitle: "Newsletter",
    matchIn: "attachment",
    text,
    attachmentId,
  });

  it("appends comment and attachment hits with their row ids", () => {
    const local = searchBoards([board], "design");
    const hits = mergeWorkspaceSearchHits(
      local,
      [board],
      [
        commentMatch("c2", "the flaky deploy", "cm-1"),
        attachmentMatch("c2", "flaky.log", "at-1"),
      ],
    );

    expect(hits).toHaveLength(2);
    const hit = hits[1];
    expect(hit.kind).toBe("card");
    if (hit.kind !== "card") throw new Error("expected a card hit");
    expect(hit.matchIn).toBe("comment");
    expect(hit.matchText).toBe("the flaky deploy");
    expect(hit.commentId).toBe("cm-1");
    expect(hit.columnTitle).toBe("To do");
    expect(searchHitBadge(hit)).toBe("comment");
    expect(searchHitBadge(hits[0])).toBe("card");
  });

  it("keeps one row per card, local hits first, and skips unloaded boards", () => {
    const local = searchBoards([board], "newsletter");
    const hits = mergeWorkspaceSearchHits(
      local,
      [board],
      [
        commentMatch("c2"),
        attachmentMatch("c2"),
        attachmentMatch("c9", "other.pdf", "at-2", "missing"),
      ],
    );

    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit.kind).toBe("card");
    if (hit.kind !== "card") throw new Error("expected a card hit");
    expect(hit.matchIn).toBe("title");
    expect(hit.commentId).toBeUndefined();
  });

  it("ranks an exact key above earlier title matches without interpreting missing zeroes", () => {
    const keyed: Board = {
      ...board,
      cards: {
        ...board.cards,
        c1: { ...board.cards.c1!, title: "Work related to JC-007" },
        c2: { ...board.cards.c2!, issueKey: "JC-007" },
      },
    };
    const hits = mergeWorkspaceSearchHits(
      searchBoards([keyed], "jc-007"),
      [keyed],
      [],
    );
    expect(
      hits.map((hit) => (hit.kind === "card" ? hit.card.id : hit.boardId)),
    ).toEqual(["c2", "c1"]);
    expect(searchBoards([keyed], "JC-7")).toEqual([]);
  });

  it("uses the server issue key even when the loaded summary is stale", () => {
    const stale: Board = {
      ...board,
      cards: {
        ...board.cards,
        c1: { ...board.cards.c1!, issueKey: undefined },
      },
    };
    const hits = mergeWorkspaceSearchHits(
      [],
      [stale],
      [
        {
          boardId: "b1",
          boardTitle: "Alpha",
          cardId: "c1",
          cardTitle: "Design home",
          matchIn: "issueKey",
          issueKey: "JC-007",
          columnId: "col-1",
          columnTitle: "To do",
          cardArchived: false,
          boardArchived: false,
        },
      ],
    );
    const hit = hits[0];
    expect(hit.kind).toBe("card");
    if (hit.kind !== "card") throw new Error("expected a card hit");
    expect(hit.card.issueKey).toBe("JC-007");
  });

  it("keeps an active server hit above an archived local hit", () => {
    const active: Board = {
      ...board,
      id: "active",
      title: "Active board",
      columns: [
        { id: "col-a", title: "Todo", cardIds: ["c-server"], createdAt: NOW },
      ],
      cards: { "c-server": card("c-server", "Server target", []) },
    };
    const archived: Board = {
      ...board,
      id: "archived",
      title: "Archived board",
      archivedAt: NOW,
      columns: [
        { id: "col-z", title: "Todo", cardIds: ["c-local"], createdAt: NOW },
      ],
      cards: { "c-local": card("c-local", "Needle archived", []) },
    };
    const local = searchBoards([active, archived], "needle");
    const hits = mergeWorkspaceSearchHits(
      local,
      [active, archived],
      [
        {
          boardId: "active",
          boardTitle: "Active board",
          cardId: "c-server",
          cardTitle: "Server target",
          matchIn: "comment",
          text: "needle in a comment",
          commentId: "cm-active",
        },
      ],
    );
    const cards = hits.filter((hit) => hit.kind === "card");
    expect(cards.map((hit) => hit.card.id)).toEqual(["c-server", "c-local"]);
  });

  it("groups new match kinds before capping each section", () => {
    const hits = [
      ...mergeWorkspaceSearchHits(
        [],
        [board],
        [commentMatch("c1"), attachmentMatch("c2")],
      ),
      {
        kind: "board" as const,
        boardId: "b2",
        boardTitle: "Alpha archive",
        boardArchived: true,
      },
    ];
    const groups = groupSearchHits(hits, 1);
    expect(groups.cards).toHaveLength(1);
    expect(groups.totalCards).toBe(2);
    expect(groups.boards).toHaveLength(1);
    expect(groups.totalBoards).toBe(1);
    expect(groups.capped).toBe(true);
  });
});

describe("groupSearchHits (TASK-177.10)", () => {
  const ids = Array.from({ length: 21 }, (_, index) => `widget-${index}`);
  const baseBoard: Board = {
    id: "base",
    title: "Marketing",
    columns: [{ id: "col1", title: "To do", cardIds: ["c1"], createdAt: NOW }],
    cards: { c1: card("c1", "Landing redesign", ["a"]) },
    labels: [{ id: "a", name: "Design", color: "red" }],
    createdAt: NOW,
    updatedAt: NOW,
  };
  const widgetBoard: Board = {
    ...baseBoard,
    id: "widget-board",
    title: "Widget",
    columns: [{ id: "col", title: "To do", cardIds: ids, createdAt: NOW }],
    cards: Object.fromEntries(
      ids.map((id, index) => [id, card(id, `Widget ${index}`, [])]),
    ),
    labels: [],
  };

  it("caps cards and boards separately so a board hit survives", () => {
    const groups = groupSearchHits(searchBoards([widgetBoard], "widget"), 20);

    // 21 card hits are capped, but the board-title hit stays in its group.
    expect(groups.totalCards).toBe(21);
    expect(groups.totalBoards).toBe(1);
    expect(groups.cards.map((hit) => hit.card.id)).toEqual(ids.slice(0, 20));
    expect(groups.boards.map((hit) => hit.boardId)).toEqual(["widget-board"]);
    expect(groups.capped).toBe(true);
  });

  it("returns both groups intact with showAll", () => {
    const groups = groupSearchHits(searchBoards([widgetBoard], "widget"), 20, {
      showAll: true,
    });

    expect(groups.cards).toHaveLength(21);
    expect(groups.boards).toHaveLength(1);
    expect(groups.capped).toBe(true);
  });

  it("bounds the expanded list at the secondary cap", () => {
    const manyIds = Array.from({ length: 250 }, (_, index) => `many-${index}`);
    const manyBoard: Board = {
      ...widgetBoard,
      columns: [
        { id: "col", title: "To do", cardIds: manyIds, createdAt: NOW },
      ],
      cards: Object.fromEntries(
        manyIds.map((id, index) => [id, card(id, `Widget ${index}`, [])]),
      ),
    };

    const groups = groupSearchHits(searchBoards([manyBoard], "widget"), 20, {
      showAll: true,
      expandedCap: 200,
    });

    expect(groups.totalCards).toBe(250);
    expect(groups.cards).toHaveLength(200);
    expect(groups.capped).toBe(true);
  });

  it("does not flag a cap when every group fits", () => {
    const groups = groupSearchHits(searchBoards([baseBoard], "design"), 20);

    expect(groups.cards).toHaveLength(1);
    expect(groups.boards).toHaveLength(0);
    expect(groups.totalCards).toBe(1);
    expect(groups.totalBoards).toBe(0);
    expect(groups.capped).toBe(false);
  });
});

describe("splitHighlight", () => {
  it("splits text around case-insensitive matches", () => {
    expect(splitHighlight("Buy Milk now", "milk")).toEqual([
      "Buy ",
      { match: true, text: "Milk" },
      " now",
    ]);
  });

  it("handles no-match and empty query", () => {
    expect(splitHighlight("abc", "zzz")).toEqual(["abc"]);
    expect(splitHighlight("abc", "  ")).toEqual(["abc"]);
  });

  it("supports multiple matches", () => {
    expect(splitHighlight("aaa", "a")).toEqual([
      { match: true, text: "a" },
      { match: true, text: "a" },
      { match: true, text: "a" },
    ]);
  });
});

describe("descriptionSnippet", () => {
  const text =
    "This is a long description about the Q3 marketing plan for the team";

  it("returns null when there is no match", () => {
    expect(descriptionSnippet(text, "zzz")).toBeNull();
  });

  it("centers the snippet around the first match", () => {
    const snippet = descriptionSnippet(text, "Q3", 15);
    expect(snippet).not.toBeNull();
    const joined = snippet!
      .map((s) => (typeof s === "string" ? s : s.text))
      .join("");
    expect(joined.startsWith("…")).toBe(true);
    expect(joined).toContain("Q3");
    expect(joined.length).toBeLessThan(text.length);
  });

  it("keeps the exact matched casing", () => {
    const snippet = descriptionSnippet(text, "MARKETING", 15);
    const match = snippet!.find((s) => typeof s !== "string") as {
      match: true;
      text: string;
    };
    expect(match.text).toBe("marketing");
  });
});

describe("card link facets (TASK-46)", () => {
  const NOW = Date.now();
  const linked = { blocked: true, linked: true };
  const plain = { blocked: false, linked: false };

  it("blocked and hasLinks gate on the precomputed link facts", () => {
    const c = card("c-1", "T", []);
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, blocked: true }, NOW, [], linked),
    ).toBe(true);
    expect(
      matchesCardFilter(c, { ...EMPTY_FILTER, blocked: true }, NOW, [], plain),
    ).toBe(false);
    expect(
      matchesCardFilter(
        c,
        { ...EMPTY_FILTER, hasLinks: true },
        NOW,
        [],
        linked,
      ),
    ).toBe(true);
    // Without facts (facet caller forgot to build them) nothing matches.
    expect(matchesCardFilter(c, { ...EMPTY_FILTER, hasLinks: true }, NOW)).toBe(
      false,
    );
  });

  it("filterCardIds builds the facts from the board itself", () => {
    const cards: Record<string, Card> = {
      "c-1": {
        ...card("c-1", "Blocked card", []),
        links: [{ id: "lk", type: "blocks", targetCardId: "c-2" }],
      },
      "c-2": card("c-2", "Target", []),
      "c-3": card("c-3", "Lonely", []),
    };
    const columns = { todo: ["c-1", "c-2", "c-3"], done: [] };
    expect(
      filterCardIds(columns, cards, { ...EMPTY_FILTER, blocked: true }, NOW),
    ).toEqual({ todo: ["c-2"], done: [] });
    expect(
      filterCardIds(columns, cards, { ...EMPTY_FILTER, hasLinks: true }, NOW),
    ).toEqual({ todo: ["c-1", "c-2"], done: [] });

    // The last column is the fallback Done: a blocker there is not active.
    expect(
      filterCardIds(
        { todo: ["c-2"], done: ["c-1"] },
        cards,
        { ...EMPTY_FILTER, blocked: true },
        NOW,
      ),
    ).toEqual({ todo: [], done: [] });
  });

  it("counts each link facet in isFilterActive/activeFacetCount", () => {
    const f = { ...EMPTY_FILTER, blocked: true };
    expect(isFilterActive(f)).toBe(true);
    expect(activeFacetCount(f)).toBe(1);
    expect(activeFacetCount({ ...f, hasLinks: true })).toBe(2);
  });
});

describe("filter URL state", () => {
  it("omits the language handoff while keeping the card and other params", () => {
    const base = new URLSearchParams("?card=c-1&lng=ru&keep=1");
    const filter = { ...EMPTY_FILTER, query: "release" };

    expect(writeFilterParams(filter, base).toString()).toBe(
      "card=c-1&keep=1&f.q=release",
    );
  });

  it("round-trips every facet and keeps unrelated params", () => {
    const filter: CardFilter = {
      ...EMPTY_FILTER,
      query: " release ",
      due: "overdue",
      labelIds: ["l-1", "l-2"],
      labelMatch: "all",
      noLabel: true,
      created: "7d",
      priorities: ["high", "low"],
      assignees: ["u-1"],
      unassigned: true,
      blocked: true,
      hasLinks: true,
    };

    const params = writeFilterParams(filter, new URLSearchParams("card=c-1"));

    expect(params.get("card")).toBe("c-1");
    expect(params.get("f.q")).toBe(" release ");
    expect(readFilterParams(params)).toEqual(filter);
  });

  it("round-trips an exact creation day", () => {
    const filter: CardFilter = {
      ...EMPTY_FILTER,
      createdOn: "2026-11-09",
    };
    expect(readFilterParams(writeFilterParams(filter))).toEqual(filter);
  });

  it("drops inactive facets and ignores invalid URL values", () => {
    const params = new URLSearchParams(
      "card=c-1&f.q=&f.due=whenever&f.priority=urgent,low&f.labels=,&f.createdOn=2026-13-40&f.labelMatch=some",
    );

    expect(readFilterParams(params)).toEqual({
      ...EMPTY_FILTER,
      priorities: ["low"],
    });

    const cleaned = writeFilterParams(EMPTY_FILTER, params);
    expect(cleaned.get("card")).toBe("c-1");
    expect(cleaned.toString()).toBe("card=c-1");
  });
});

describe("epic filtering", () => {
  const cards = {
    a: { ...card("a", "Declined transaction", []), epicId: "e1" },
    b: { ...card("b", "Check ledger", []), epicId: "e2" },
    c: { ...card("c", "Other work", []), epicId: "deleted" },
    d: card("d", "Unassigned", []),
  };
  const columns = { todo: Object.keys(cards) };
  const epicTitleByCard = indexEpicTitlesByCard(cards, [
    {
      id: "e1",
      title: "Checkout reliability",
      status: "active",
      color: "rose",
      position: 0,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "e2",
      title: "Accounting",
      status: "completed",
      color: "rose",
      position: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ]);

  it("round-trips all parameters and drops duplicate and unknown ids", () => {
    const selected = {
      ...EMPTY_FILTER,
      epicIds: ["e1", "e2"],
      hasEpic: true,
      noEpic: true,
    };
    const params = writeFilterParams(
      selected,
      new URLSearchParams("card=a&f.epic=old"),
    );
    expect(params.get("card")).toBe("a");
    expect(params.get("f.epic")).toBe("e1,e2");
    expect(params.get("f.hasEpic")).toBe("1");
    expect(params.get("f.noEpic")).toBe("1");
    expect(readFilterParams(params)).toEqual(selected);
    params.set("f.epic", "e1,unknown,e1,e2,,");
    expect(readFilterParams(params, new Set(["e1", "e2"]))).toEqual(selected);
    expect(writeFilterParams(EMPTY_FILTER, params).toString()).toBe("card=a");
    expect(activeFacetCount(selected)).toBe(1);
    expect(isFilterActive(selected)).toBe(true);
  });

  it.each([
    [{ epicIds: ["e1", "e2"] }, ["a", "b"]],
    [{ epicIds: ["e1"], noEpic: true }, ["a", "c", "d"]],
    [{ hasEpic: true }, ["a", "b"]],
    [{ noEpic: true }, ["c", "d"]],
    [{ query: "CHECKout" }, ["a"]],
    [{ query: "checkout", epicIds: ["e2"] }, []],
  ] satisfies Array<[Partial<CardFilter>, string[]]>)(
    "matches %j",
    (filter, expected) => {
      expect(
        filterCardIds(
          columns,
          cards,
          { ...EMPTY_FILTER, ...filter },
          NOW,
          [],
          undefined,
          epicTitleByCard,
        ),
      ).toEqual({ todo: expected });
    },
  );

  it("still restricts server text matches by epic membership", () => {
    expect(
      filterCardIds(
        columns,
        cards,
        { ...EMPTY_FILTER, query: "attachment", epicIds: ["e1"] },
        NOW,
        [],
        new Set(["a", "b"]),
        epicTitleByCard,
      ),
    ).toEqual({ todo: ["a"] });
  });
});

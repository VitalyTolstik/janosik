import { describe, expect, it, vi } from "vitest";

import { mergeNewestActivity, readActivityWindow } from "./card-activity-count";

describe("readActivityWindow", () => {
  it("uses fresh cursors until the visible window is rebuilt without duplicates", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        items: [{ id: "new" }, { id: "same" }],
        nextCursor: "fresh",
      })
      .mockResolvedValueOnce({
        items: [{ id: "same" }, { id: "old" }],
        nextCursor: "next",
      });
    expect(await readActivityWindow(3, read, () => true)).toEqual({
      items: [{ id: "new" }, { id: "same" }, { id: "old" }],
      nextCursor: "next",
    });
    expect(read.mock.calls).toEqual([[undefined], ["fresh"]]);
  });

  it("discards a refresh that would keep a repeated cursor", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ items: [{ id: "first" }], nextCursor: "same" })
      .mockResolvedValueOnce({ items: [{ id: "second" }], nextCursor: "same" });
    expect(await readActivityWindow(2, read, () => true)).toBeUndefined();
  });
});

describe("mergeNewestActivity", () => {
  it.each(["known", "unknown"])(
    "keeps the known total when the refresh omits it and the boundary is %s",
    (boundary) => {
      const current = {
        items: [{ id: "known" }],
        nextCursor: "current-cursor",
        total: 65,
      };
      const newest = {
        items: [{ id: boundary }],
        nextCursor: "newest-cursor",
      };

      expect(mergeNewestActivity(current, newest).total).toBe(65);
      expect(mergeNewestActivity(current, { ...newest, total: 66 }).total).toBe(
        66,
      );
    },
  );
});

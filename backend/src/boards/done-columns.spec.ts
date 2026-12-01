import { doneColumnIdsFor } from "./done-columns";

const columns = [{ id: "todo" }, { id: "review" }, { id: "done" }];

describe("doneColumnIdsFor", () => {
  it("uses the configured ids that still name a live column", () => {
    expect(
      doneColumnIdsFor({
        workflow: {
          schemaVersion: 1,
          enabled: false,
          doneColumnIds: ["review", "missing"],
          transitions: [],
        },
        columns,
      }),
    ).toEqual(["review"]);
  });

  it("falls back to the last column when the setting is absent", () => {
    expect(doneColumnIdsFor({ workflow: null, columns })).toEqual(["done"]);
    expect(doneColumnIdsFor({ workflow: undefined, columns })).toEqual([
      "done",
    ]);
    expect(doneColumnIdsFor({ workflow: null, columns: [] })).toEqual([]);
  });

  it("falls back to the last column for an unreadable stored workflow", () => {
    expect(
      doneColumnIdsFor({
        workflow: { schemaVersion: 999, enabled: true },
        columns,
      }),
    ).toEqual(["done"]);
  });
});

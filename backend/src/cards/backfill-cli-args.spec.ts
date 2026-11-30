import { parseBackfillArgs } from "./backfill-cli-args";

describe("backfill CLI arguments", () => {
  it("accepts both --name value and --name=value", () => {
    expect(parseBackfillArgs(["--batch", "500", "--board", "b-1"])).toEqual({
      batchSize: 500,
      dryRun: false,
      boardId: "b-1",
    });
    expect(
      parseBackfillArgs(["--batch=250", "--limit=7", "--dry-run"]),
    ).toEqual({
      batchSize: 250,
      dryRun: true,
      limit: 7,
    });
  });

  it("rejects a missing value instead of silently using all boards", () => {
    expect(() => parseBackfillArgs(["--board"])).toThrow(
      "--board requires a value",
    );
    expect(() => parseBackfillArgs(["--board", "--dry-run"])).toThrow(
      "--board requires a value",
    );
    expect(() => parseBackfillArgs(["--batch=0"])).toThrow(
      "--batch must be a positive integer",
    );
    expect(() => parseBackfillArgs(["--unknown"])).toThrow(
      "Unknown option: --unknown",
    );
  });
});

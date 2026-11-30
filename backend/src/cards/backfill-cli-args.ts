/**
 * Argument parser for the `backfill-card-keys` CLI.
 *
 * Supports both `--name value` and `--name=value`; a missing value is an
 * error instead of silently falling back to "all boards".
 */
export interface BackfillCliArgs {
  batchSize?: number;
  dryRun: boolean;
  boardId?: string;
  limit?: number;
}

const VALUE_OPTIONS = new Set(["batch", "board", "limit"]);

export function parseBackfillArgs(argv: readonly string[]): BackfillCliArgs {
  const result: BackfillCliArgs = { dryRun: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--dry-run") {
      result.dryRun = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const [rawName, inline] = arg.slice(2).split("=", 2);
    const name = rawName!;
    if (!VALUE_OPTIONS.has(name)) {
      throw new Error(`Unknown option: --${name}`);
    }
    let value = inline;
    if (value === undefined) {
      value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`--${name} requires a value`);
      }
      index += 1;
    }
    if (value === "") throw new Error(`--${name} requires a value`);
    if (name === "board") {
      result.boardId = value;
      continue;
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new Error(`--${name} must be a positive integer`);
    }
    if (name === "batch") result.batchSize = number;
    else result.limit = number;
  }

  return result;
}

import type { BoardReadSummaryDto } from "@janosik/shared";

/** The native writer increments the command version independently of comments. */
export function desktopBoardVersion(summary: BoardReadSummaryDto): number {
  return "boardVersion" in summary &&
    typeof summary.boardVersion === "number" &&
    Number.isSafeInteger(summary.boardVersion) &&
    summary.boardVersion >= 0
    ? summary.boardVersion
    : summary.aggregateRevision;
}

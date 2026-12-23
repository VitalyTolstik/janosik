import type { Board, BoardReadSummaryDto } from "@janosik/shared";

/** The native writer increments the command version independently of comments. */
export function desktopBoardVersion(summary: BoardReadSummaryDto): number {
  return "boardVersion" in summary &&
    typeof summary.boardVersion === "number" &&
    Number.isSafeInteger(summary.boardVersion) &&
    summary.boardVersion >= 0
    ? summary.boardVersion
    : summary.aggregateRevision;
}

/** Never infer an archive stamp from the command cursor or card count. */
export function archiveStamp(summary: BoardReadSummaryDto): string | undefined {
  return "archiveRevision" in summary &&
    typeof summary.archiveRevision === "string" &&
    /^\d+$/.test(summary.archiveRevision)
    ? summary.archiveRevision
    : undefined;
}

/**
 * An unseen writer invalidates cached card bodies. Keep only the archive
 * when SQLite certifies it was untouched and every archived row is present.
 */
export function cachedArchive(
  previous: Board | undefined,
  stamp: string | undefined,
  summary: BoardReadSummaryDto,
): Board | undefined {
  if (
    !previous ||
    stamp === undefined ||
    stamp !== archiveStamp(summary) ||
    previous.archivedCardIds?.length !== summary.archivedCardIds.length
  )
    return undefined;
  const cards: Board["cards"] = {};
  for (const [index, id] of summary.archivedCardIds.entries()) {
    const card = previous.cards[id];
    if (
      previous.archivedCardIds[index] !== id ||
      card?.archivedAt === undefined
    )
      return undefined;
    cards[id] = card;
  }
  return { ...previous, cards };
}

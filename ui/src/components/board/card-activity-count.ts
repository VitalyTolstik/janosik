export const CARD_ACTIVITY_PAGE_SIZE = 50;

export interface ActivityPage<T> {
  items: T[];
  nextCursor: string | null;
  /** An exact total, when the response includes one. */
  total?: number;
}

/**
 * Without a live stream edits and deletions can affect any loaded page.
 * Walk fresh cursors up to the visible window and replace it atomically.
 * Keep the previous window if a later read supersedes this one.
 */
export async function readActivityWindow<T extends { id: string }>(
  loaded: number,
  read: (cursor?: string) => Promise<ActivityPage<T>>,
  current: () => boolean,
  keyOf: (row: T) => string = (row) => row.id,
): Promise<ActivityPage<T> | undefined> {
  const rows = new Map<string, T>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await read(cursor);
    if (!current()) return undefined;
    const previous = rows.size;
    for (const row of page.items) rows.set(keyOf(row), row);
    if (
      page.nextCursor !== null &&
      (rows.size === previous || seen.has(page.nextCursor))
    )
      return undefined;
    if (page.nextCursor === null || rows.size >= loaded) {
      return { ...page, items: [...rows.values()] };
    }
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export function mergeNewestActivity<T extends { id: string }>(
  current: ActivityPage<T>,
  newest: ActivityPage<T>,
  isPending?: (row: T) => boolean,
  keyOf: (row: T) => string = (row) => row.id,
): ActivityPage<T> {
  const known = new Set(current.items.map(keyOf));
  const boundary = newest.items.at(-1);
  const total = newest.total ?? current.total;
  const hasPartialPage =
    current.nextCursor !== null || newest.nextCursor !== null;
  if (hasPartialPage && (!boundary || !known.has(keyOf(boundary)))) {
    // A burst can leave a gap, and a delete can bring an older row into this page.
    return {
      ...newest,
      items: [
        ...(isPending ? current.items.filter(isPending) : []),
        ...newest.items,
      ],
      total,
    };
  }
  const fresh = newest.items.filter((row) => !known.has(keyOf(row)));
  return {
    items: fresh.length > 0 ? [...fresh, ...current.items] : current.items,
    nextCursor: newest.nextCursor === null ? null : current.nextCursor,
    total,
  };
}

export function appendOlderActivity<T extends { id: string }>(
  current: ActivityPage<T>,
  older: ActivityPage<T>,
  cursor: string,
  keyOf: (row: T) => string = (row) => row.id,
): ActivityPage<T> {
  if (current.nextCursor !== cursor) return current;
  const known = new Set(current.items.map(keyOf));
  return {
    items: [
      ...current.items,
      ...older.items.filter((row) => !known.has(keyOf(row))),
    ],
    nextCursor: older.nextCursor,
    total: older.total ?? current.total,
  };
}

export interface ActivityCount {
  visible: number;
  /** For History, the number of feed events before folding. */
  loaded: number;
  truncated: boolean;
  total?: number;
}

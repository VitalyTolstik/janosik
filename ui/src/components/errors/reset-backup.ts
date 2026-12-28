import {
  BOARD_STORAGE_KEY,
  MAX_IMPORT_BYTES,
  parseExport,
  serializeExport,
  type BoardExportFile,
} from "@janosik/shared";

const APP_KEY_PREFIXES = ["janosik-", "vortex-"];

export type AppStorageSnapshot = [key: string, value: string][];

export function readAppStorage(): AppStorageSnapshot | null {
  try {
    return Object.keys(localStorage)
      .filter((key) =>
        APP_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)),
      )
      .sort()
      .map((key) => {
        const value = localStorage.getItem(key);
        if (value === null) throw new Error("Local data changed during read");
        return [key, value];
      });
  } catch {
    return null;
  }
}

export function sameAppStorage(
  current: AppStorageSnapshot,
  expected: AppStorageSnapshot,
): boolean {
  return (
    current.length === expected.length &&
    current.every(([key, value], index) => {
      const [expectedKey, expectedValue] = expected[index]!;
      return key === expectedKey && value === expectedValue;
    })
  );
}

export function makeResetBackup(snapshot: AppStorageSnapshot) {
  // Keep the exact contents of every key the reset will erase, including
  // legacy or quarantined data. The data menu can import the board envelope.
  const browserStorage = Object.fromEntries(snapshot);
  const rawBoards =
    browserStorage[BOARD_STORAGE_KEY] ?? browserStorage["vortex-boards"];
  if (rawBoards !== undefined) {
    try {
      const boards: unknown = JSON.parse(rawBoards);
      if (Array.isArray(boards)) {
        const exported = serializeExport(boards);
        parseExport(exported);
        const envelope = JSON.parse(exported) as BoardExportFile;
        const payload = JSON.stringify({ ...envelope, browserStorage });
        const bytes = new Blob([payload]).size;
        if (bytes <= MAX_IMPORT_BYTES)
          return { payload, bytes, importable: true };
      }
    } catch {
      // The exact original value remains recoverable from the raw copy below.
    }
  }

  const payload = JSON.stringify({ browserStorage });
  return { payload, bytes: new Blob([payload]).size, importable: false };
}

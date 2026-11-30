/**
 * Human-readable card issue keys (JC-001).
 *
 * The key is a *display handle*, not an identifier: `Card.id` stays the
 * UUID/cuid primary key and every URL keeps using it. The board owns a
 * reserved prefix (`BoardCardKeyNamespace`), and the counter is allocated on
 * the server inside the board write transaction.
 *
 * This module is deliberately pure and dependency-free: the backend uses it
 * to normalise board titles and format keys, the UI uses the same helpers for
 * local search/preview formatting, and the MCP server renders the same shape.
 */

/** Prefix used when a title has no usable ASCII letters. */
export const CARD_KEY_PREFIX_FALLBACK = "BRD";

/** Longest stored prefix (letters only; a collision suffix is included). */
export const CARD_KEY_PREFIX_MAX_LENGTH = 8;

/** Numbers are zero-padded to at least this width (`001` … `999`, then `1000`). */
export const CARD_KEY_NUMBER_DIGITS = 3;

/**
 * One fixed Cyrillic → Latin transliteration table. It is intentionally not
 * locale-aware: the generated prefix must not change with the UI language or
 * the server locale. Multi-character rows are applied as a single unit.
 */
const CYRILLIC_TRANSLITERATION: ReadonlyArray<readonly [string, string]> = [
  ["Щ", "Shch"],
  ["щ", "shch"],
  ["Ж", "Zh"],
  ["ж", "zh"],
  ["Х", "Kh"],
  ["х", "kh"],
  ["Ц", "Ts"],
  ["ц", "ts"],
  ["Ч", "Ch"],
  ["ч", "ch"],
  ["Ш", "Sh"],
  ["ш", "sh"],
  ["Ю", "Yu"],
  ["ю", "yu"],
  ["Я", "Ya"],
  ["я", "ya"],
  ["Ё", "E"],
  ["ё", "e"],
  ["Ъ", ""],
  ["ъ", ""],
  ["Ь", ""],
  ["ь", ""],
  ["Ы", "Y"],
  ["ы", "y"],
  ["Э", "E"],
  ["э", "e"],
  ["А", "A"],
  ["а", "a"],
  ["Б", "B"],
  ["б", "b"],
  ["В", "V"],
  ["в", "v"],
  ["Г", "G"],
  ["г", "g"],
  ["Д", "D"],
  ["д", "d"],
  ["Е", "E"],
  ["е", "e"],
  ["З", "Z"],
  ["з", "z"],
  ["И", "I"],
  ["и", "i"],
  ["Й", "I"],
  ["й", "i"],
  ["К", "K"],
  ["к", "k"],
  ["Л", "L"],
  ["л", "l"],
  ["М", "M"],
  ["м", "m"],
  ["Н", "N"],
  ["н", "n"],
  ["О", "O"],
  ["о", "o"],
  ["П", "P"],
  ["п", "p"],
  ["Р", "R"],
  ["р", "r"],
  ["С", "S"],
  ["с", "s"],
  ["Т", "T"],
  ["т", "t"],
  ["У", "U"],
  ["у", "u"],
  ["Ф", "F"],
  ["ф", "f"],
  // Ukrainian/Belarusian letters that occur in real board titles.
  ["І", "I"],
  ["і", "i"],
  ["Ї", "Yi"],
  ["ї", "yi"],
  ["Є", "Ye"],
  ["є", "ye"],
  ["Ґ", "G"],
  ["ґ", "g"],
  ["Ў", "U"],
  ["ў", "u"],
];

const CYRILLIC_MAP = new Map(CYRILLIC_TRANSLITERATION);

/**
 * Transliterate one string using the fixed table, then fold Latin diacritics
 * (é → e) and keep ASCII letters/digits only. Anything else is dropped.
 */
export function transliterateToAscii(value: string): string {
  let out = "";
  for (const char of value) {
    // Map Cyrillic before NFD: Unicode decomposes e.g. `Ї` into `І` + a
    // combining diaeresis, which would otherwise lose the `Yi` row.
    const mapped = CYRILLIC_MAP.get(char);
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    // Latin diacritics (é → e) and other decomposed code points.
    for (const part of char.normalize("NFD")) {
      if (/\p{M}/u.test(part)) continue;
      if (/[A-Za-z0-9]/.test(part)) out += part;
    }
  }
  return out;
}

/** First letter (after transliteration) of a word, or "" when it has none. */
function initialOf(word: string): string {
  return transliterateToAscii(word)[0] ?? "";
}

/** Split a title into word tokens on whitespace/punctuation. */
function wordsOf(title: string): string[] {
  return title
    .trim()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

/**
 * Normalise a board title into a key prefix:
 * - several words → their initials (`Janosik core` → `JC`);
 * - one word → its first three transliterated letters (`Backlog` → `BAC`);
 * - nothing usable → `BRD`.
 *
 * The result is upper-case ASCII and at most {@link CARD_KEY_PREFIX_MAX_LENGTH}
 * characters. Uniqueness is enforced separately by the registry.
 */
export function normalizeCardKeyPrefix(title: string): string {
  const words = wordsOf(title);
  let base = "";
  if (words.length > 1) {
    for (const word of words) {
      const initial = initialOf(word);
      if (initial !== "") base += initial;
      if (base.length >= CARD_KEY_PREFIX_MAX_LENGTH) break;
    }
  } else if (words.length === 1) {
    base = transliterateToAscii(words[0]!).slice(0, 3);
  }
  const normalized = base
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .slice(0, CARD_KEY_PREFIX_MAX_LENGTH);
  // A prefix must contain at least one letter: a digits-only title ("2026")
  // is not a useful spoken handle and would also make the numeric collision
  // suffix ambiguous.
  return /[A-Z]/.test(normalized) ? normalized : CARD_KEY_PREFIX_FALLBACK;
}

/**
 * Append a numeric collision suffix (`JC` + 2 → `JC2`). The base is shortened
 * as needed so the whole prefix keeps {@link CARD_KEY_PREFIX_MAX_LENGTH}.
 */
export function cardKeyPrefixWithSuffix(base: string, suffix: number): string {
  const digits = String(suffix);
  const safeBase = base.length > 0 ? base : CARD_KEY_PREFIX_FALLBACK;
  const room = Math.max(0, CARD_KEY_PREFIX_MAX_LENGTH - digits.length);
  const truncated = safeBase.slice(0, room);
  return `${truncated.length > 0 ? truncated : CARD_KEY_PREFIX_FALLBACK.slice(0, room)}${digits}`;
}

/** Format a sequence number as `JC-001`; 1000 stays `JC-1000`. */
export function formatCardIssueKey(prefix: string, number: number): string {
  const safe = Math.max(1, Math.trunc(number));
  return `${prefix}-${String(safe).padStart(CARD_KEY_NUMBER_DIGITS, "0")}`;
}

/** Extract the numeric part of `JC-001`, or null for a malformed key. */
export function cardIssueKeyNumber(issueKey: string): number | null {
  const match = /^[A-Z0-9]{1,12}-(\d+)$/.exec(issueKey.trim().toUpperCase());
  if (match === null) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Case-insensitive exact key comparison. */
export function isSameCardIssueKey(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

/**
 * A display example for the board settings panel. `JC-001` for the `JC`
 * prefix, `BRD-001` when no prefix is known yet.
 */
export function cardIssueKeyExample(prefix: string | undefined): string {
  return formatCardIssueKey(prefix ?? CARD_KEY_PREFIX_FALLBACK, 1);
}

const NAMED: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

/**
 * Decode character references for plain-text surfaces (comment excerpts,
 * revision snapshots, delete confirmations). Comment bodies can contain
 * `&#x20;` when a Markdown editor serialised a leading space; React already
 * escapes the resulting text, so this is a display fix, not HTML injection.
 */
export function decodeTextEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&#(\d+);/g, (match, decimal: string) => {
      const code = Number.parseInt(decimal, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(
      /&([a-z]+);/gi,
      (match, name: string) => NAMED[name.toLowerCase()] ?? match,
    );
}

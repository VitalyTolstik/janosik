import { describe, expect, it } from "vitest";

import {
  CARD_KEY_PREFIX_FALLBACK,
  CARD_KEY_PREFIX_MAX_LENGTH,
  cardIssueKeyExample,
  cardIssueKeyNumber,
  cardKeyPrefixWithSuffix,
  formatCardIssueKey,
  isSameCardIssueKey,
  normalizeCardKeyPrefix,
  transliterateToAscii,
} from "./card-keys";

describe("card issue keys", () => {
  it("takes initials for multi-word titles and the first three letters for one word", () => {
    expect(normalizeCardKeyPrefix("Janosik core")).toBe("JC");
    expect(normalizeCardKeyPrefix("  product   roadmap ")).toBe("PR");
    expect(normalizeCardKeyPrefix("Backlog")).toBe("BAC");
  });

  it("uses one fixed Cyrillic transliteration table and stays ASCII", () => {
    expect(normalizeCardKeyPrefix("Моя доска")).toBe("MD");
    expect(transliterateToAscii("Щука")).toBe("Shchuka");
    expect(normalizeCardKeyPrefix("Щука")).toBe("SHC");
    expect(normalizeCardKeyPrefix("Café borð")).toBe("CB");
    // Unicode decomposes Ї into І + diaeresis; the fixed table must win.
    expect(transliterateToAscii("Їжа")).toBe("Yizha");
    expect(normalizeCardKeyPrefix("Їжа")).toBe("YIZ");
    expect(transliterateToAscii("Йордан")).toBe("Iordan");
    expect(transliterateToAscii("Ёлка")).toBe("Elka");
    expect(transliterateToAscii("Ўзбекистон")).toBe("Uzbekiston");
  });

  it("falls back to BRD when a title has no usable ASCII letters", () => {
    expect(normalizeCardKeyPrefix("123")).toBe(CARD_KEY_PREFIX_FALLBACK);
    expect(normalizeCardKeyPrefix("— !!! —")).toBe(CARD_KEY_PREFIX_FALLBACK);
  });

  it("adds collision suffixes without exceeding the fixed length", () => {
    expect(cardKeyPrefixWithSuffix("JC", 2)).toBe("JC2");
    const base = "ABCDEFGH";
    const suffixed = cardKeyPrefixWithSuffix(base, 12);
    expect(suffixed).toBe("ABCDEF12");
    expect(suffixed.length).toBeLessThanOrEqual(CARD_KEY_PREFIX_MAX_LENGTH);
  });

  it("formats 001…999 then 1000 and parses them back", () => {
    expect(formatCardIssueKey("JC", 1)).toBe("JC-001");
    expect(formatCardIssueKey("JC", 999)).toBe("JC-999");
    expect(formatCardIssueKey("JC", 1000)).toBe("JC-1000");
    expect(cardIssueKeyNumber("jc-1000")).toBe(1000);
    expect(cardIssueKeyNumber("nope")).toBeNull();
    expect(isSameCardIssueKey("jc-001", "JC-001")).toBe(true);
    expect(cardIssueKeyExample("JC")).toBe("JC-001");
    expect(cardIssueKeyExample(undefined)).toBe("BRD-001");
  });
});

import { describe, expect, it } from "vitest";

import { decodeTextEntities } from "./text-entities";

describe("decodeTextEntities", () => {
  it("decodes the leading-space entity used by Markdown serialisers", () => {
    expect(decodeTextEntities("&#x20;edited by review")).toBe(
      " edited by review",
    );
    expect(decodeTextEntities("&#32;leading")).toBe(" leading");
  });

  it("decodes named and numeric entities without treating markup as HTML", () => {
    expect(decodeTextEntities("&lt;b&gt; &amp; &quot;x&quot;")).toBe(
      '<b> & "x"',
    );
    expect(decodeTextEntities("&#x1F600;")).toBe("😀");
  });

  it("leaves invalid references and ordinary ampersands alone", () => {
    expect(decodeTextEntities("&#x110000; &bogus; R&D")).toBe(
      "&#x110000; &bogus; R&D",
    );
  });
});

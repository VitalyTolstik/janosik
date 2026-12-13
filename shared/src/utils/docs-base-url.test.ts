import { describe, expect, it } from "vitest";
import { normalizeDocsBaseUrl } from "./docs-base-url";

describe("normalizeDocsBaseUrl", () => {
  it.each([
    ["https://EXAMPLE.org", "https://example.org/"],
    [
      " https://example.org:8443/path/prefix ",
      "https://example.org:8443/path/prefix/",
    ],
    ["https://example.org/help/", "https://example.org/help/"],
  ])("normalizes the HTTPS root %s", (input, expected) => {
    expect(normalizeDocsBaseUrl(input)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    "",
    " ",
    42,
    false,
    {},
    "example.org",
    "//example.org/",
    "http://example.org",
    "javascript:void(0)",
    "https:/example.org",
    "https:///example.org",
    "https://site:secret@example.org",
    "https://@example.org",
    "https://example.org/x?a=1",
    "https://example.org/?",
    "https://example.org/#",
    "https://example.org/#x",
    "https://example.org/ru/docs/",
    "https://example.org/ru/",
    "https://example.org/docs",
    "https://example.org\\path",
    "https://example.org /path",
    "https://example.org:invalid",
  ])("disables documentation for %j", (value) => {
    expect(normalizeDocsBaseUrl(value)).toBeNull();
  });
});

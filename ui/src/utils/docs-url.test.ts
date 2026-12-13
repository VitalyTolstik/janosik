import { describe, expect, it } from "vitest";
import { agentRollbackDocsUrl, docsPageUrl } from "./docs-url";

describe("external documentation", () => {
  it.each([null, "", "/app/", "http://example.org", "https://example.org?x=1"])(
    "leaves every destination absent for %j",
    (base) => {
      expect(docsPageUrl(base, "ru")).toBeNull();
      expect(docsPageUrl(base, "en", "mcp")).toBeNull();
      expect(agentRollbackDocsUrl(base, "ru")).toBeNull();
    },
  );

  it.each([
    ["en", "docs/", "rollback-and-run-recovery"],
    ["ru", "ru/docs/", "откат-и-восстановление-запусков"],
  ])(
    "keeps the path prefix and the %s rollback anchor",
    (lang, path, anchor) => {
      const base = "https://example.org/help";
      const docs = base + "/" + path;
      expect(docsPageUrl(base, lang)).toBe(docs);
      expect(docsPageUrl(base + "/", lang, "mcp")).toBe(docs + "mcp/");
      expect(docsPageUrl(base, lang, "security")).toBe(docs + "security/");
      expect(agentRollbackDocsUrl(base, lang)).toBe(
        docs + "user-guide/agents/#" + anchor,
      );
    },
  );
});

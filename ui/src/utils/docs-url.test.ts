/// <reference types="vitest/jsdom" />
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentRollbackDocsUrl,
  devSiteHomeUrl,
  docsPageUrl,
  siteHomeUrl,
} from "./docs-url";

describe("local site preview", () => {
  const originalUrl = window.location.href;
  afterEach(() => {
    vi.unstubAllEnvs();
    jsdom.reconfigure({ url: originalUrl });
  });

  it("only uses the configured local port and keeps explicit documentation first", () => {
    vi.stubEnv("VITE_DEV_SITE_PORT", "4321");
    jsdom.reconfigure({
      url: "http://localhost:5173/board/b1?card=private#section",
    });
    expect(devSiteHomeUrl("ru")).toBe("http://localhost:4321/ru/");
    expect(devSiteHomeUrl("en")).toBe("http://localhost:4321/");
    expect(docsPageUrl(null, "ru", "mcp")).toBe(
      "http://localhost:4321/ru/docs/mcp/",
    );
    expect(docsPageUrl("https://docs.example.org/help/", "en")).toBe(
      "https://docs.example.org/help/docs/",
    );
    expect(docsPageUrl("http://example.org", "en")).toBeNull();
    vi.stubEnv("DEV", false);
    expect(devSiteHomeUrl("en")).toBeNull();
    expect(docsPageUrl(null, "en")).toBeNull();
  });

  it.each(["", "0", "65536", "4321/path", "5173", "4321@other.example"])(
    "ignores an invalid port or the app's own port %s",
    (value) => {
      vi.stubEnv("VITE_DEV_SITE_PORT", value);
      jsdom.reconfigure({ url: "http://localhost:5173/" });
      expect(devSiteHomeUrl("en")).toBeNull();
    },
  );

  it("never enables preview links on a remote browser host", () => {
    vi.stubEnv("VITE_DEV_SITE_PORT", "4321");
    jsdom.reconfigure({ url: "https://app.example.org/" });
    expect(devSiteHomeUrl("en")).toBeNull();
  });
});

describe("external documentation", () => {
  it.each([null, "", "/app/", "http://example.org", "https://example.org?x=1"])(
    "leaves every destination absent for %j",
    (base) => {
      expect(siteHomeUrl(base, "ru")).toBeNull();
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
      expect(siteHomeUrl(base, lang)).toBe(
        base + (lang === "ru" ? "/ru/" : "/"),
      );
      expect(docsPageUrl(base, lang)).toBe(docs);
      expect(docsPageUrl(base + "/", lang, "mcp")).toBe(docs + "mcp/");
      expect(docsPageUrl(base, lang, "security")).toBe(docs + "security/");
      expect(agentRollbackDocsUrl(base, lang)).toBe(
        docs + "user-guide/agents/#" + anchor,
      );
    },
  );
});

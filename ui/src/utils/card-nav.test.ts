import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * TASK-156: under the self-host deploy base (`/app/`) a card link must be
 * prefixed exactly once. `cardHref` is site-root-relative; `cardPath` is the
 * router-relative form the share helper takes.
 */
describe("card-nav under a deploy base", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("builds a card path and an idempotent href", async () => {
    vi.stubEnv("BASE_URL", "/app/");
    vi.resetModules();
    const { cardHref, cardPath } = await import("./card-nav");
    const { appPath, appShareUrl } = await import("./app-path");

    expect(cardPath("b-1", "c-1")).toBe("/board/b-1?card=c-1");
    expect(cardHref("b-1", "c-1")).toBe("/app/board/b-1?card=c-1");
    expect(appPath(cardHref("b-1", "c-1"))).toBe("/app/board/b-1?card=c-1");
    expect(appShareUrl(cardPath("b-1", "c-1"))).toBe(
      `${window.location.origin}/app/board/b-1?card=c-1`,
    );
  });

  it("builds a named short link under the deploy base and escapes brackets in the title", async () => {
    vi.stubEnv("BASE_URL", "/app/");
    vi.resetModules();
    const { cardPath, namedCardLink } = await import("./card-nav");
    const card = {
      id: "c-1",
      issueKey: "JC-151",
      title: "jc-151 · Fix [retry] <team> &amp;",
    };

    expect(cardPath("b-1", card.id, card.issueKey)).toBe(
      "/board/b-1?cardKey=JC-151",
    );
    expect(namedCardLink("b-1", card)).toBe(
      `[JC-151 · Fix &#91;retry&#93; &lt;team&gt; &amp;amp;](${window.location.origin}/app/board/b-1?cardKey=JC-151#janosik-private-reference)`,
    );
  });

  it("keeps literal angles in a serialized private reference", async () => {
    const { normalizePrivateReferenceMarkdown } = await import("./clipboard");
    const { sanitizeMarkdownForImport } = await import("./sanitizeMarkdown");
    const destination =
      "https://example.com/app/board/b?cardKey=JC-007#janosik-private-reference";
    const reference = "[JC-007 · View \\<review>](" + destination + ")";
    expect(
      sanitizeMarkdownForImport(normalizePrivateReferenceMarkdown(reference)),
    ).toBe("[JC-007 · View &lt;review>](" + destination + ")");
    expect(normalizePrivateReferenceMarkdown("Manual: \\<review>")).toBe(
      "Manual: \\<review>",
    );
  });

  it("recognises a read-model archived id without a loaded card", async () => {
    const { hasCard } = await import("./card-nav");
    const board = {
      cards: {},
      archivedCardIds: ["archived-1"],
    };
    expect(hasCard(board, "archived-1")).toBe(true);
    expect(hasCard(board, "constructor")).toBe(false);
    expect(hasCard(board, "missing")).toBe(false);
  });
});

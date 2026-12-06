import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mentionMarkdown } from "@janosik/shared";

import {
  preparePublicMarkdown,
  pruneUnknownMentions,
  rewritePublicAttachments,
  stripAttachmentEmbeds,
} from "./public-markdown";

const INTERNAL = "/api/v1/attachments/abc/content";
const PUBLIC = "http://api.test/api/v1/share/tok/attachments/abc/content";
const OTHER = "/api/v1/attachments/other/content";

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("rewritePublicAttachments", () => {
  it("points images, links and media directives at the share token", () => {
    const markdown = [
      `![shot](${INTERNAL})`,
      `[file](${OTHER})`,
      `::video{src="${INTERNAL}"}`,
      `::audio{src="${OTHER}"}`,
    ].join("\n\n");

    expect(rewritePublicAttachments(markdown, "tok")).toBe(
      [
        `![shot](${PUBLIC})`,
        `[file](http://api.test/api/v1/share/tok/attachments/other/content)`,
        `::video{src="${PUBLIC}"}`,
        `::audio{src="http://api.test/api/v1/share/tok/attachments/other/content"}`,
      ].join("\n\n"),
    );
  });

  it("is idempotent for an already-public URL", () => {
    expect(rewritePublicAttachments(`![shot](${PUBLIC})`, "tok")).toBe(
      `![shot](${PUBLIC})`,
    );
  });
});

describe("stripAttachmentEmbeds", () => {
  it("drops attachment media, keeps link labels and leaves external links", () => {
    const markdown = [
      `![shot](${INTERNAL})`,
      `[file](${INTERNAL})`,
      `::video{src="${INTERNAL}"}`,
      "[site](https://example.test/docs)",
      "Bare " + INTERNAL,
      "Keep **formatting**",
    ].join("\n\n");

    expect(stripAttachmentEmbeds(markdown)).toBe(
      [
        "file",
        "[site](https://example.test/docs)",
        "Bare",
        "Keep **formatting**",
      ].join("\n\n"),
    );
  });

  it("leaves a non-attachment media directive alone", () => {
    const directive = '::video{src="https://cdn.test/clip.mp4"}';
    expect(stripAttachmentEmbeds(directive)).toBe(directive);
  });

  it("strips a single-quoted attachment directive too", () => {
    expect(stripAttachmentEmbeds(`::audio{src='${INTERNAL}'}`)).toBe("");
  });
});

describe("pruneUnknownMentions", () => {
  const ann = mentionMarkdown("Ann", "u1");
  const ghost = mentionMarkdown("Ghost", "ghost");

  it("keeps a current member and collapses everybody else to text", () => {
    expect(
      pruneUnknownMentions(`Hi ${ann} and ${ghost}`, new Set(["u1"])),
    ).toBe(`Hi ${ann} and @Ghost`);
  });

  it("never leaves a mention token inside code", () => {
    expect(pruneUnknownMentions(`Code \`${ann}\` here`, new Set(["u1"]))).toBe(
      "Code `@Ann` here",
    );
  });

  it("collapses a malformed mention token to its label", () => {
    expect(
      pruneUnknownMentions(
        "[@Ann](https://janosik.invalid/mention/../../etc)",
        new Set(["u1"]),
      ),
    ).toBe("@Ann");
  });
});

describe("preparePublicMarkdown", () => {
  it("uses public URLs only when the share exposes attachments", () => {
    const text = `![shot](${INTERNAL})`;
    const memberIds = new Set<string>();

    expect(
      preparePublicMarkdown(text, {
        token: "tok",
        includeAttachments: true,
        memberIds,
      }),
    ).toBe(`![shot](${PUBLIC})`);
    expect(
      preparePublicMarkdown(text, {
        token: "tok",
        includeAttachments: false,
        memberIds,
      }),
    ).toBe("");
  });

  it("autolinks legacy plain-text comments", () => {
    expect(
      preparePublicMarkdown("See https://example.test/docs.", {
        token: "tok",
        includeAttachments: false,
        memberIds: new Set(),
        autolink: true,
      }),
    ).toBe("See [https://example.test/docs](https://example.test/docs).");
  });
});

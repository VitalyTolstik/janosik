import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const guide = join(root, "docs/guide");
const read = (file) => readFileSync(file, "utf8");
const rawBase = "https://raw.githubusercontent.com/VitalyTolstik/janosik/main/";
const videoBase = rawBase + "docs/guide/media/";

test("public entry points work without the website repository", () => {
  for (const file of [
    "README.md",
    "video/README.md",
    "docs/DOCS-COVERAGE.md",
    "docs/ROADMAP.md",
  ]) {
    assert.doesNotMatch(
      read(join(root, file)),
      /github(?:usercontent)?\.com\/VitalyTolstik\/janosik-site\b/i,
      file,
    );
  }
  const main = read(join(root, "README.md"));
  for (const name of ["janosik-en.mp4", "janosik-rules.mp4"]) {
    assert.ok(main.includes(videoBase + name), name);
    assert.ok(statSync(join(guide, "media", name)).size > 0, name);
  }
  assert.match(read(join(root, ".dockerignore")), /^\/?docs\/?$/m);
});

test("both guides and their local media resolve from a clean checkout", () => {
  const pages = readdirSync(guide, { recursive: true }).filter((file) =>
    file.endsWith(".md"),
  );
  for (const locale of ["en", "ru"]) {
    for (const page of [
      "README.md",
      "getting-started.md",
      "limits.md",
      "user-guide/index.md",
    ]) {
      assert.ok(pages.includes(join(locale, page)), locale + "/" + page);
    }
  }
  for (const file of [
    join(root, "README.md"),
    ...pages.map((page) => join(guide, page)),
  ]) {
    const source = read(file).replace(/```[^]*?```/g, "");
    assert.doesNotMatch(
      source,
      /janosik-site\b|<DocsEdition\b|<video\b/i,
      relative(root, file),
    );
    for (const [, target] of source.matchAll(
      /(?:\]\(|(?:href|src|srcset)=")([^\s")]+)/g,
    )) {
      const url = target.startsWith(videoBase)
        ? relative(dirname(file), join(root, target.slice(rawBase.length)))
        : target;
      if (/^(?:https?:|mailto:|#)/.test(url)) continue;
      const path = resolve(
        dirname(file),
        decodeURIComponent(url.split(/[?#]/)[0]),
      );
      assert.ok(!relative(root, path).startsWith(".."), url);
      const entry = statSync(path, { throwIfNoEntry: false });
      assert.ok(
        entry?.isFile() || entry?.isDirectory(),
        relative(root, file) + " -> " + url,
      );
    }
  }
});

test("both guide indexes link to the self-hosted limits reference", () => {
  for (const locale of ["en", "ru"]) {
    const home = join(guide, locale);
    assert.match(read(join(home, "README.md")), /\]\(limits\.md\)/);
    const limits = read(join(home, "limits.md"));
    for (const key of [
      "MAX_BOARDS_PER_USER",
      "THROTTLE_LIMIT",
      "AGENT_SESSION_RATE_LIMIT",
      "UPLOAD_RATE_LIMIT",
    ]) {
      assert.ok(limits.includes(key), locale + ": " + key);
    }
  }
});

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
    "docs/guide/en/README.md",
    "docs/guide/ru/README.md",
    "docs/ROADMAP.md",
  ]) {
    assert.doesNotMatch(
      read(join(root, file)),
      /github(?:usercontent)?\.com\/VitalyTolstik\/janosik-site\b/i,
      file,
    );
  }
  for (const name of ["janosik-en.mp4", "janosik-rules.mp4"]) {
    assert.ok(statSync(join(guide, "media", name)).size > 0, name);
  }
  assert.match(read(join(root, ".dockerignore")), /^\/?docs\/?$/m);
});

test("README covers link to their YouTube demos without video downloads", () => {
  const main = read(join(root, "README.md"));
  const hero = [...main.matchAll(/<a href="([^"]+)">(.*?)<\/a>/gs)].find(
    ([, , content]) => content.includes("./.github/readme/day.webp"),
  );
  assert.equal(hero?.[1], "https://youtu.be/XFWTuXAjcTQ");
  assert.match(hero[2], /night\.webp/);
  for (const [image, video] of [
    ["five-levels-of-control.jpg", "pj4IHhQd3VQ"],
    ["lite-tutorial.webp", "o_hlcKqmLuE"],
  ]) {
    const cover = `](./docs/assets/${image})](https://youtu.be/${video})`;
    assert.ok(
      main
        .split("\n")
        .some((line) => line.startsWith("[![") && line.includes(cover)),
      image,
    );
  }
  assert.ok(
    main.includes("[Watch a blocked deletion](https://youtu.be/GfoJ2cgMJcs)"),
  );
  assert.doesNotMatch(main, /\.(?:mp4|webm)\b/i);
});

test("README timestamps match both the video and the displayed time", () => {
  const main = read(join(root, "README.md"));
  const chapters = [
    ...main.matchAll(
      /\[(\d+):(\d{2})[^\]]*\]\(https:\/\/youtu\.be\/([\w-]+)\?t=(\d+)\)/g,
    ),
  ];
  for (const [video, times] of [
    ["pj4IHhQd3VQ", [20, 45, 68, 96, 123]],
    ["o_hlcKqmLuE", [16, 657, 2126, 2446, 2882]],
  ]) {
    const links = chapters.filter((link) => link[3] === video);
    assert.deepEqual(
      links.map((link) => Number(link[4])),
      times,
      video,
    );
    for (const [label, minutes, seconds, , target] of links) {
      assert.equal(
        Number(minutes) * 60 + Number(seconds),
        Number(target),
        label,
      );
    }
  }
});

test("README client examples use the local Docker trial and reference a token", () => {
  const main = read(join(root, "README.md"));
  const command = main.match(/npx -y (@janosik\/mcp@\d+\.\d+\.\d+)/);
  assert.ok(command, "Pinned MCP package");
  for (const [client, token] of [
    ["Claude Code", "${JANOSIK_TOKEN}"],
    ["Cursor", "${env:JANOSIK_TOKEN}"],
  ]) {
    const section = main
      .split(`<summary><strong>${client}</strong>`)[1]
      ?.split("</details>")[0];
    const example = section?.match(/```json\s+([^]*?)```/);
    assert.ok(example, client);
    const { janosik } = JSON.parse(example[1]).mcpServers;
    assert.equal(janosik.command, "npx");
    assert.deepEqual(janosik.args, ["-y", command[1]]);
    assert.deepEqual(janosik.env, {
      JANOSIK_URL: "http://localhost:3210",
      JANOSIK_APP_BASE: "/app",
      JANOSIK_TOKEN: token,
    });
  }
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

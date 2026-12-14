import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { captions } from "./film-captions.mjs";
import timeline from "../src/film/timeline.json" with { type: "json" };

const { fps, durationInFrames, scenes, recording, poster } = timeline;

test("the release film matches the four website chapter links", () => {
  const chapters = scenes.filter(
    (scene, i) => scene.chapter !== scenes[i - 1]?.chapter,
  );
  assert.deepEqual(
    chapters.map(({ chapter, from }) => [chapter, from / fps]),
    [
      [1, 0],
      [2, 6.5],
      [3, 11],
      [4, 15],
    ],
  );
  assert.equal(fps, 24);
  assert.equal(durationInFrames, 25 * fps);
  assert.ok(poster >= 0 && poster < scenes[1].from);
  assert.equal(scenes.at(-1).id, "run");
  assert.ok(scenes.at(-1).from + recording.durationInFrames < durationInFrames);
});

async function image(file) {
  const { width, height } = await sharp(
    fileURLToPath(new URL("../public/film/" + file, import.meta.url)),
  ).metadata();
  return [width, height];
}

test("the film has a background", async () => {
  const [w, h] = await image("sky.webp");
  assert.ok(w > 0 && h > 0);
});

for (const lang of ["en", "ru"]) {
  test(lang + " has one caption and one source per shot", async () => {
    const cues = captions(lang).trim().split("\n\n");
    assert.equal(cues.shift(), "WEBVTT");
    assert.equal(cues.length, scenes.length);
    let start = "00:00:00.000";
    for (const [i, scene] of scenes.entries()) {
      const [range, caption] = cues[i].split("\n");
      const [from, to] = range.split(" --> ");
      assert.equal(from, start);
      assert.ok(to > from);
      assert.equal(caption, scene[lang].caption);
      assert.ok(caption.trim());
      const [w, h] = await image(lang + "/" + scene.id + ".png");
      assert.ok(w >= 2128 && h >= 1255, scene.id);
      start = to;
    }
    assert.equal(start, "00:00:25.000");
  });
  test(
    lang + " has every referenced run frame, ordered from frame zero",
    async () => {
      const frames = recording[lang];
      assert.equal(frames[0], 0);
      let last = -1;
      let size;
      for (const at of frames) {
        assert.ok(
          Number.isInteger(at) && at > last && at < recording.durationInFrames,
        );
        const dimensions = await image(lang + "/frames/" + at + ".png");
        size ??= dimensions;
        assert.deepEqual(dimensions, size);
        last = at;
      }
    },
  );
}

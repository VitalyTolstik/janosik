import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { bundle } from "@remotion/bundler";
import {
  renderMedia,
  renderStill,
  selectComposition,
} from "@remotion/renderer";
import sharp from "sharp";
import { captions } from "./film-captions.mjs";
import timeline from "../src/film/timeline.json" with { type: "json" };

const videoDir = resolve(import.meta.dirname, "..");
const output = resolve(
  process.env.MEDIA ?? resolve(videoDir, "artifacts/media"),
);
const { poster } = timeline;

const args = process.argv.slice(2);
if (args.some((a) => a !== "--stills"))
  throw new Error("Usage: npm run render:film -w video [-- --stills]");
await mkdir(output, { recursive: true });
const serveUrl = await bundle({
  entryPoint: resolve(videoDir, "src/index.ts"),
});
for (const lang of ["en", "ru"]) {
  const composition = await selectComposition({ serveUrl, id: "Film-" + lang });
  const base = resolve(output, "janosik-" + lang);
  const { buffer } = await renderStill({
    composition,
    serveUrl,
    frame: poster,
    imageFormat: "png",
  });
  await sharp(buffer)
    .resize(1600)
    .webp({ quality: 90 })
    .toFile(base + ".webp");
  await writeFile(base + ".vtt", captions(lang));

  if (args.includes("--stills")) {
    // One check for every shot, plus the moving and panned states of the run log.
    const proofs = resolve(output, "../film-proof", lang);
    await mkdir(proofs, { recursive: true });
    for (const frame of [42, 112, 248, 316, 397, 458, 518, 568]) {
      const still =
        frame === poster
          ? buffer
          : (
              await renderStill({
                composition,
                serveUrl,
                frame,
                imageFormat: "png",
              })
            ).buffer;
      await sharp(still)
        .resize(870)
        .png()
        .toFile(resolve(proofs, frame + ".png"));
    }
    console.log(lang, "proofs", proofs);
    continue;
  }
  let last = -1;
  await renderMedia({
    composition,
    serveUrl,
    outputLocation: base + ".mp4",
    codec: "h264",
    pixelFormat: "yuv420p",
    crf: 14,
    x264Preset: "fast",
    imageFormat: "png",
    concurrency: 5,
    muted: true,
    onProgress: ({ progress }) => {
      const percent = Math.floor(progress * 10) * 10;
      if (percent > last) {
        last = percent;
        console.log(lang, percent + "%");
      }
    },
  });
  console.log(lang, "complete", base + ".mp4");
}

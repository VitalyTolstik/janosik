import timeline from "../src/film/timeline.json" with { type: "json" };

const { fps, durationInFrames, scenes } = timeline;
const timestamp = (frame) =>
  new Date(Math.round((frame * 1000) / fps)).toISOString().slice(11, 23);
export function captions(lang) {
  const cues = scenes.map((scene, i) => {
    const end = scenes[i + 1]?.from ?? durationInFrames;
    return (
      timestamp(scene.from) +
      " --> " +
      timestamp(end) +
      "\n" +
      scene[lang].caption
    );
  });
  return "WEBVTT\n\n" + cues.join("\n\n") + "\n";
}

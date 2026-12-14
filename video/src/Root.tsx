// Side-effect import: registers the brand font before any frame renders.
import "./lib/fonts";

import { Composition, Folder } from "remotion";

import { Board } from "./compositions/Board";
import { Cards } from "./compositions/Cards";
import { Hero } from "./compositions/Hero";
import { Realtime } from "./compositions/Realtime";
import { Selfhost } from "./compositions/Selfhost";
import { Sharing } from "./compositions/Sharing";
import { Film } from "./film/Film";
import timeline from "./film/timeline.json";
import { FPS, HEIGHT, WIDTH } from "./lib/layout";

// One authored node per clip so each is independently editable in the Studio.
// The short clips have theme variants. The release film has two locales.
export const RemotionRoot = () => (
  <Folder name="janosik">
    <Composition
      id="Hero"
      component={Hero}
      durationInFrames={300}
      fps={FPS}
      width={WIDTH}
      height={HEIGHT}
      defaultProps={{ theme: "light" }}
    />
    <Composition
      id="Board"
      component={Board}
      durationInFrames={300}
      fps={FPS}
      width={WIDTH}
      height={HEIGHT}
      defaultProps={{ theme: "light" }}
    />
    <Composition
      id="Realtime"
      component={Realtime}
      durationInFrames={300}
      fps={FPS}
      width={WIDTH}
      height={HEIGHT}
      defaultProps={{ theme: "light" }}
    />
    <Composition
      id="Cards"
      component={Cards}
      durationInFrames={240}
      fps={FPS}
      width={WIDTH}
      height={HEIGHT}
      defaultProps={{ theme: "light" }}
    />
    <Composition
      id="Sharing"
      component={Sharing}
      durationInFrames={210}
      fps={FPS}
      width={WIDTH}
      height={HEIGHT}
      defaultProps={{ theme: "light" }}
    />
    <Composition
      id="Selfhost"
      component={Selfhost}
      durationInFrames={240}
      fps={FPS}
      width={WIDTH}
      height={HEIGHT}
      defaultProps={{ theme: "light" }}
    />
    <Folder name="Release">
      {(["en", "ru"] as const).map((lang) => (
        <Composition
          key={lang}
          id={"Film-" + lang}
          component={Film}
          durationInFrames={timeline.durationInFrames}
          fps={timeline.fps}
          width={3840}
          height={2160}
          defaultProps={{ lang }}
        />
      ))}
    </Folder>
  </Folder>
);

import { loadFont } from "@remotion/fonts";
import {
  AbsoluteFill,
  Easing,
  Img,
  interpolate,
  Sequence,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

import { Brand } from "./Brand";
import timeline from "./timeline.json";

type Language = "en" | "ru";
type Scene = (typeof timeline.scenes)[number];
const { scenes, recording, durationInFrames } = timeline;
const chapters = scenes.filter(
  (scene, i) => scene.chapter !== scenes[i - 1]?.chapter,
);

for (const alphabet of ["latin", "cyrillic"]) {
  void loadFont({
    family: "Inter",
    url: staticFile("fonts/inter-" + alphabet + "-wght-normal.woff2"),
    weight: "100 900",
    display: "block",
    unicodeRange:
      alphabet === "cyrillic"
        ? "U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116"
        : undefined,
  });
}

const ease = (time: number, start: number, end: number) =>
  interpolate(time, [start, end], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.bezier(0.23, 0.82, 0.22, 1),
  });

function ApprovalPointer({ lang, time }: { lang: Language; time: number }) {
  const ru = lang === "ru";
  const pulse = ease(time, 2.4, 2.9);
  const distance = 1 - ease(time, 1.35, 2.45);
  return (
    <div
      style={{
        position: "absolute",
        bottom: ru ? 106 : 124,
        right: ru ? 305 : 288,
        opacity: ease(time, 1.35, 1.6),
        transform:
          "translate(" +
          Math.round(-320 * distance) +
          "px," +
          Math.round(-167 * distance) +
          "px)",
      }}
    >
      <div
        style={{
          position: "absolute",
          border: "7px solid white",
          width: 175,
          height: 175,
          borderRadius: "50%",
          opacity: pulse > 0 ? 1 - pulse : 0,
          transform: "translate(-50%,-50%) scale(" + (0.21 + pulse) + ")",
        }}
      />
      <svg
        width="106"
        height="130"
        viewBox="0 0 30 36"
        style={{
          position: "absolute",
          filter: "drop-shadow(0 6px 6px #0006)",
          transform: "scale(" + (1 - 0.18 * Math.sin(pulse * Math.PI)) + ")",
        }}
      >
        <path
          d="M2 2L27 20L16 21L21 31L15 34L10 23L2 31Z"
          fill="white"
          stroke="#031025"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}

// All offsets refer to the approved 3840 × 2160 canvas. The two localized
// panels have different heights, so each uses its own scroll distance.
function panel(id: string, lang: Language, frame: number, time: number) {
  const ru = lang === "ru";
  switch (id) {
    case "board":
    case "done":
      return { file: id, width: 2200, height: 1255, top: 0 };
    case "card":
      return { file: id, width: 2128, height: 1500, top: 0 };
    case "plan":
      return {
        file: id,
        width: 2128,
        height: ru ? 1260 : 1550,
        top:
          (ru ? 160 : 0) + Math.round((ru ? 791 : 964) * ease(time, 0.97, 2.7)),
      };
    case "confirm":
      return {
        file: id,
        width: 2128,
        height: ru ? 560 : 689,
        top: ru ? 2062 : 2355,
      };
    case "run": {
      // Hold each captured image until the next distinct frame, then pan the final still.
      const moving = frame < recording.durationInFrames;
      const key = recording[lang].filter((at) => at <= frame).at(-1);
      return {
        file: moving ? "frames/" + key : id,
        width: 2128,
        height: 1660,
        top: moving ? 0 : Math.round(600 * ease(time, 3.8, 5.4)),
      };
    }
    default:
      throw new Error("Unknown film scene " + id);
  }
}

function Shot({ scene, lang }: { scene: Scene; lang: Language }) {
  const frame = useCurrentFrame();
  const { fps, durationInFrames: duration } = useVideoConfig();
  const time = frame / fps;
  const { id, chapter } = scene;
  const { title, copy } = scene[lang];
  const enter = id === "board" ? 1 : ease(time, 0, 0.42);
  const leave =
    id === "run" ? 1 : 1 - ease(time, duration / fps - 0.2, duration / fps);
  const { file, width, height, top } = panel(id, lang, frame, time);
  const ru = lang === "ru";
  return (
    <AbsoluteFill
      style={{
        opacity: enter * leave,
        transform: "translateY(" + Math.round(55 * (1 - enter)) + "px)",
      }}
    >
      <div style={{ position: "absolute", left: 186, top: 460, width: 1280 }}>
        <div
          style={{
            fontWeight: 580,
            fontSize: 61,
            color: "#93c9ff",
            letterSpacing: 2,
          }}
        >
          {ru ? "PR-001" : "RW-001"}
          {"\u3000"}
          <span style={{ color: "#7187a5" }}> / </span>
          {"\u3000"}
          {String(chapter).padStart(2, "0")}{" "}
          <span style={{ color: "#7187a5" }}>
            / {String(chapters.length).padStart(2, "0")}
          </span>
        </div>
        <div
          style={{
            fontWeight: 645,
            fontSize: ru ? 150 : 162,
            lineHeight: 1.04,
            letterSpacing: "-.057em",
            marginTop: 97,
            whiteSpace: "nowrap",
          }}
        >
          {title[0]}
          <br />
          <span style={{ color: "#87c7ff" }}>{title[1]}</span>
        </div>
        <div
          style={{
            marginTop: 86,
            fontWeight: 430,
            color: "#d0dfef",
            fontSize: 69,
            letterSpacing: "-.022em",
            lineHeight: 1.39,
            width: 1210,
          }}
        >
          {copy}
        </div>
      </div>
      <div
        style={{
          position: "absolute",
          right: 134,
          top: Math.round((2160 - height) / 2),
          width,
          height,
          borderRadius: 65,
          overflow: "hidden",
          background: "#0c1626",
          boxShadow: "0 0 0 4px #b3dbff38,0 42px 130px rgba(0,0,0,.52)",
        }}
      >
        <Img
          src={staticFile("film/" + lang + "/" + file + ".png")}
          style={{ position: "absolute", top: -top, left: 0, width }}
        />
        {(id === "board" || id === "done") && (
          <div
            style={{
              position: "absolute",
              left: id === "board" ? 36 : 1166,
              top: 214,
              width: 997,
              height: 497,
              opacity: ease(time, 0.4, 0.85),
              borderRadius: 38,
              border: "7px solid #82caff",
              boxShadow: "0 0 60px #1886ff50",
            }}
          />
        )}
        {id === "confirm" && <ApprovalPointer lang={lang} time={time} />}
      </div>
    </AbsoluteFill>
  );
}

function Progress() {
  const frame = useCurrentFrame();
  return (
    <div
      style={{
        position: "absolute",
        left: 186,
        bottom: 220,
        display: "flex",
        gap: 22,
      }}
    >
      {chapters.map(({ from }) => (
        <div
          key={from}
          style={{
            width: 230,
            height: 12,
            borderRadius: 10,
            background: frame >= from ? "#82caff" : "#ffffff32",
          }}
        />
      ))}
    </div>
  );
}

export function Film({ lang }: { lang: Language }) {
  return (
    <AbsoluteFill
      style={{
        background: "#051329",
        color: "white",
        fontFamily: "Inter, sans-serif",
      }}
    >
      <Img
        src={staticFile("film/sky.webp")}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          opacity: 0.69,
        }}
      />
      <AbsoluteFill
        style={{
          background:
            "linear-gradient(100deg,#020b19e8 0%,#051428b8 37%,#02264a55 100%)",
        }}
      />
      <div
        style={{
          position: "absolute",
          top: 152,
          left: 186,
          display: "flex",
          gap: 32,
          alignItems: "center",
          fontSize: 87,
          letterSpacing: "-.048em",
          fontWeight: 640,
        }}
      >
        <Brand />
        Janosik
      </div>
      {scenes.map((scene, index) => (
        <Sequence
          key={scene.id}
          name={scene.id}
          from={scene.from}
          durationInFrames={
            (scenes[index + 1]?.from ?? durationInFrames) - scene.from
          }
        >
          <Shot scene={scene} lang={lang} />
        </Sequence>
      ))}
      <Progress />
    </AbsoluteFill>
  );
}

import { Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
export function Brand() {
  const f = useCurrentFrame(),
    { fps } = useVideoConfig(),
    s = f / fps;
  const easing = Easing.bezier(0.42, 0, 0.58, 1);
  const rot = interpolate(s % 7, [0, 3.5, 7], [-2, 2.5, -2], { easing });
  const phase = ((s + 5) % 6.5) / 1.8;
  const twinkle = (vals: number[]) =>
    interpolate(phase, [0, 0.12, 0.28, 0.44, 0.62, 1], vals, {
      extrapolateRight: "clamp",
      easing,
    });
  return (
    <div
      style={{
        position: "relative",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 110,
        height: 110,
        borderRadius: "25%",
        background: "linear-gradient(to bottom right,#2563eb,#38bdf8)",
        color: "#fff",
      }}
    >
      <svg
        style={{
          width: "62.5%",
          height: "62.5%",
          transformOrigin: "25% 90%",
          transform: "rotate(" + rot + "deg)",
        }}
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
      >
        <defs>
          <linearGradient id="film-feather" x1="0" y1="1" x2="1" y2="0">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.95" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0.72" />
          </linearGradient>
        </defs>
        <path
          d="M14.086 18.412A2 2 0 0112.67 19H5v-7.672a2 2 0 01.586-1.414L11.75 3.75a6 6 0 118.49 8.49z"
          fill="url(#film-feather)"
        />
        <path
          d="M16 8 2 22"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
        <path
          d="M16.5 15H9"
          stroke="currentColor"
          strokeWidth="1.1"
          strokeLinecap="round"
          opacity="0.6"
        />
      </svg>
      <svg
        style={{
          position: "absolute",
          top: "-6.25%",
          right: "-6.25%",
          width: "37.5%",
          height: "37.5%",
          opacity: twinkle([0, 1, 0.65, 1, 0, 0]),
          transform:
            "scale(" +
            twinkle([0.3, 1, 0.75, 1.12, 0.45, 0.3]) +
            ") rotate(" +
            twinkle([0, 24, 8, 32, 0, 0]) +
            "deg)",
        }}
        viewBox="0 0 24 24"
        fill="currentColor"
      >
        <path d="M12 0c.9 5.2 3.6 7.8 12 12-8.4 4.2-11.1 6.8-12 12-.9-5.2-3.6-7.8-12-12 8.4-4.2 11.1-6.8 12-12z" />
      </svg>
    </div>
  );
}

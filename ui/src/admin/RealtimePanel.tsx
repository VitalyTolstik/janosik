import { useId, useState } from "react";
import { Radio, RefreshCw } from "lucide-react";
import type { AdminObservabilityDto } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { useHour12, useI18n } from "@/i18n";
import { useAdminT } from "./admin-i18n";
import { Panel } from "./ui";

type Realtime = AdminObservabilityDto["jobs"]["realtime"];
type Sample = NonNullable<Realtime["samples"]>[number];

export function RealtimePanel({
  data,
  onRefresh,
  refreshing,
}: {
  data: Realtime;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const t = useAdminT();
  const { lang } = useI18n();
  const hour12 = useHour12();
  const format = new Intl.DateTimeFormat(lang, {
    hour: "2-digit",
    minute: "2-digit",
    hour12,
  });
  const time = (at: number) => format.format(at);
  const { presenceSessions, boards, clients, slowDrops, sampledAt, samples } =
    data;
  // Older API replicas include presence in clients. Never label that sum as SSE.
  const available = presenceSessions !== undefined && sampledAt !== undefined;
  const stats = [
    [t("admin.sse.active"), available ? clients : "—"],
    [t("admin.sse.boards"), boards],
    [t("admin.sse.presence"), presenceSessions ?? "—"],
    [t("admin.sse.drops"), slowDrops],
  ] as const;
  return (
    <Panel
      className="min-w-0 p-4"
      data-testid="admin-realtime"
      aria-busy={refreshing}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-ui-heading font-medium">
          <Radio aria-hidden className="size-5 shrink-0 text-primary" />
          {t("admin.sse.title")}
        </h2>
        <div className="contents">
          {available && (
            <span className="order-last w-full text-ui-label text-muted-foreground sm:order-none sm:ml-auto sm:w-auto">
              {t("admin.sse.asOf", { time: time(sampledAt) })}
            </span>
          )}
          <Button
            size="sm"
            type="button"
            variant="outline"
            onClick={onRefresh}
            disabled={refreshing}
          >
            <RefreshCw
              aria-hidden
              className={
                refreshing ? "size-4 motion-safe:animate-spin" : "size-4"
              }
            />
            <span className="sr-only min-[365px]:not-sr-only">
              {t("admin.common.refresh")}
            </span>
          </Button>
        </div>
      </div>
      <p className="mt-1 text-ui-label text-muted-foreground">
        {t("admin.sse.scope")}
      </p>
      <dl className="my-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stats.map(([label, count], i) => (
          <div key={label} className="flex min-w-0 flex-col justify-between">
            <dt className="text-ui-label text-muted-foreground">{label}</dt>
            <dd
              className={`mt-1 text-xl font-semibold tabular-nums ${i === 0 ? "text-primary" : ""}`}
            >
              {count}
            </dd>
          </div>
        ))}
      </dl>
      {!available || !samples ? (
        <p className="text-ui-label text-muted-foreground">
          {t("admin.sse.unavailable")}
        </p>
      ) : samples.length < 2 ? (
        <p className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-5 text-center text-ui-label text-muted-foreground">
          {t("admin.sse.waiting")}
        </p>
      ) : (
        <SseChart key={sampledAt} samples={samples} time={time} />
      )}
    </Panel>
  );
}

function SseChart({
  samples,
  time,
}: {
  samples: Sample[];
  time: (at: number) => string;
}) {
  const t = useAdminT();
  const [index, setIndex] = useState(samples.length - 1);
  const gradient = useId();
  const first = samples[0],
    last = samples[samples.length - 1];
  const span = Math.max(1, last.at - first.at);
  const max = Math.max(1, ...samples.map((s) => s.active));
  const x = (s: Sample) => ((s.at - first.at) / span) * 100;
  const y = (s: Sample) => 100 - (s.active / max) * 100;
  const selected = samples[index];
  const reading =
    time(selected.at) +
    " · " +
    t("admin.sse.reading", { count: selected.active });
  // A suspended server has no data during the gap. Separate the paths
  // rather than implying a continuous series or a drop to zero.
  const segments: Sample[][] = [];
  for (const s of samples) {
    const row = segments.at(-1);
    if (
      !row ||
      s.at - row[row.length - 1].at > 90_000 ||
      s.at <= row[row.length - 1].at
    )
      segments.push([s]);
    else row.push(s);
  }

  return (
    <figure className="border-t border-border pt-3">
      <figcaption className="mb-4 flex flex-wrap items-center justify-between gap-1 text-ui-label">
        <span className="font-medium">{t("admin.sse.history")}</span>
        <span className="font-medium tabular-nums text-primary">{reading}</span>
      </figcaption>
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-ui-meta tabular-nums text-muted-foreground">
        <div
          aria-hidden
          className="-my-2 flex flex-col justify-between text-right"
        >
          <span>{max}</span>
          <span>0</span>
        </div>
        <div className="relative mr-1 h-28 text-primary focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-4 focus-within:ring-offset-background">
          <svg
            aria-hidden
            className="size-full overflow-visible"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
          >
            <defs>
              <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                <stop stopColor="currentColor" stopOpacity=".23" />
                <stop offset="1" stopColor="currentColor" stopOpacity=".025" />
              </linearGradient>
            </defs>
            {[0, 50, 100].map((level) => (
              <line
                key={level}
                x2="100"
                y1={level}
                y2={level}
                className="stroke-border"
                strokeDasharray={level === 100 ? undefined : "4 4"}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {segments.map((row, i) => {
              const line = row.map((s) => x(s) + "," + y(s)).join(" ");
              return (
                <g key={i}>
                  <polygon
                    points={
                      x(row[0]) +
                      ",100 " +
                      line +
                      " " +
                      x(row[row.length - 1]) +
                      ",100"
                    }
                    fill={`url(#${gradient})`}
                  />
                  <polyline
                    points={row.length === 1 ? line + " " + line : line}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              );
            })}
          </svg>
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 w-px bg-primary/40"
            style={{ left: x(selected) + "%" }}
          />
          <span
            aria-hidden
            className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background bg-primary ring-2 ring-primary/20"
            style={{ left: x(selected) + "%", top: y(selected) + "%" }}
          />
          <input
            aria-label={t("admin.sse.history")}
            aria-valuetext={reading}
            type="range"
            min={0}
            max={samples.length - 1}
            value={index}
            onChange={(e) => setIndex(e.currentTarget.valueAsNumber)}
            onPointerMove={(e) => {
              if (e.pointerType !== "mouse" || e.buttons) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const at =
                first.at + ((e.clientX - rect.left) / rect.width) * span;
              setIndex(
                samples.reduce(
                  (n, s, i) =>
                    Math.abs(at - s.at) < Math.abs(at - samples[n].at) ? i : n,
                  0,
                ),
              );
            }}
            className="absolute inset-0 size-full cursor-crosshair opacity-0"
          />
        </div>
        <div className="col-start-2 flex justify-between gap-2">
          <span>{time(first.at)}</span>
          {span >= 120_000 && (
            <span className="hidden sm:inline">
              {time(first.at + span / 2)}
            </span>
          )}
          <span>{time(last.at)}</span>
        </div>
      </div>
    </figure>
  );
}

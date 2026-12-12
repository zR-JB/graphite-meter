import type { App } from "../../app/app";
import type { Stage } from "../../engine/run/schedule";
import { reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, untrack, type Read } from "../../lib/signal";
import { fmtLatencyRange, fmtRate } from "../../view/format";
import { STAGE } from "../../view/words";
import { tip } from "../kit/tip";
import type { ResultArc } from "./dial-model";
import { BASELINE, COLUMN_MS, Contour, RETREAT } from "./horizon-model";
import type { Live } from "./live";

let horizons = 0;

export function Horizon(props: {
  app: App;
  live: Live;
  stage: Read<Stage | null>;
  result: Read<ResultArc | null>;
  visible: () => boolean;
  dial: HTMLElement;
}): Node {
  const { app, live, stage, result } = props;
  const id = `horizon-${++horizons}`;
  const trace = new Contour();
  const latest = computed(() => live.buckets().at(-1)?.endT);
  const end = computed(() => {
    const current = stage();
    if (!current || current === "latency" || live.lens()) return null;
    const last = live.stageSamples()[current]?.last;
    if (last == null) return null;
    return (Math.floor(last / COLUMN_MS) + 1) * COLUMN_MS;
  });
  const ridge = computed(() => {
    if (!props.visible()) return null;
    const current = stage();
    if (!current) {
      if (app.run.phase() !== "idle") return null;
      app.idle.version();
      return trace.latency(app.idle.buckets, "idle");
    }
    if (current === "latency") {
      const focus = live.focus();
      if (live.lens() && live.lens() !== focus) return null;
      if (!app.run.running()) return trace.latency(live.buckets(), current);
      latest();
      return trace.latency(untrack(live.buckets), current);
    }
    const at = end();
    return at === null
      ? null
      : trace.rate(app.run.throughput, current, result()?.direction ?? current, at);
  });
  tip(() => {
    const data = ridge();
    if (!data) return "";
    const current = stage();
    const latency = !current || current === "latency";
    const title = latency
      ? "Recent latency"
      : `${STAGE[result()?.direction ?? current].label} rate`;
    const range = latency
      ? fmtLatencyRange(data.lo, data.hi)
      : `${fmtRate(data.lo, live.rateUnits())} to ${fmtRate(data.hi, live.rateUnits())}`;
    const sample = latency
      ? current
        ? "median round trips"
        : "round trips"
      : `${COLUMN_MS} ms averages`;
    return `${title} · ${range}\nBoth sides mirror ${sample}, newest at the outer edges. Peaks mark ${latency ? "longer delays" : "faster transfers"} relative to the average of up to ${BASELINE} preceding readings.`;
  })(props.dial);
  const relief = (
    <svg
      width="100%"
      height="100%"
      viewBox="-320 0 640 400"
      preserveAspectRatio="none"
      fill="none"
      stroke="currentColor"
      stroke-linecap="round"
    >
      <defs>
        <path id={id} d={() => ridge()?.path} vector-effect="non-scaling-stroke" />
      </defs>
      <g id={`${id}-side`}>
        <use href={`#${id}`} y="194" opacity="0.08" stroke-width="5" />
        {Array.from({ length: 10 }, (_, i) => {
          const t = i / 9;
          const y = 194 + 61 * t + 34 * t * t;
          return (
            <use
              href={`#${id}`}
              stroke-width={i ? 0.85 : 1.25}
              opacity={i ? 0.7 * (1 - t) ** 1.4 + 0.045 : 0.96}
              transform={`translate(0 ${y}) scale(${1 + 0.06 * t * t} ${1 - 0.66 * t})`}
            />
          );
        })}
      </g>
      <use href={`#${id}-side`} transform="scale(-1 1)" />
    </svg>
  ) as SVGSVGElement;
  let prior: ReturnType<typeof ridge> = null;
  let motion: Animation | undefined;
  let scale = 1;
  effect(() => {
    const data = ridge();
    const last = prior;
    prior = data;
    const now = document.timeline.currentTime;
    const elapsed = Number(motion?.currentTime ?? Infinity);
    motion?.cancel();
    motion = undefined;
    if (
      !data ||
      !last ||
      data.path === last.path ||
      reducedMotion() ||
      (!app.run.running() && stage())
    )
      return;
    const gap = data.time - last.time;
    if (gap <= 0 || gap > 1.5 * data.interval) return;
    const remaining = Math.max(0, 1 - elapsed / last.interval);
    scale = Math.min(1 / RETREAT, 1 + (scale - 1) * remaining) / RETREAT;
    motion = relief.animate(
      [{ transform: `scaleX(${scale})` }, { transform: "none" }],
      data.interval,
    );
    if (now !== null) motion.startTime = now;
  });
  onCleanup(() => motion?.cancel());
  return (
    <div class="horizon" aria-hidden="true" data-tone={() => stage() ?? "latency"}>
      {relief}
    </div>
  );
}

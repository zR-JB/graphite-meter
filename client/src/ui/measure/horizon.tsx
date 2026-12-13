import type { App } from "../../app/app";
import type { Stage } from "../../engine/run/schedule";
import { reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, untrack, type Read } from "../../lib/signal";
import { fmtLatencyRange, rateReading } from "../../view/format";
import { STAGE } from "../../view/words";
import { tip } from "../kit/tip";
import type { ResultArc } from "./dial-model";
import { COLUMN_MS, Contour, RETREAT } from "./horizon-model";
import type { Live } from "./live";

export function Horizon(props: {
  app: App;
  live: Live;
  stage: Read<Stage | null>;
  result: Read<ResultArc | null>;
  visible: () => boolean;
  size: Read<{ width: number; height: number }>;
}): Node {
  const { app, live, stage, result } = props;
  const trace = new Contour();
  const latest = computed(() => live.buckets().at(-1)?.endT);
  const end = computed(() => {
    const current = stage();
    if (!current || current === "latency" || live.lens()) return null;
    const last = live.stageSamples()[current]?.last;
    if (last == null) return null;
    return (Math.floor(last / COLUMN_MS) + (app.run.running() ? 0 : 1)) * COLUMN_MS;
  });
  const ridge = computed(() => {
    if (!props.visible() || live.ready()) return null;
    const current = stage();
    if (!current) return null;
    if (current === "latency") {
      const focus = live.focus();
      if (live.lens() && live.lens() !== focus) return null;
      if (!app.run.running()) return trace.latency(live.buckets());
      latest();
      return trace.latency(untrack(live.buckets));
    }
    const at = end();
    return at === null
      ? null
      : trace.rate(app.run.throughput, current, result()?.direction ?? current, at);
  });
  const explain = tip(() => {
    const data = ridge();
    const current = stage();
    if (!data || !current) return "";
    if (current === "latency")
      return `Latency · ${fmtLatencyRange(data.lo, data.hi)}\nMedian round trips, newest at the edges`;
    const units = live.rateUnits();
    const lo = rateReading(data.lo, units);
    const hi = rateReading(data.hi, units);
    const from = lo.unit === hi.unit ? lo.figure : `${lo.figure} ${lo.unit}`;
    const label = STAGE[result()?.direction ?? current].label;
    return `${label} · ${from}–${hi.figure} ${hi.unit}\n${COLUMN_MS} ms averages, newest at the edges`;
  });
  const relief = document.createElement("canvas");
  const mirror = new DOMMatrix([-1, 0, 0, 1, 0, 0]);
  const layer = (
    <div class="horizon">
      {relief}
      <span ref={explain} role="img" aria-label="Recent measurements" />
      <span ref={explain} aria-hidden="true" tabindex="-1" />
    </div>
  ) as HTMLElement;
  const shape = computed(() => ridge()?.path);
  let ink: Stage | undefined;
  const draw = () => {
    const tone = stage() ?? "latency";
    if (layer.dataset.tone !== tone) layer.dataset.tone = tone;
    const source = shape();
    if (relief.hidden !== !source) relief.hidden = !source;
    if (!source) return;
    const { width, height } = props.size();
    if (!width || !height) return;
    const dpr = Math.min(2, window.devicePixelRatio);
    const w = Math.round(width * dpr);
    const h = Math.round(height * dpr * 0.44);
    const ctx = relief.getContext("2d");
    if (!ctx) return;
    if (relief.width !== w || relief.height !== h) {
      if (relief.width !== w) relief.width = w;
      if (relief.height !== h) relief.height = h;
      ink = undefined;
    }
    if (ink !== tone) {
      ctx.lineCap = "round";
      ctx.strokeStyle = getComputedStyle(relief).color;
      ink = tone;
    }
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    const side = new Path2D(source);
    const path = new Path2D(side);
    path.addPath(side, mirror);
    for (let i = -1; i < 10; i++) {
      const t = Math.max(i, 0) / 9;
      const y = 58 + 61 * t + 34 * t * t;
      const scaleY = ((1 - 0.66 * t) * h) / 176;
      ctx.setTransform(((1 + 0.06 * t * t) * w) / 640, 0, 0, scaleY, w / 2, (y * h) / 176);
      ctx.lineWidth = ((i < 0 ? 5 : i ? 0.85 : 1.25) * dpr) / scaleY;
      ctx.globalAlpha = i < 0 ? 0.08 : i ? 0.7 * (1 - t) ** 1.4 + 0.045 : 0.96;
      ctx.stroke(path);
    }
    ctx.restore();
  };
  effect(draw);
  const theme = new MutationObserver(() => {
    ink = undefined;
    draw();
  });
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  onCleanup(() => theme.disconnect());
  let motion: Animation | undefined;
  let previous = 0;
  effect(() => {
    const data = ridge();
    const now = document.timeline.currentTime;
    if (!data || !app.run.running() || reducedMotion() || now === null) {
      motion?.cancel();
      motion = undefined;
      return;
    }
    const { time, interval } = data;
    const delta = time - previous;
    previous = time;
    if (
      motion &&
      delta === interval &&
      motion.startTime !== null &&
      motion.playState !== "finished"
    ) {
      motion.startTime = Number(motion.startTime) + interval;
      return;
    }
    if (motion && delta === 0) return;
    motion?.cancel();
    motion = relief.animate(
      [-2, -1, 0, 1].map((step) => ({ transform: `scaleX(${RETREAT ** step})` })),
      { duration: 3 * interval, fill: "both" },
    );
    motion.startTime = Number(now) - interval;
  });
  onCleanup(() => motion?.cancel());
  return layer;
}

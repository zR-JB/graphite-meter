import type { App } from "../../app/app";
import type { Stage } from "../../engine/run/schedule";
import { reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, untrack, type Read } from "../../lib/signal";
import { fmtLatencyRange, rateReading } from "../../view/format";
import { STAGE } from "../../view/words";
import { tip } from "../kit/tip";
import type { DialLayout, ResultArc } from "./dial-model";
import { COLUMN_MS, Contour } from "./horizon-model";
import type { Live } from "./live";

export function Horizon(props: {
  app: App;
  live: Live;
  stage: Read<Stage | null>;
  result: Read<ResultArc | null>;
  visible: () => boolean;
  layout: Read<DialLayout>;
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
  const view = computed(() => {
    if (!props.visible() || live.ready()) return null;
    const current = stage();
    if (!current) return null;
    if (current === "latency") {
      if (live.lens() && live.lens() !== live.focus()) return null;
      latest();
      const data = trace.latency(app.run.running() ? untrack(live.buckets) : live.buckets());
      return { left: data, right: data, tone: current };
    }
    const at = end();
    if (at === null) return null;
    const rate = (dir: "download" | "upload") => trace.rate(app.run.throughput, current, dir, at);
    const tone = result()?.direction ?? current;
    if (tone === "bidirectional") return { left: rate("download"), right: rate("upload"), tone };
    const data = rate(tone);
    return { left: data, right: data, tone };
  });
  const layer = (<div class="horizon" data-tone={() => stage() ?? "latency"} />) as HTMLElement;
  const wing = computed(() => {
    const { width, radius } = props.layout();
    return Math.max(0, width / 2 - radius);
  });
  effect(() => layer.style.setProperty("--wing", `${wing()}px`));
  const repaint: (() => void)[] = [];
  for (const side of ["left", "right"] as const) {
    const data = computed(() => view()?.[side]);
    const tone = computed(() => {
      const current = view()?.tone;
      return current === "bidirectional" ? (side === "left" ? "download" : "upload") : current;
    });
    const explain = tip(() => {
      const series = data();
      const current = tone();
      if (!series || !current) return "";
      if (current === "latency")
        return `Latency · ${fmtLatencyRange(series.lo, series.hi)}\nMedian round trips, newest at the edges`;
      const units = live.rateUnits();
      const lo = rateReading(series.lo, units);
      const hi = rateReading(series.hi, units);
      const from = lo.unit === hi.unit ? lo.figure : `${lo.figure} ${lo.unit}`;
      const newest = current === "upload" ? "near the dial" : "at the edge";
      return `${STAGE[current].label} · ${from}–${hi.figure} ${hi.unit}\n${COLUMN_MS} ms averages, newest ${newest}`;
    });
    const canvas = document.createElement("canvas");
    layer.append(
      <span ref={explain} role="img" aria-label={() => `Recent ${tone() ?? "measurements"}`}>
        {canvas}
      </span>,
    );
    let ink: Stage | undefined;
    const shape = computed(() => data()?.path);
    const draw = () => {
      const source = shape();
      const color = tone();
      if (canvas.hidden !== !source) canvas.hidden = !source;
      if (!source || !color) return;
      const width = wing();
      const { height } = props.layout();
      if (!width || !height) return;
      const dpr = Math.min(2, window.devicePixelRatio);
      const w = Math.round(width * dpr);
      const h = Math.round(height * dpr * 0.44);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        ink = undefined;
      }
      if (ink !== color) {
        canvas.dataset.tone = color;
        ctx.lineCap = "round";
        ctx.strokeStyle = getComputedStyle(canvas).color;
        ink = color;
      }
      ctx.clearRect(0, 0, w, h);
      ctx.save();
      const path = new Path2D(source);
      const left = side === "left";
      for (let i = -1; i < 10; i++) {
        const t = Math.max(i, 0) / 9;
        const y = 58 + 61 * t + 34 * t * t;
        const scaleY = ((1 - 0.66 * t) * h) / 176;
        ctx.setTransform(w / (left ? -320 : 320), 0, 0, scaleY, left ? w : 0, (y * h) / 176);
        ctx.lineWidth = ((i < 0 ? 5 : i ? 0.85 : 1.25) * dpr) / scaleY;
        ctx.globalAlpha = i < 0 ? 0.08 : i ? 0.7 * (1 - t) ** 1.4 + 0.045 : 0.96;
        ctx.stroke(path);
      }
      ctx.restore();
    };
    effect(draw);
    repaint.push(() => {
      ink = undefined;
      draw();
    });
    let motion: Animation | undefined;
    let previous = 0;
    effect(() => {
      const series = data();
      const now = document.timeline.currentTime;
      if (!series || !app.run.running() || reducedMotion() || now === null) {
        motion?.cancel();
        motion = undefined;
        return;
      }
      const { time, interval, step } = series;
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
      const frames = [-2, -1, 0, 1].flatMap((n) => {
        const frame = { transform: `scaleX(${step ** n})` };
        if (tone() !== "latency" || n === 1) return [frame];
        return [frame, { transform: `scaleX(${step ** n * 1.012})` }];
      });
      motion = canvas.animate(frames, { duration: 3 * interval, fill: "both" });
      motion.startTime = Number(now) - interval;
    });
    onCleanup(() => motion?.cancel());
  }
  const theme = new MutationObserver(() => {
    for (const paint of repaint) paint();
  });
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  onCleanup(() => theme.disconnect());
  return layer;
}

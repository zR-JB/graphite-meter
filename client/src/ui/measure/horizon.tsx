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

export function Horizon(props: {
  app: App;
  live: Live;
  stage: Read<Stage | null>;
  result: Read<ResultArc | null>;
  visible: () => boolean;
  dial: HTMLElement;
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
  const relief = document.createElement("canvas");
  const mirror = new DOMMatrix([-1, 0, 0, 1, 0, 0]);
  const layer = (
    <div class="horizon" aria-hidden="true">
      {relief}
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
    if (relief.width !== w || relief.height !== h || !ink) {
      if (relief.width !== w) relief.width = w;
      if (relief.height !== h) relief.height = h;
      const fade = ctx.createLinearGradient(0, 0, w, 0);
      for (const offset of [0, 0.13, 0.35]) {
        const color = offset === 0.13 ? "black" : "transparent";
        fade.addColorStop(offset, color);
        fade.addColorStop(1 - offset, color);
      }
      ctx.fillStyle = fade;
      ctx.lineCap = "round";
      ink = undefined;
    }
    if (ink !== tone) {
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
    ctx.resetTransform();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "destination-in";
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  };
  effect(draw);
  const theme = new MutationObserver(() => {
    ink = undefined;
    draw();
  });
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  onCleanup(() => theme.disconnect());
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
    if (!data || !last || data.path === last.path || reducedMotion() || !app.run.running()) return;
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
  return layer;
}

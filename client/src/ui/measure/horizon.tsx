import type { App } from "../../app/app";
import type { Stage } from "../../engine/run/schedule";
import { pageMs } from "../../lib/frame";
import { reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, untrack, type Read } from "../../lib/signal";
import { fmtLatencyRange, rateReading } from "../../view/format";
import { STAGE } from "../../view/words";
import { tip } from "../kit/tip";
import type { DialLayout, ResultArc } from "./dial-model";
import { COLUMN_MS, Contour, STEP } from "./horizon-model";
import type { Live } from "./live";
import { drift, painter } from "./paint";

function stroke(data: ReturnType<Contour["rate"]>) {
  if (!data) return null;
  const path = new Path2D();
  for (const segment of data.path) {
    if (segment.length === 2) path.moveTo(...segment);
    else path.bezierCurveTo(...segment);
  }
  return { ...data, path };
}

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
      const data = stroke(
        trace.latency(app.run.running() ? untrack(live.buckets) : live.buckets()),
      );
      return { left: data, right: data, tone: current };
    }
    const at = end();
    if (at === null) return null;
    const rate = (dir: "download" | "upload") =>
      stroke(trace.rate(app.run.throughput, current, dir, at));
    const tone = result()?.direction ?? current;
    if (tone === "bidirectional") return { left: rate("download"), right: rate("upload"), tone };
    const data = rate(tone);
    return { left: data, right: data, tone };
  });
  const layer = (<div class="horizon" data-tone={() => stage() ?? "latency"} />) as HTMLElement;
  const active = computed(() => {
    const current = view();
    return Boolean(current?.left || current?.right);
  });
  effect(() => layer.toggleAttribute("data-active", active()));
  effect(() => layer.toggleAttribute("data-drifting", app.run.running()));
  const span = computed(() => Math.min(props.layout().width, 3 * props.layout().radius));
  // A small dial has no room beside it.
  const wing = computed(() =>
    props.layout().radius < 60 ? 0 : Math.max(0, span() / 2 - props.layout().faceMin * 0.28),
  );
  effect(() => {
    layer.style.width = `${span()}px`;
    layer.style.setProperty("--wing", `${wing()}px`);
    // Below the scale's quarter labels.
    layer.style.setProperty("--wing-top", `${props.layout().labels[1]!.y + 9}px`);
  });
  const away = computed(() => !props.visible());
  const repaint: (() => void)[] = [];
  const themeColors = new Map<Stage, string>();
  let leftCanvas: HTMLCanvasElement | undefined;
  let leftSource: Path2D | undefined;
  let leftTone: Stage | undefined;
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
    if (side === "left") leftCanvas = canvas;
    const wingSpan = (
      <span ref={explain} role="img" aria-label={() => `Recent ${tone() ?? "measurements"}`}>
        {canvas}
      </span>
    ) as HTMLSpanElement;
    layer.append(wingSpan);
    let ink: Stage | undefined;
    let fade: CanvasGradient | undefined;
    const draw = () => {
      const source = data()?.path;
      const color = tone();
      if (canvas.hidden !== !source) canvas.hidden = !source;
      if (wingSpan.hidden !== !source) wingSpan.hidden = !source;
      if (!source || !color) return;
      if (canvas.dataset.tone !== color) canvas.dataset.tone = color;
      const width = wing();
      const { height } = props.layout();
      if (!width || !height) return;
      const dpr = Math.min(2, window.devicePixelRatio);
      const w = Math.round(width * dpr);
      const h = Math.round(height * dpr * 0.44);
      if (!w || !h) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const left = side === "left";
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        ink = undefined;
        fade = undefined;
      }
      if (
        !left &&
        leftCanvas &&
        leftSource === source &&
        leftTone === color &&
        leftCanvas.width === w &&
        leftCanvas.height === h
      ) {
        ctx.clearRect(0, 0, w, h);
        ctx.save();
        ctx.setTransform(-1, 0, 0, 1, w, 0);
        ctx.drawImage(leftCanvas, 0, 0);
        ctx.restore();
        return;
      }
      if (!fade || ink !== color) {
        let resolved = themeColors.get(color);
        if (!resolved) {
          resolved = getComputedStyle(canvas).color;
          themeColors.set(color, resolved);
        }
        fade = ctx.createLinearGradient(320, 0, 0, 0);
        // A canvas fades to "transparent" through black.
        const clear = `rgb(from ${resolved} r g b / 0)`;
        fade.addColorStop(0, clear);
        fade.addColorStop(0.4, resolved);
        fade.addColorStop(0.62, resolved);
        fade.addColorStop(1, clear);
        ctx.lineCap = "round";
        ctx.strokeStyle = fade;
        ink = color;
      }
      ctx.clearRect(0, 0, w, h);
      ctx.save();

      for (let i = -1; i < 10; i++) {
        const t = Math.max(i, 0) / 9;
        const y = 58 + 61 * t + 34 * t * t;
        const scaleY = ((1 - 0.66 * t) * h) / 176;
        ctx.setTransform(w / (left ? -320 : 320), 0, 0, scaleY, left ? w : 0, (y * h) / 176);
        ctx.lineWidth = ((i < 0 ? 5 : i ? 0.85 : 1.25) * dpr) / scaleY;
        ctx.globalAlpha = i < 0 ? 0.08 : i ? 0.7 * (1 - t) ** 1.4 + 0.045 : 0.96;
        ctx.stroke(source);
      }
      ctx.restore();
      if (left) {
        leftSource = source;
        leftTone = color;
      }
    };
    effect(draw);
    repaint.push(() => {
      themeColors.clear();
      ink = undefined;
      draw();
    });
    // The trace drifts one column an interval on the strips' frames, a little past its last sample.
    let time = 0;
    let since = 0;
    const wake = painter(
      (now) => {
        const series = data.peek();
        const moving = series && app.run.running.peek() && !reducedMotion.peek();
        const columns = moving ? Math.min(1, (now - since) / series.interval - 1) : 0;
        canvas.style.transform = moving ? `scaleX(${STEP ** columns})` : "";
        return columns < 1 && !!moving;
      },
      away,
      drift,
    );
    effect(() => {
      const series = data();
      app.run.running();
      reducedMotion();
      if (series && series.time !== time) {
        const now = pageMs();
        const next = since + series.interval;
        // A sample on time continues the drift; any other starts it over.
        since =
          series.time - time === series.interval && now - since < 3 * series.interval ? next : now;
        time = series.time;
      }
      wake();
    });
  }
  const theme = new MutationObserver(() => {
    for (const paint of repaint) paint();
  });
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  onCleanup(() => theme.disconnect());
  return layer;
}

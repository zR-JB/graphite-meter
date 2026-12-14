// A card's strip plots the stage's rate over its reply track, one bar per closed bucket, read by pointer or keys.
import type { PlotBucket, PlotRate } from "../../app/series";
import type { Direction } from "../../engine/types";
import { directions, type Stage } from "../../engine/run/schedule";
import { reducedMotion } from "../../lib/motion";
import { computed, effect, type Read, type Signal } from "../../lib/signal";
import {
  fmtDuration,
  fmtLatency,
  fmtLatencyRange,
  fmtRate,
  fmtTick,
  MISSING,
  rateUnit,
  toRateUnit,
  type RateUnits,
} from "../../view/format";
import { STAGE } from "../../view/words";
import { latencyCeilingMs } from "../../view/scales";
import { CARDS } from "./copy";
import { inView, measure, painter, scrub, setAttr, svg } from "./paint";
import {
  columnsFor,
  Lane,
  monotoneTangents,
  replyBars,
  stripScale,
  type ReplyBar,
} from "./strip-model";

const TOP_PAD = 3;
const GAP = 10;

export type Cursor = Signal<{ stage: Stage; elapsedMs: number } | null>;

interface StripProps {
  cursor: Cursor;
  away: Read<boolean>;
  stage: Stage;
  samples: () => readonly PlotRate[];
  buckets: () => readonly PlotBucket[];
  start: () => number;
  span: () => number;
  /** Transfer plots share a rate scale. The full-height idle plot uses its own range. */
  ceiling: () => number;
  latencyTop: () => number;
  /** The idle median is drawn across the track. */
  baseline: () => number | null;
  units: Read<RateUnits>;
  head?: {
    running: () => boolean;
    time: (now: number) => number;
    rate: (dir: Direction, now: number) => number | null;
  };
}

interface Row {
  label: string;
  value: string;
  mark?: string;
}

let strips = 0;
const shown = (mark: SVGElement, visible: boolean) =>
  setAttr(mark, "visibility", visible ? "inherit" : "hidden");
const fixed = (value: number) => (Math.round(value * 100) / 100).toString();

export function StageGraph(props: StripProps): HTMLElement {
  const { stage, cursor, head } = props;
  const trackOnly = stage === "latency";
  const dirs = directions(stage);
  const latencyTop = trackOnly
    ? computed(() =>
        latencyCeilingMs(
          props
            .buckets()
            .filter((b) => b.phase === stage)
            .map((b) => b.maxRttMs ?? b.medianRttMs),
        ),
      )
    : props.latencyTop;
  const paired = dirs.length === 2;
  const zero = (height: number) => (paired ? height / 2 : height);
  const rateY = (value: number, ceiling: number, height: number, lane: number) => {
    const share = Math.min(1, Math.max(0, value / ceiling));
    const baseline = zero(height);
    return baseline + (paired && lane === 0 ? 1 : -1) * share * (baseline - TOP_PAD);
  };

  // The track holds the idle median's dashed line, one bar per joined bucket and the cursor.
  const track = (<div class={trackOnly ? "track full" : "track"} />) as HTMLElement;
  const trackArt = svg("svg", "art");
  trackArt.setAttribute("aria-hidden", "true");
  const median = svg("line", "reply-median");
  const trackCursor = svg("line", "cursor");
  trackArt.append(median, trackCursor);
  track.append(trackArt);
  shown(median, false);
  shown(trackCursor, false);

  // Upload rises and download descends from the same zero so even identical rates stay distinct.
  // Live head and cursor sit in a sibling SVG so 60 fps head motion never repaints the gradient fill.
  const plot = (<div class="plot" />) as HTMLElement;
  const plotArt = svg("svg", "art");
  plotArt.setAttribute("aria-hidden", "true");
  const liveArt = svg("svg", "art");
  liveArt.setAttribute("aria-hidden", "true");
  const defs = svg("defs");
  const axis = svg("line", "axis");
  const lanes = dirs.map((direction, index) => {
    const id = `strip-${++strips}-fill`;
    const falling = paired && direction === "down";
    defs.append(
      <linearGradient
        id={id}
        class={index ? "second" : undefined}
        x2="0"
        y1={falling ? 1 : 0}
        y2={falling ? 0 : 1}
      >
        <stop offset="0" stop-opacity="0.33" />
        <stop offset="0.55" stop-opacity="0.12" />
        <stop offset="1" stop-opacity="0.01" />
      </linearGradient>,
    );
    const area = svg("path", "area");
    area.setAttribute("fill", `url(#${id})`);
    const tone = index ? " second" : "";
    const circle = (name: string, radius: number) => {
      const dot = svg("circle", name + tone);
      dot.setAttribute("r", String(radius));
      shown(dot, false);
      return dot;
    };
    const line = svg("path", `line${tone}`);
    const lead = svg("line", `line${tone}`);
    shown(lead, false);
    return {
      direction,
      index,
      line,
      area,
      lead,
      origin: circle("origin", 2.5),
      head: circle("head", 3.5),
      dot: circle("cursor-dot", 3.5),
      bins: new Lane(),
      drawn: -1,
      visible: false,
      lastTip: "",
      lastY: "",
    };
  });
  const plotCursor = svg("line", "cursor");
  shown(plotCursor, false);
  plotArt.append(defs, axis);
  for (const { area } of lanes) plotArt.append(area);
  for (const { line, origin } of lanes) plotArt.append(line, origin);
  for (const { lead, head } of lanes) liveArt.append(lead, head);
  liveArt.append(plotCursor);
  for (const { dot } of lanes) liveArt.append(dot);
  plot.append(
    plotArt,
    liveArt,
    <span class="sampling" aria-hidden="true">
      {CARDS.sampling}
    </span>,
  );

  const trackSize = measure(track);
  const plotSize = trackOnly ? trackSize : measure(plot);
  const width = computed(() => plotSize().width);
  const scale = computed(() => stripScale(props.start(), props.span(), width()));
  const axisMs = computed(() => scale().axisMs);
  const divisions = computed(() => {
    if (width() < 120) return 1;
    return width() >= 240 && axisMs() % 400 === 0 ? 4 : 2;
  });

  const latest = computed(() => props.samples().findLast((sample) => sample.stage === stage));
  const bars = computed<ReplyBar[]>(() =>
    props.away()
      ? []
      : replyBars(props.buckets(), stage, props.start(), props.span(), scale().covered),
  );
  const hasData = computed(() =>
    trackOnly ? bars().length > 0 : (latest()?.t ?? -Infinity) >= props.start(),
  );

  const limit = computed(() => {
    if (trackOnly) return latencyTop();
    const units = props.units();
    return toRateUnit(props.ceiling(), units, units.tier ?? 0);
  });
  (trackOnly ? track : plot).append(
    <div class="value-axis" aria-hidden="true">
      <span>{() => fmtTick(limit())}</span>
      <span>{() => (paired ? "0" : fmtTick(limit() / 2))}</span>
      <span>{() => (paired ? fmtTick(limit()) : "0")}</span>
      <small data-axis-unit="">
        {() => (trackOnly ? "ms" : rateUnit(props.units(), props.units().tier ?? 0))}
      </small>
    </div>,
  );
  if (!trackOnly)
    track.append(
      <span class="track-unit" data-axis-unit="" aria-hidden="true">
        {() => (bars().length ? `Latency\n0–${fmtTick(latencyTop())} ms` : "")}
      </span>,
    );

  // The reading is a time on the timeline, from a pointer or the keyboard.
  const select = (t: number | null) => {
    const current = cursor.peek();
    if (t === null) {
      if (current?.stage === stage) cursor.set(null);
      return;
    }
    const elapsedMs = t - props.start();
    if (current?.stage !== stage || current.elapsedMs !== elapsedMs)
      cursor.set({ stage, elapsedMs });
  };
  effect(() => {
    props.start();
    props.away();
    select(null);
  });
  const x = (t: number) => scale().x(t);
  const trackY = (ms: number, h: number, top: number) =>
    h - 1.5 - Math.min(1, Math.max(0, ms / top)) * (h - 3);
  const time = (when: number) => fmtDuration(Math.max(0, when - props.start()), 1);
  const samples = computed(() => {
    const start = props.start();
    const points = props
      .samples()
      .filter((sample) => sample.stage === props.stage && sample.t >= start);
    return dirs.length > 1 ? points.sort((a, b) => a.t - b.t) : points;
  });
  const timeline = computed(() => {
    const times: number[] = [];
    for (const { t } of trackOnly ? bars() : samples()) if (times.at(-1) !== t) times.push(t);
    return times;
  });
  const nearest = (t: number) => {
    let best: number | undefined;
    for (const time of timeline())
      if (best === undefined || Math.abs(time - t) < Math.abs(best - t)) best = time;
    return best;
  };
  const reading = computed(() => {
    const focus = cursor();
    if (focus?.stage !== stage || props.away() || !hasData()) return null;
    const t = nearest(props.start() + focus.elapsedMs);
    if (t === undefined) return null;
    const reply = (bar: ReplyBar): Row => ({
      label: STAGE.latency.label,
      value: bar.lo < bar.hi ? fmtLatencyRange(bar.lo, bar.hi) : fmtLatency(bar.lo),
    });
    const rows: Row[] = [];
    const values = dirs.map((dir, index) => {
      const point = samples().find((s) => s.dir === dir && s.t0 <= t && s.t1 >= t);
      rows.push({
        label: paired ? STAGE[index ? "upload" : "download"].label : CARDS.rate,
        value: point ? fmtRate(point.bytesPerSec, props.units()) : MISSING,
        mark: paired ? (index ? "↑" : "↓") : undefined,
      });
      return point?.bytesPerSec ?? null;
    });
    const bar = bars().find((b) => (trackOnly ? b.t === t : t >= b.t0 && t <= b.t1));
    if (bar) rows.push(reply(bar));
    return { t, x: x(t), time: time(t), rows, values, bar };
  });

  const graph = (
    <div
      class={trackOnly ? "graph replies" : "graph"}
      data-tone={props.stage}
      role="slider"
      tabindex={() => (hasData() ? 0 : -1)}
      aria-label={trackOnly ? CARDS.idleOverTime : CARDS.overTime(STAGE[stage].label)}
      aria-disabled={() => (hasData() ? undefined : "true")}
      aria-valuemin="0"
      aria-valuemax={() => Math.round(props.span())}
      aria-valuenow={() => Math.round(reading() ? reading()!.t - props.start() : props.span())}
      aria-valuetext={() => {
        const now = reading();
        return now
          ? `${now.time}: ${now.rows.map((row) => `${row.label} ${row.value}`).join(", ")}`
          : time(props.start() + props.span());
      }}
      {...scrub({
        points: timeline,
        selected: () => reading()?.t ?? null,
        nearest: (ratio) => nearest(scale().time(ratio)),
        focus: () => timeline().at(-1),
        select,
      })}
    >
      {!trackOnly && plot}
      {track}
    </div>
  ) as HTMLElement;

  // Each reply bar spans its group's fastest to slowest reply on a whole pixel, clamped under an arrowhead past the top; only changes are written.
  type Mark = {
    line: SVGLineElement;
    over?: SVGPathElement;
    x?: number;
    low?: number;
    high?: number;
  };
  const marks: Mark[] = [];
  const drawBar = (mark: Mark, bar: ReplyBar, h: number, top: number, cursor = false) => {
    const at = Math.round(x(bar.t));
    const low = trackY(bar.lo, h, top);
    const high = Math.min(trackY(bar.hi, h, top), low - 1.5);
    const clamped = !cursor && bar.hi > top;
    if (mark.x === at && mark.low === low && mark.high === high && !!mark.over === clamped) return;
    if (mark.x !== at) {
      mark.line.setAttribute("x1", String(at));
      mark.line.setAttribute("x2", String(at));
      mark.x = at;
    }
    setAttr(mark.line, "y1", fixed(low));
    setAttr(mark.line, "y2", fixed(high));
    mark.low = low;
    mark.high = high;
    if (clamped) {
      if (!mark.over) mark.line.after((mark.over = svg("path", "reply-over")));
      setAttr(mark.over, "d", `M${at - 2.5} 5.5L${at} 0.5L${at + 2.5} 5.5Z`);
    } else if (mark.over) {
      mark.over.remove();
      mark.over = undefined;
    }
  };
  effect(() => {
    const { width: w, height: h } = trackSize();
    trackArt.setAttribute("width", String(w));
    trackArt.setAttribute("height", String(h));
    trackCursor.setAttribute("y2", String(h));
  });
  effect(() => {
    if (props.away()) return;
    const h = trackSize().height;
    const top = latencyTop() || 1;
    const list = bars();
    const baseline = list.length ? props.baseline() : null;
    shown(median, baseline !== null);
    if (baseline !== null) {
      const y = fixed(trackY(baseline, h, top));
      setAttr(median, "x2", fixed(scale().covered));
      setAttr(median, "y1", y);
      setAttr(median, "y2", y);
    }
    list.forEach((bar, index) => {
      const mark = (marks[index] ??= {
        line: trackArt.insertBefore(svg("line", "reply"), trackCursor),
      });
      drawBar(mark, bar, h, top);
    });
    while (marks.length > list.length) {
      const extra = marks.pop()!;
      extra.line.remove();
      extra.over?.remove();
    }
  });

  // The readout is a plate beside the cursor on a side it fits, in the half of the plot the curve leaves free.
  const keys = [...dirs.map((_, index) => (index ? "second" : "line")), "reply"];
  const readout = (
    <span class="inspect-card readout" aria-hidden="true">
      <small>{() => reading()?.time ?? ""}</small>
      {keys.map((key, index) => {
        const row = computed(() => reading()?.rows[index]);
        return (
          <span class="row" hidden={() => !row()}>
            <i class="key" data-key={key} />
            {() => {
              const shown = row();
              return shown?.mark ? `${shown.mark} ${shown.value}` : (shown?.value ?? "");
            }}
          </span>
        );
      })}
    </span>
  ) as HTMLElement;
  graph.append(
    readout,
    <div class="time-axis" aria-hidden="true">
      {() => {
        const n = divisions();
        const ms = axisMs();
        if (!ms) return null;
        return Array.from({ length: n + 1 }, (_, i) => (
          <span>{`${fmtTick((ms * i) / n / 1000)}${i === n ? " s" : ""}`}</span>
        ));
      }}
    </div>,
  );
  // Its width is measured, never read on a move; it hides until known.
  const plate = measure(readout);
  let placed = false;
  effect(() => {
    const now = reading();
    readout.classList.toggle("shown", !!now);
    if (!now) {
      placed = false;
      return;
    }
    const wide = plate().width;
    const room = width();
    readout.classList.toggle("unmeasured", !wide);
    const after = now.x + GAP + wide;
    const before = now.x - GAP;
    const right =
      after <= room
        ? after
        : before >= wide
          ? before
          : Math.min(room, Math.max(wide, now.x + wide / 2));
    const down = now.values[0] ?? 0;
    const low = paired ? (now.values[1] ?? 0) > down : down > props.ceiling() / 2;
    readout.classList.toggle("low", low);
    readout.style.transition = placed ? "" : "none";
    readout.style.translate = `${Math.round(right - room)}px 0`;
    placed = true;
  });

  // The reading marks a dot on each lane's curve and its reply bar drawn over the track.
  const replyMark: Mark = { line: svg("line", "reply reply-cursor") };
  trackArt.append(replyMark.line);
  effect(() => {
    const now = reading();
    lanes.forEach(({ dot, index }) => {
      const value = now?.values[index] ?? null;
      shown(dot, value !== null);
      if (value === null || !now) return;
      setAttr(dot, "cx", fixed(now.x));
      setAttr(dot, "cy", fixed(rateY(value, props.ceiling() || 1, plotSize().height, index)));
    });
    shown(replyMark.line, !!now?.bar);
    if (now?.bar) drawBar(replyMark, now.bar, trackSize().height, latencyTop() || 1, true);
  });
  effect(() => {
    const focus = cursor();
    const compare =
      focus &&
      focus.stage !== stage &&
      focus.stage !== "latency" &&
      !trackOnly &&
      !props.away() &&
      hasData() &&
      focus.elapsedMs <= props.span();
    const left = compare ? x(props.start() + focus.elapsedMs) : reading()?.x;
    graph.classList.toggle("comparing", !!compare);
    for (const [line, height] of [
      [trackCursor, trackSize().height],
      [plotCursor, plotSize().height],
    ] as const) {
      shown(line, left !== undefined);
      if (left === undefined) continue;
      const at = String(Math.round(left) + 0.5);
      setAttr(line, "x1", at);
      setAttr(line, "x2", at);
      setAttr(line, "y2", String(height));
    }
  });
  if (trackOnly) return graph;

  // Only a short lead and its dot move between samples. A recovery gets no lead from the old line.
  const seen = inView(graph, false);
  const away = computed(() => props.away() || !seen());
  let dirty = true;
  let xs = new Float64Array(0);
  let ys = new Float64Array(0);
  let tangents = new Float64Array(0);

  function curve(plot: (typeof lanes)[number], n: number, height: number, ceiling: number) {
    const { bins: lane, index, origin, lead } = plot;
    if (xs.length < n) {
      const room = Math.max(lane.t.length, xs.length * 2);
      xs = new Float64Array(room);
      ys = new Float64Array(room);
      tangents = new Float64Array(room);
    }
    const px = scale.peek().x;
    for (let i = 0; i < n; i++) {
      xs[i] = px(lane.t[i]!);
      ys[i] = rateY(lane.v[i]!, ceiling, height, index);
    }
    monotoneTangents(xs, ys, n, tangents, lane.line);
    const floor = zero(height);
    let path = "";
    let wash = "";
    let first = 0;
    for (let i = 0; i < n; i++) {
      const to = `${fixed(xs[i]!)} ${fixed(ys[i]!)}`;
      let part: string;
      if (i === first) part = `M${to}`;
      else {
        const third = (xs[i]! - xs[i - 1]!) / 3;
        part = `C${fixed(xs[i - 1]! + third)} ${fixed(ys[i - 1]! + tangents[i - 1]! * third)} ${fixed(
          xs[i]! - third,
        )} ${fixed(ys[i]! - tangents[i]! * third)} ${to}`;
      }
      path += part;
      wash += part;
      if (i + 1 === n || lane.line[i] !== lane.line[i + 1]) {
        wash += `L${fixed(xs[i]!)} ${floor}L${fixed(xs[first]!)} ${floor}Z`;
        first = i + 1;
      }
    }
    setAttr(plot.line, "d", path);
    setAttr(plot.area, "d", wash);
    const hasPath = path.length > 0;
    plot.line.classList.toggle("drawn", hasPath);
    plot.area.classList.toggle("drawn", wash.length > 0);
    const delayed = n > 0 && xs[0]! > 5 && Math.abs(ys[0]! - floor) > TOP_PAD;
    shown(origin, delayed);
    if (delayed) {
      setAttr(origin, "cx", fixed(xs[0]!));
      setAttr(origin, "cy", fixed(ys[0]!));
    }
    if (n) {
      setAttr(lead, "x1", fixed(xs[n - 1]!));
      setAttr(lead, "y1", fixed(ys[n - 1]!));
    }
  }

  function draw(now: number): boolean {
    const h = plotSize.peek().height;
    const ceiling = props.ceiling() || 1;
    const leading = head?.running() && hasData.peek() ? head : null;
    const t = leading?.time(now) ?? Infinity;
    const snap = Math.min(2, window.devicePixelRatio || 1);
    const quant = (v: number) => String(Math.round(v * snap) / snap);
    const tip = leading ? quant(scale.peek().x(t)) : "";
    const current = leading ? latest.peek()?.continuityId : undefined;
    for (const plot of lanes) {
      const { bins, lead, head: dot } = plot;
      let n = bins.n;
      while (n && bins.t[n - 1]! >= t) n--;
      const rate =
        leading && n && bins.line[n - 1] === current ? leading.rate(plot.direction, now) : null;
      const visible = rate !== null;
      if (dirty || plot.drawn !== n) {
        plot.drawn = n;
        curve(plot, n, h, ceiling);
        plot.lastTip = "";
        plot.lastY = "";
      }
      if (visible !== plot.visible) {
        plot.visible = visible;
        shown(lead, visible);
        shown(dot, visible);
      }
      if (rate === null) continue;
      const y = quant(rateY(rate, ceiling, h, plot.index));
      if (tip !== plot.lastTip) {
        plot.lastTip = tip;
        setAttr(lead, "x2", tip);
        setAttr(dot, "cx", tip);
      }
      if (y !== plot.lastY) {
        plot.lastY = y;
        setAttr(lead, "y2", y);
        setAttr(dot, "cy", y);
      }
    }
    dirty = false;
    return !!leading && !reducedMotion.peek();
  }

  const wake = painter(draw, away);
  effect(() => {
    if (away()) return;
    const start = props.start();
    const span = props.span();
    const columns = columnsFor(scale().covered);
    const samples = props.samples();
    for (const lane of lanes) lane.bins.fill(samples, stage, lane.direction, start, span, columns);
    dirty = true;
    wake();
  });
  effect(() => {
    if (away()) return;
    props.ceiling();
    head?.running();
    reducedMotion();
    dirty = true;
    wake();
  });
  effect(() => {
    const { width: w, height: h } = plotSize();
    const ws = String(w);
    const hs = String(h);
    setAttr(plotArt, "width", ws);
    setAttr(plotArt, "height", hs);
    setAttr(liveArt, "width", ws);
    setAttr(liveArt, "height", hs);
    const baseline = String(paired ? zero(h) : h - 0.5);
    setAttr(axis, "x2", ws);
    setAttr(axis, "y1", baseline);
    setAttr(axis, "y2", baseline);
    dirty = true;
    wake(true);
  });
  return graph;
}

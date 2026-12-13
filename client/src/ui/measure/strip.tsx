// A card's strip plots the stage's rate over its reply track, one bar per closed bucket, read by pointer or keys.
import type { PlotBucket, PlotRate } from "../../app/series";
import type { Direction } from "../../engine/types";
import type { Stage, TransferStage } from "../../engine/run/schedule";
import { reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, type Read, type Signal } from "../../lib/signal";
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
import { warmTips } from "../kit/tip";
import { CARDS } from "./copy";
import { inView, measure, painter, scrub, setAttr, svg } from "./paint";
import {
  columnsFor,
  Lane,
  monotoneTangents,
  nearestIndex,
  replyBars,
  stripScale,
  type ReplyBar,
} from "./strip-model";

const TOP_PAD = 3;
const GAP = 10;

/** The running stage's leading edge at a frame holds now on the timeline and each lane's glided rate (bytes/s). */
export interface Head {
  t: number;
  values: number[];
}

interface StripProps {
  cursor: Signal<{ stage: Stage; elapsedMs: number } | null>;
  away: Read<boolean>;
  stage: Stage;
  /** Lanes go by direction, one for download or upload, two for bidirectional, none for the latency card. */
  dirs: readonly Direction[];
  samples: () => readonly PlotRate[];
  /** Changes only when this stage's samples do. */
  own: () => unknown;
  buckets: () => readonly PlotBucket[];
  start: () => number;
  span: () => number;
  /** Transfer plots share a rate scale. The full-height idle plot uses its own range. */
  ceiling: () => number;
  latencyTop: () => number;
  /** The idle median is drawn across the track. */
  baseline: () => number | null;
  units: Read<RateUnits>;
  /** The stage runs on its own rates, so its leading edge moves every frame. */
  live: () => boolean;
  /** Writes the leading edge at `now` into `head`; false when there is none. */
  head: (now: number, head: Head) => boolean;
  active: (now: number) => boolean;
  label: string;
}

interface Row {
  label: string;
  value: string;
  mark?: string;
  /** The readout keys the row to the first lane's line, the second's, or a reply bar. */
  key: "line" | "second" | "reply";
}

let strips = 0;
const STEP: Partial<Record<string, number>> = {
  ArrowLeft: -1,
  ArrowDown: -1,
  ArrowRight: 1,
  ArrowUp: 1,
};

const shown = (mark: SVGElement, visible: boolean) =>
  setAttr(mark, "visibility", visible ? "inherit" : "hidden");
const fixed = (value: number) => (Math.round(value * 100) / 100).toString();

export function StageGraph(props: StripProps): HTMLElement {
  const { dirs } = props;
  const trackOnly = dirs.length === 0;
  const paired = dirs.length === 2;
  const zero = (height: number) => (paired ? height / 2 : height);
  const rateY = (value: number, ceiling: number, height: number, lane: number) => {
    const share = Math.min(1, Math.max(0, value / ceiling));
    const baseline = zero(height);
    return baseline + (paired && lane === 0 ? 1 : -1) * share * (baseline - TOP_PAD);
  };
  const phase = props.stage as PlotBucket["phase"];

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
  const plot = (<div class="plot" />) as HTMLElement;
  const plotArt = svg("svg", "art");
  plotArt.setAttribute("aria-hidden", "true");
  const defs = svg("defs");
  const areas = dirs.map((direction, index) => {
    const gradient = svg("linearGradient", index ? "second" : "");
    gradient.id = `strip-${++strips}-fill`;
    gradient.setAttribute("x2", "0");
    gradient.setAttribute("y1", paired && direction === "down" ? "1" : "0");
    gradient.setAttribute("y2", paired && direction === "down" ? "0" : "1");
    for (const [offset, opacity] of [
      ["0", "0.33"],
      ["0.55", "0.12"],
      ["1", "0.01"],
    ] as const) {
      const stop = svg("stop");
      stop.setAttribute("offset", offset);
      stop.setAttribute("stop-opacity", opacity);
      gradient.append(stop);
    }
    defs.append(gradient);
    const area = svg("path", "area");
    area.setAttribute("fill", `url(#${gradient.id})`);
    return area;
  });
  const axis = svg("line", "axis");
  const lines = dirs.map((_, index) => svg("path", index ? "line second" : "line"));
  const starts = dirs.map((_, index) => {
    const dot = svg("circle", index ? "origin second" : "origin");
    dot.setAttribute("r", "2.5");
    shown(dot, false);
    return dot;
  });
  const leads = dirs.map((_, index) => svg("line", index ? "line second" : "line"));
  const heads = dirs.map((_, index) => svg("circle", index ? "head second" : "head"));
  for (const lead of leads) shown(lead, false);
  for (const head of heads) {
    head.setAttribute("r", "3.5");
    shown(head, false);
  }
  const plotCursor = svg("line", "cursor");
  shown(plotCursor, false);
  plotArt.append(defs, axis, ...areas, ...lines, ...starts, ...leads, ...heads, plotCursor);
  plot.append(
    plotArt,
    <span class="sampling" aria-hidden="true">
      {CARDS.sampling}
    </span>,
  );

  const sizes = measure({ plot, track });
  const plotWidth = computed(() => sizes.plot().width);
  const width = () => (trackOnly ? sizes.track().width : plotWidth());
  const scale = computed(() => stripScale(props.start(), props.span(), width()));
  const axisMs = computed(() => scale().axisMs);
  const divisions = computed(() => (width() >= 240 && axisMs() % 400 === 0 ? 4 : 2));

  const latest = computed(() => {
    props.own();
    return props.samples().findLast((sample) => sample.stage === props.stage);
  });
  const bars = computed<ReplyBar[]>(() =>
    props.away()
      ? []
      : replyBars(props.buckets(), phase, props.start(), props.span(), scale().covered),
  );
  const hasData = computed(() =>
    trackOnly ? bars().length > 0 : (latest()?.t ?? -Infinity) >= props.start(),
  );

  const limit = computed(() => {
    if (trackOnly) return props.latencyTop();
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
        {() => (bars().length ? `0–${fmtTick(props.latencyTop())}\nms` : "")}
      </span>,
    );

  // The reading is a time on the timeline, from a pointer or the keyboard.
  const { cursor, stage } = props;
  const point = (t: number) => {
    const current = cursor.peek();
    const elapsedMs = t - props.start();
    if (current?.stage !== stage || current.elapsedMs !== elapsedMs)
      cursor.set({ stage, elapsedMs });
  };
  const release = () => {
    if (cursor.peek()?.stage === stage) cursor.set(null);
  };
  onCleanup(release);
  let keyboard = false;
  const x = (t: number) => scale().x(t);
  const trackY = (ms: number, h: number) =>
    h - 1.5 - Math.min(1, Math.max(0, ms / (props.latencyTop() || 1))) * (h - 3);
  const time = (when: number) => fmtDuration(Math.max(0, when - props.start()), 1);
  const samples = computed(() => {
    props.own();
    const start = props.start();
    const points = props
      .samples()
      .filter((sample) => sample.stage === props.stage && sample.t >= start);
    return dirs.length > 1 ? points.sort((a, b) => a.t - b.t) : points;
  });
  const timeline = () => (trackOnly ? bars() : samples());
  const reading = computed(() => {
    const focus = cursor();
    if (focus?.stage !== stage || props.away() || !hasData()) return null;
    const t = props.start() + focus.elapsedMs;
    const reply = (bar: ReplyBar): Row => ({
      label: STAGE.latency.label,
      value: bar.lo < bar.hi ? fmtLatencyRange(bar.lo, bar.hi) : fmtLatency(bar.lo),
      key: "reply",
    });
    const points = timeline();
    const index = nearestIndex(points.length, (i) => points[i]!.t, t);
    if (trackOnly) {
      const found = bars()[index];
      return found
        ? {
            t: found.t,
            x: x(found.t),
            time: time(found.t),
            rows: [reply(found)],
            values: [],
            bar: found,
          }
        : null;
    }
    const first = samples()[index];
    if (!first) return null;
    const nearest = dirs.map((dir) =>
      samples().find(
        (sample) => sample.dir === dir && sample.t0 <= first.t && sample.t1 >= first.t,
      ),
    );
    const rows: Row[] = nearest.map((sample, index) => ({
      label: dirs.length > 1 ? STAGE[index ? "upload" : "download"].label : CARDS.rate,
      value: sample ? fmtRate(sample.bytesPerSec, props.units()) : MISSING,
      mark: dirs.length > 1 ? (index ? "↑" : "↓") : undefined,
      key: index ? "second" : "line",
    }));
    const bar = bars().find((each) => first.t >= each.t0 && first.t <= each.t1) ?? null;
    if (bar) rows.push(reply(bar));
    return {
      t: first.t,
      x: x(first.t),
      time: time(first.t),
      rows,
      values: nearest.map((sample) => sample?.bytesPerSec ?? null),
      bar,
    };
  });

  const graph = (
    <div
      class={trackOnly ? "graph replies" : "graph"}
      data-tone={props.stage}
      role="slider"
      tabindex={() => (hasData() ? 0 : -1)}
      aria-label={props.label}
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
      {...scrub(
        (event) => {
          const box = graph.getBoundingClientRect();
          const points = timeline();
          if (!points.length) return;
          const t = scale().time((event.clientX - box.left) / (box.width || 1));
          point(points[nearestIndex(points.length, (i) => points[i]!.t, t)]!.t);
        },
        () => clear(),
      )}
      onpointerleave={(event) => {
        if (event.pointerType === "touch") return;
        if (cursor.peek()?.stage === stage) warmTips();
        clear();
      }}
      onfocus={(event) => {
        if (!event.currentTarget.matches(":focus-visible")) return;
        keyboard = true;
        step("End");
      }}
      onblur={() => {
        keyboard = false;
        release();
      }}
      onkeydown={(event) => {
        if (event.key === "Escape") {
          if (cursor.peek()?.stage !== stage) return;
          release();
        } else if (!step(event.key)) return;
        event.preventDefault();
      }}
    >
      {!trackOnly && plot}
      {track}
    </div>
  ) as HTMLElement;
  function clear(): void {
    if (!keyboard) release();
  }
  function step(key: string): boolean {
    const delta = STEP[key];
    if (delta === undefined && key !== "Home" && key !== "End") return false;
    const points = timeline();
    if (!points.length) return false;
    const now = reading()?.t;
    let index = key === "Home" ? 0 : points.length - 1;
    if (delta && now !== undefined) {
      index = nearestIndex(points.length, (i) => points[i]!.t, now);
      while (points[index]?.t === now) index += delta;
    }
    point(points[Math.min(points.length - 1, Math.max(0, index))]!.t);
    return true;
  }
  // A new run's strip starts without the last one's reading.
  effect(() => {
    props.start();
    if (props.away()) keyboard = false;
    release();
  });

  // Each reply bar spans its group's fastest to slowest reply on a whole pixel, clamped under an arrowhead past the top; only changes are written.
  const marks: { line: SVGLineElement; over: SVGPathElement | null; key: string }[] = [];
  let medianAt = "";
  effect(() => {
    const { width: w, height: h } = sizes.track();
    trackArt.setAttribute("width", String(w));
    trackArt.setAttribute("height", String(h));
    trackCursor.setAttribute("y2", String(h));
  });
  effect(() => {
    if (props.away()) return;
    const h = sizes.track().height;
    const top = props.latencyTop() || 1;
    const y = (ms: number) => trackY(ms, h);
    const list = bars();
    const baseline = list.length ? props.baseline() : null;
    if (baseline !== null) setAttr(median, "x2", fixed(scale().covered));
    const medianY = baseline === null ? "" : fixed(y(baseline));
    if (medianY !== medianAt) {
      medianAt = medianY;
      shown(median, baseline !== null);
      // Without a median the line hides where it was; an empty length is no coordinate.
      if (baseline !== null) {
        median.setAttribute("y1", medianY);
        median.setAttribute("y2", medianY);
      }
    }
    list.forEach((bar, index) => {
      const at = Math.round(x(bar.t));
      const low = y(bar.lo);
      const high = Math.min(y(bar.hi), low - 1.5);
      const clamped = bar.hi > top;
      const key = `${at} ${fixed(low)} ${fixed(high)} ${clamped}`;
      let mark = marks[index];
      if (!mark) {
        mark = { line: svg("line", "reply"), over: null, key: "" };
        trackArt.insertBefore(mark.line, trackCursor);
        marks.push(mark);
      }
      if (mark.key === key) return;
      mark.key = key;
      mark.line.setAttribute("x1", String(at));
      mark.line.setAttribute("x2", String(at));
      setAttr(mark.line, "y1", fixed(low));
      setAttr(mark.line, "y2", fixed(high));
      if (clamped && !mark.over) {
        mark.over = svg("path", "reply-over");
        mark.line.after(mark.over);
      } else if (!clamped && mark.over) {
        mark.over.remove();
        mark.over = null;
      }
      mark.over?.setAttribute("d", `M${at - 2.5} 5.5L${at} 0.5L${at + 2.5} 5.5Z`);
    });
    for (const extra of marks.splice(list.length)) {
      extra.line.remove();
      extra.over?.remove();
    }
  });

  // The readout is a plate beside the cursor on a side it fits, in the half of the plot the curve leaves free.
  const keys: Row["key"][] = [
    ...dirs.map((_, index): Row["key"] => (index ? "second" : "line")),
    "reply",
  ];
  const readout = (
    <span class="inspect-card readout" aria-hidden="true">
      <small>{() => reading()?.time ?? ""}</small>
      {keys.map((key) => {
        const row = computed(() => reading()?.rows.find((each) => each.key === key) ?? null);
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
  const plate = measure({ readout }).readout;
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
  const dots = dirs.map((_, index) => svg("circle", index ? "cursor-dot second" : "cursor-dot"));
  for (const dot of dots) {
    dot.setAttribute("r", "3.5");
    shown(dot, false);
  }
  plotArt.append(...dots);
  const replyMark = svg("line", "reply reply-cursor");
  shown(replyMark, false);
  trackArt.append(replyMark);
  effect(() => {
    const now = reading();
    const h = sizes.plot().height;
    const ceiling = props.ceiling() || 1;
    dots.forEach((dot, index) => {
      const value = now?.values[index] ?? null;
      shown(dot, value !== null);
      if (value === null) return;
      setAttr(dot, "cx", fixed(now!.x));
      setAttr(dot, "cy", fixed(rateY(value, ceiling, h, index)));
    });
    const bar = now?.bar ?? null;
    shown(replyMark, !!bar);
    if (!bar) return;
    const th = sizes.track().height;
    const y = (ms: number) => trackY(ms, th);
    const at = String(Math.round(x(bar.t)));
    const low = y(bar.lo);
    setAttr(replyMark, "x1", at);
    setAttr(replyMark, "x2", at);
    setAttr(replyMark, "y1", fixed(low));
    setAttr(replyMark, "y2", fixed(Math.min(y(bar.hi), low - 1.5)));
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
      [trackCursor, sizes.track().height],
      [plotCursor, sizes.plot().height],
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
  const lanes = dirs.map(() => new Lane());
  const drawn = dirs.map(() => -1);
  const head: Head = { t: 0, values: dirs.map(() => 0) };
  let xs = new Float64Array(0);
  let ys = new Float64Array(0);
  let tangents = new Float64Array(0);

  function curve(lane: Lane, index: number, n: number, height: number, ceiling: number) {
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
    setAttr(lines[index]!, "d", path);
    setAttr(areas[index]!, "d", wash);
    const origin = starts[index]!;
    const delayed = n > 0 && xs[0]! > 5 && ys[0]! < height - 3;
    shown(origin, delayed);
    if (delayed) {
      setAttr(origin, "cx", fixed(xs[0]!));
      setAttr(origin, "cy", fixed(ys[0]!));
    }
    if (n) {
      setAttr(leads[index]!, "x1", fixed(xs[n - 1]!));
      setAttr(leads[index]!, "y1", fixed(ys[n - 1]!));
    }
  }

  function draw(now: number): boolean {
    const h = sizes.plot.peek().height;
    const ceiling = props.ceiling() || 1;
    const leading = props.live() && hasData.peek() && props.head(now, head);
    const tip = leading ? fixed(scale.peek().x(head.t)) : "";
    const current = leading ? latest.peek()?.continuityId : undefined;
    for (let index = 0; index < lanes.length; index++) {
      const lane = lanes[index]!;
      let n = lane.n;
      while (leading && n && lane.t[n - 1]! >= head.t) n--;
      const lead = leads[index]!;
      const dot = heads[index]!;
      const moving = leading && n > 0 && lane.line[n - 1] === current;
      if (drawn[index] !== n) {
        drawn[index] = n;
        curve(lane, index, n, h, ceiling);
        shown(lead, moving);
        shown(dot, moving);
      }
      if (!moving) continue;
      const y = fixed(rateY(head.values[index]!, ceiling, h, index));
      setAttr(lead, "x2", tip);
      setAttr(lead, "y2", y);
      setAttr(dot, "cx", tip);
      setAttr(dot, "cy", y);
    }
    return leading && !reducedMotion.peek() && props.active(now);
  }

  const wake = painter(draw, away);
  effect(() => {
    if (away()) return;
    props.own();
    const start = props.start();
    const span = props.span();
    const columns = columnsFor(scale().covered);
    for (const [index, lane] of lanes.entries())
      lane.fill(props.samples(), stage as TransferStage, dirs[index]!, start, span, columns);
    drawn.fill(-1);
    wake();
  });
  effect(() => {
    if (away()) return;
    props.ceiling();
    props.live();
    reducedMotion();
    drawn.fill(-1);
    wake();
  });
  effect(() => {
    const { width: w, height: h } = sizes.plot();
    setAttr(plotArt, "width", String(w));
    setAttr(plotArt, "height", String(h));
    const baseline = String(paired ? zero(h) : h - 0.5);
    setAttr(axis, "x2", String(w));
    setAttr(axis, "y1", baseline);
    setAttr(axis, "y2", baseline);
    drawn.fill(-1);
    wake(true);
  });
  return graph;
}

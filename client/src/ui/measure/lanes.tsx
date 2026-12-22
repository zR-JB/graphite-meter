// The latency lanes: a row per probe population, its figures and its spread as a box plot on one shared axis.
import type { App } from "../../app/app";
import type { AddedLatency, LatencySummary } from "../../engine/measure/latency";
import type { Stage } from "../../engine/run/schedule";
import { For, Show } from "../../lib/dom";
import { Glide, handoff, reducedMotion } from "../../lib/motion";
import { computed, effect, signal, type Read } from "../../lib/signal";
import { fmtAddedMs, fmtLatency, fmtTick, MISSING } from "../../view/format";
import { POPULATION, reasonLabel, serverLabel, STAGE, STAGE_STATE, TIP } from "../../view/words";
import { announceChanges } from "../kit/announce";
import { Icon } from "../kit/icon";
import { tipGroup } from "../kit/rove";
import { ServerScope } from "../kit/scope";
import { clip, term, tip } from "../kit/tip";
import { runningStage } from "./cards-model";
import { LANES } from "./copy";
import {
  accountingNotice,
  fmtTimeouts,
  laneDescription,
  lanesAxisMs,
  NAMES,
  nearestMetric,
  present,
  serverHandling,
  MARKS,
  TIMEOUTS_WARN,
  timeoutShare,
  timeoutsTip,
  values,
  type Metric,
  type Values,
} from "./lanes-model";
import type { Live } from "./live";
import { drift, inView, measure, painter, scrub, setAttr } from "./paint";

export interface LaneInput {
  stage: Stage;
  summary: LatencySummary | null;
  /** The newest reply's median while the stage runs; the live view marks it. */
  current?: number | null;
  /** The stage runs now, its warmup included: the row washes in. */
  active?: boolean;
  failure?: string;
}

/** What stands beside the title: why the idle stage failed, a choice of whose latency to show, or whose it is. */
type LanesHead =
  | { kind: "none" }
  | { kind: "failure"; text: string }
  | { kind: "picker"; node: Node }
  | { kind: "source"; text: string };

/** Marks keep this margin, so one at either end of the axis stays whole. */
const EDGE = 7;
const NONE: LanesHead = { kind: "none" };

/** The lanes of a live run ("bare": marks glide, the latest reply is marked) or a saved result ("compact"), in stage order. */
export function LatencyProfileView(props: {
  lanes: () => readonly LaneInput[];
  variant?: "bare" | "compact";
  label?: string;
  added?: () => AddedLatency | null;
  head?: () => LanesHead;
  beat?: () => number | null;
  /** While it holds the marks draw nothing, and they draw again as the lanes return. */
  away?: Read<boolean>;
}): HTMLElement {
  const live = props.variant !== "compact";
  const rows = props.lanes;
  const idleCenter = computed(
    () => rows().find((lane) => lane.stage === "latency")?.summary?.p50Ms ?? null,
  );
  const axis = computed(() => lanesAxisMs(rows().map((lane) => lane.summary)));
  const idleMark = new Glide();
  const ticks = handoff(
    () => [0, axis() / 2, axis()].map((tick) => fmtTick(tick)),
    (texts) => texts.join(),
  );
  const head = computed(() => props.head?.() ?? NONE);
  const lanes = (
    <div class="lanes" role="group" aria-label={LANES.group} ref={tipGroup} />
  ) as HTMLElement;
  const seen = live ? inView(lanes, false) : () => false;
  const motion = computed(() => seen() && !reducedMotion());
  // A reading follows the pointer or the keyboard, on one row at a time.
  const reading = signal<{ stage: Stage; metric: Metric } | null>(null);
  lanes.style.setProperty("--edge", `${EDGE}px`);
  effect(() => lanes.style.setProperty("--lanes", String(rows().length)));

  lanes.append(
    <div class="lane-head" aria-hidden="true">
      {LANES.heads.map((text) => (
        <span>{text}</span>
      ))}
    </div>,
    <For each={rows} by={(lane) => lane.stage}>
      {(lane) => (
        <Lane
          lane={lane}
          away={props.away}
          beat={props.beat}
          motion={motion}
          axis={axis}
          idle={() => (idleCenter() === null ? null : idleMark)}
          added={computed(() => {
            const { stage, summary } = lane();
            if (stage === "latency") return null;
            const base = idleCenter();
            return (
              props.added?.()?.[stage] ??
              (summary?.p50Ms == null || base === null ? null : summary.p50Ms - base)
            );
          })}
          reading={reading}
        />
      )}
    </For>,
    <div
      class={() => (ticks.out() ? "ticks handoff handoff-out" : "ticks handoff")}
      aria-hidden="true"
    >
      {[0, 1, 2].map((index) => (
        <span style={`left: ${index * 50}%`}>
          {() => `${ticks.shown()[index] ?? ""}${index === 2 ? " ms" : ""}`}
        </span>
      ))}
    </div>,
  );

  return (
    <section
      class="latency-card reading"
      data-tone="latency"
      aria-label={props.label ?? LANES.label}
    >
      <header class="card-head">
        <Icon tone name={STAGE.latency.icon} />
        <h3 ref={tip(TIP.latencyProfile)}>Latency by stage</h3>
        {() => {
          const shown = head();
          if (shown.kind === "picker") return <span class="source">{shown.node}</span>;
          if (shown.kind === "none" || (shown.kind === "failure" && idleCenter() !== null))
            return null;
          return (
            <span class={shown.kind === "failure" ? "aside failure" : "aside"} ref={clip()}>
              {shown.text}
            </span>
          );
        }}
        <span class="plot-key" aria-hidden="true">
          <span>Range</span>
          <span>P10–P90</span>
          <span>Median</span>
        </span>
      </header>
      <div class="body">{lanes}</div>
    </section>
  ) as HTMLElement;
}

function Lane(props: {
  lane: Read<LaneInput>;
  away?: Read<boolean>;
  beat?: () => number | null;
  motion: () => boolean;
  axis: () => number;
  idle: () => Glide | null;
  added: Read<number | null>;
  reading: ReturnType<typeof signal<{ stage: Stage; metric: Metric } | null>>;
}): Node {
  const { lane, reading } = props;
  const stage = lane.peek().stage;
  const label = POPULATION[stage];
  const shown = computed(() => values(lane().summary, lane().current));
  const summary = computed(() => lane().summary);
  const plus = props.added;
  const metrics = computed(() => present(shown()));
  const selected = computed(() => {
    const now = reading();
    return now?.stage === stage && shown()[now.metric] !== null ? now.metric : null;
  });
  // Focus reads the median first; the slider rests there between readings.
  const resting = computed(
    () => selected() ?? (shown().center !== null ? "center" : (metrics()[0] ?? null)),
  );
  const pct = (ms: number) => Math.min(100, Math.max(0, (ms / props.axis()) * 100));
  const overflow = computed(() => (shown().max ?? 0) > props.axis());

  // The row's plot, sized by its attributes from the track's measured box.
  const track = (
    <div
      class="track"
      role="slider"
      data-lane={stage}
      tabindex={() => (metrics().length ? 0 : -1)}
      aria-label={computed(() => laneDescription(label, summary(), plus()))}
      aria-disabled={() => (metrics().length ? undefined : "true")}
      aria-valuemin="0"
      aria-valuemax={() => Math.max(0, metrics().length - 1)}
      aria-valuenow={() => {
        const at = resting();
        return at ? metrics().indexOf(at) : 0;
      }}
      aria-valuetext={() => {
        const metric = resting();
        return metric
          ? `${NAMES[metric].label} ${fmtLatency(shown()[metric])}, ${NAMES[metric].meaning}`
          : undefined;
      }}
      {...scrub<Metric>({
        edge: EDGE,
        points: metrics,
        selected,
        focus: () => resting() ?? undefined,
        nearest: (ratio) =>
          nearestMetric(shown(), ratio * props.axis(), props.axis(), metrics()) ?? undefined,
        select: (metric) => {
          const current = reading.peek();
          if (!metric) {
            if (current?.stage === stage) reading.set(null);
          } else if (current?.stage !== stage || current.metric !== metric)
            reading.set({ stage, metric });
        },
      })}
    />
  ) as HTMLElement;
  const size = measure(track);
  const art = (<span class="lane-art" aria-hidden="true" />) as HTMLElement;
  track.append(
    art,
    <Show when={selected}>
      {(metric) => <Reading metric={metric} values={shown} pct={pct} width={() => size().width} />}
    </Show>,
  );
  // Each mark owns its last coordinates, so a frame writes only what moved.
  const mark = (name: string) => {
    const node = art.appendChild(document.createElement("i"));
    node.className = name;
    node.hidden = true;
    let left: number | null = null;
    let width: number | undefined;
    const place = (start: number | null, end?: number | null, middle?: number | null) => {
      if (start === null || end === null) {
        if (left !== null) node.hidden = true;
        left = null;
        return;
      }
      if (left === null) {
        if (middle != null && end !== undefined)
          node.style.transformOrigin =
            end > start ? `${(100 * (middle - start)) / (end - start)}% center` : "";
        node.hidden = false;
      }
      if (left !== start) node.style.left = `${start}%`;
      left = start;
      if (end !== undefined && width !== end - start) {
        width = end - start;
        node.style.width = `${Math.max(0, width)}%`;
      }
    };
    return { node, place };
  };
  const range = mark("range");
  const reach = mark("overflow");
  const band = mark("band");
  const span = mark("added-span");
  const center = mark("center-marker");
  const current = mark("current-marker");

  const glides: Partial<Record<Metric, Glide>> = {};
  const wake = painter(
    (now) => {
      let moving = false;
      const at = (glide?: Glide | null) => {
        if (!glide) return null;
        const value = glide.at(now);
        moving ||= value !== glide.target;
        return value;
      };
      const middle = at(glides.center);
      const min = at(glides.min);
      const max = at(glides.max);
      range.place(min, max, middle);
      reach.place(min !== null && overflow.peek() ? max : null);
      band.place(at(glides.p10), at(glides.p90), middle);
      const from = stage === "latency" || middle === null ? null : at(props.idle());
      if (from !== null && middle !== null && middle !== from) {
        span.node.classList.toggle("negative", middle < from);
        span.place(Math.min(from, middle), Math.max(from, middle));
      } else span.place(null);
      center.place(middle);
      current.place(at(glides.current));
      return moving;
    },
    props.away,
    drift,
    props.beat,
  );
  effect(() => {
    const values = shown();
    const snap = !props.motion();
    const idle = props.idle();
    if (overflow()) setAttr(reach.node, "data-max", fmtLatency(values.max));
    for (const metric of MARKS) {
      const value = values[metric];
      if (value === null) {
        delete glides[metric];
        continue;
      }
      const target = pct(value);
      const previous = glides[metric];
      if (previous && !snap && previous.target === target) continue;
      const glide =
        previous ?? (metric === "center" && stage === "latency" && idle ? idle : new Glide());
      glide.set(target, { snap: snap || !previous });
      glides[metric] = glide;
    }
    wake();
  });

  const median = computed(() => fmtLatency(shown().center));
  const jitter = computed(() => fmtLatency(summary()?.jitterMs));
  const noted = computed(() => accountingNotice(summary()));
  const ratio = computed(() => timeoutShare(summary()));
  const timeouts = computed(() => fmtTimeouts(ratio()));
  const timeoutsHelp = computed(() => timeoutsTip(label, summary()));
  const baseline = stage === "latency";
  const addedText = computed(() =>
    baseline
      ? shown().center === null
        ? MISSING
        : "Baseline"
      : plus() === null
        ? MISSING
        : `${fmtAddedMs(plus())} ms`,
  );
  return (
    <div
      class="lane"
      data-flip={`lane-${stage}`}
      data-tone={stage}
      data-active={() => (lane().active ? "true" : "false")}
    >
      <span class="lane-name">
        <Icon tone name={STAGE[stage].icon} />
        <span
          class={() => (lane().failure ? "lane-label failed" : "lane-label")}
          ref={tip(() => (lane().failure ? `${label}\n${lane().failure}` : ""))}
        >
          {stage === "latency" ? label : STAGE[stage].label}
        </span>
      </span>
      <strong
        class={() => (shown().center === null ? "lane-median quiet" : "lane-median")}
        ref={tip(() => {
          const timing = summary()?.reflectorTiming;
          return timing ? `${TIP.latencyMedian}\n${serverHandling(timing)}` : TIP.latencyMedian;
        })}
      >
        {median}
      </strong>
      <span
        class={() =>
          baseline
            ? "lane-added quiet baseline"
            : plus() === null
              ? "lane-added quiet"
              : "lane-added"
        }
        ref={tip(TIP.addedLatency)}
      >
        {addedText}
      </span>
      <em
        class={() => (summary()?.jitterMs == null ? "lane-jitter quiet" : "lane-jitter")}
        ref={tip(TIP.jitter)}
      >
        {jitter}
      </em>
      {() => {
        const notice = noted();
        return (
          <em
            class={() => {
              if (!notice) return ratio() === null ? "lane-timeouts quiet" : "lane-timeouts";
              return (ratio() ?? 0) >= TIMEOUTS_WARN
                ? "lane-timeouts noted many"
                : "lane-timeouts noted";
            }}
            ref={notice ? term(timeoutsHelp) : tip(timeoutsHelp)}
          >
            {timeouts}
          </em>
        );
      }}
      {track}
    </div>
  );
}

/** The plate reading the mark nearest the pointer, as far along its width as the mark lies along the plot. */
function Reading(props: {
  metric: Read<Metric>;
  values: Read<Values>;
  pct: (ms: number) => number;
  width: () => number;
}): Node {
  const value = computed(() => props.values()[props.metric()]);
  const along = computed(() => props.pct(value() ?? 0));
  const x = computed(() => EDGE + (along() / 100) * (props.width() - 2 * EDGE));
  return (
    <>
      <span class="guide" style={() => `translate: ${x()}px 0`} />
      <span
        class="inspect-card hover-card"
        style={() => `translate: calc(${x()}px - ${along()}%) 0`}
      >
        <span>
          <small>{() => NAMES[props.metric()].label}</small> {() => fmtLatency(value())}
        </span>
      </span>
    </>
  );
}

/** The live console's lanes, whose server to show when several run, and the idle stage's failure, heard once. */
export function LatencyProfile(props: { app: App; live: Live; away?: Read<boolean> }): Node {
  const { app, live } = props;
  const { run } = app;
  const servers = live.indicated;
  // Lost probes name their reason on their population's row; the lanes show one server, so only its failures count.
  const notes = computed(() => {
    const notes: Partial<Record<Stage, string>> = {};
    const focus = live.focus();
    for (const failure of run.details()?.failures ?? [])
      if (failure.scope === "latency" && failure.serverId === focus)
        notes[failure.stage] = [notes[failure.stage], reasonLabel(failure.reason)]
          .filter(Boolean)
          .join("\n");
    return notes;
  });
  const newest = (stage: Stage) =>
    live.buckets().findLast((bucket) => bucket.phase === stage && bucket.medianRttMs !== null)
      ?.medianRttMs ?? null;
  // Keep the other stages' rows stable as the active stage changes.
  let shown: LaneInput[] = [];
  const lanes = computed(() => {
    const next = live.latencyStages().map((stage, index) => {
      const active = runningStage(live.states()[stage]);
      // Before a test the idle row reads the connection as it is now.
      const summary =
        (live.ready() && stage === "latency" ? app.idle.summary() : live.summaries()[stage]) ??
        null;
      const current = active
        ? newest(stage)
        : live.ready() && stage === "latency"
          ? live.replies().rttMs
          : null;
      const failure = notes()[stage];
      const previous = shown[index];
      if (
        previous?.stage === stage &&
        previous.summary === summary &&
        previous.current === current &&
        previous.active === active &&
        previous.failure === failure
      )
        return previous;
      return { stage, summary, current, active, failure };
    });
    if (next.length !== shown.length || next.some((lane, i) => lane !== shown[i])) shown = next;
    return shown;
  });
  const failure = computed(() => {
    if (live.states().latency !== "failed") return null;
    return notes().latency ?? STAGE_STATE.failed.label;
  });
  announceChanges(() => {
    const reason = failure();
    if (!reason) return "";
    return `${STAGE.latency.label} ${STAGE_STATE.failed.label.toLowerCase()}${reason === STAGE_STATE.failed.label ? "" : `: ${reason}`}`;
  });
  // Every server is probed; the lanes show one at a time, chosen here at any moment, mid-run included.
  const picker: LanesHead = {
    kind: "picker",
    node: (
      <ServerScope
        quiet
        label={LANES.picker}
        servers={servers}
        value={() => {
          const focus = live.focus();
          return servers().some(({ id }) => id === focus)
            ? (focus ?? "")
            : (app.servers.latencyServer() ?? "");
        }}
        onChange={live.showLatency}
      />
    ),
  };
  const several = computed(() => servers().length > 1);
  const head = computed<LanesHead>(() => {
    const text = failure();
    if (text) return { kind: "failure", text };
    if (several()) return picker;
    const only = servers()[0];
    return only ? { kind: "source", text: serverLabel(only) } : NONE;
  });
  return (
    <div class={() => (live.ready() ? "live-profile resting" : "live-profile")}>
      <LatencyProfileView
        lanes={lanes}
        variant="bare"
        added={live.added}
        head={head}
        away={props.away}
        beat={live.beat}
      />
    </div>
  );
}

// The dial; per frame its painter writes a path, a transform, a text node and a class.
import type { App } from "../../app/app";
import { CHECK_FAILED } from "../../engine/net/checks";
import { STAGES, type Stage } from "../../engine/run/schedule";
import { For, Show } from "../../lib/dom";
import { pageMs } from "../../lib/frame";
import { HANDOFF_OUT_MS, handoff, reducedMotion } from "../../lib/motion";
import { computed, effect, type Read } from "../../lib/signal";
import {
  fmtDuration,
  fmtMs,
  fmtSpeed,
  fmtTick,
  MISSING,
  quietDuration,
  rateUnit,
  toRateUnit,
  withUnit,
} from "../../view/format";
import { latencyCeilingMs } from "../../view/scales";
import { compactStage, PHASE, runWord, STAGE, statusLabel, TIP } from "../../view/words";
import { flipSize } from "../flip";
import { announceChanges } from "../kit/announce";
import { Icon } from "../kit/icon";
import { roveTo } from "../kit/rove";
import { tip } from "../kit/tip";
import { ResultReading } from "./cards";
import { DIAL, PHASE_HINT } from "./copy";
import {
  ARC_START,
  ARC_SWEEP,
  arcLabel,
  DIAL_LABELS,
  dialLayout,
  endingHint,
  gaugeFraction,
  gaugeValue,
  Needle,
  reachMs,
  RESCALE_MS,
  resultSweepMs,
  SWEEP_DEG,
  type DialLayout,
  type ResultArc,
} from "./dial-model";
import { Horizon } from "./horizon";
import type { Live } from "./live";
import { beatFrame, drift, Figure, inView, measure, painter, resized, svg } from "./paint";

/** A result leaves as its arcs drain back to zero, so the next run starts empty. */
const RESULT_DRAIN_MS = 160;
const LABELED: readonly string[] = [...STAGES, "warmup", "complete"];

let dials = 0;

export function Dial(props: {
  app: App;
  live: Live;
  away: Read<boolean>;
  lens: Node;
  /** Stands under the ring until a test starts. */
  plan: Node;
  wide: Read<boolean>;
}): HTMLElement {
  const { app, live } = props;
  const { run } = app;
  const phase = run.phase;
  const units = live.rateUnits;
  const unit = computed(() => rateUnit(units(), units().tier ?? 0));
  const rate = (bytesPerSec: number) =>
    fmtSpeed(toRateUnit(bytesPerSec, units(), units().tier ?? 0));
  const gaugeScale = computed(() => live.scales().gaugeBytesPerSec);

  const { arcs, selected, plotStage } = live;
  const headline = computed(() => arcs().find((arc) => arc.stage === plotStage()) ?? null);
  const choices = computed(() => (props.wide() ? arcs().map((arc) => arc.stage) : live.stages()));
  effect(() => {
    if (props.wide() && selected() && !headline()) selected.set(null);
  });
  // A failed stage, or a finished run that measured nothing, has no value to show.
  const unusable = computed(() => {
    const stage = run.stage();
    return (
      (run.running() && stage !== null && live.states()[stage] === "failed") ||
      (phase() === "complete" && !headline() && live.completedRtt() === null)
    );
  });
  // A stage's warmup already reads its stage, muted: the checked round trip, or the rate nothing counts yet.
  const warming = computed(() => phase() === "warmup" && run.running());
  // A stopped transfer stage keeps the rate it reached, muted, with Stopped under it.
  const stopped = computed(
    () => phase() === "aborted" && live.rateStage() !== null && live.endedIn() !== "warmup",
  );
  const reads = computed<string>(() =>
    warming() || stopped() ? (run.stage() ?? phase()) : phase(),
  );
  // What the needle points at: the round trip on the millisecond scale, the stage's own rate, or nothing.
  const pointing = computed<"rate" | "ms" | null>(() => {
    const now = reads();
    if (now === "latency") return live.replies().rttMs === null ? null : "ms";
    if (now === "bidirectional") {
      const sample = run.live();
      if (sample && (sample.down === null || (sample.bridgedUp ?? sample.up) === null)) return null;
    }
    if (live.rateStage() === now) return "rate";
    return now === "complete" && live.completedRtt() !== null ? "ms" : null;
  });
  const reading = computed(() => (unusable() ? null : pointing()));
  const visible = computed(() => reading() !== null);
  // The millisecond scale: the shared axis once a bucket measured it, else a ladder step over the shown round trip.
  const scaleMs = computed(() => {
    const completed = live.completedRtt();
    const buckets = live.buckets();
    const measured =
      completed !== null
        ? buckets.some((bucket) => bucket.medianRttMs !== null)
        : phase() === "latency" && buckets.at(-1)?.phase === "latency";
    return measured
      ? live.latencyAxis()
      : latencyCeilingMs([completed ?? live.replies().rttMs ?? 0]);
  });

  const liveStage = computed(() => (run.running() || stopped() ? run.stage() : null));
  // While a stage opens and warms up, the finished one's reading stays until the new one has its own.
  let last: { reading: "rate" | "ms" | null; unit: string; stage: Stage | null } | null = null;
  const held = computed(() => warming() && reading() === null && !!last?.reading);
  const muted = computed(() => (warming() && !held()) || stopped());
  const view = computed(() => {
    if (held()) return last!;
    const shown = reading();
    return (last = {
      reading: shown,
      unit: shown === "ms" ? "ms" : shown === "rate" ? unit() : "",
      stage: liveStage() ?? (live.completedRtt() !== null ? "latency" : null),
    });
  });

  // Labels change in place with the scale or the unit; only a switch between rate and time ticks hands off.
  let scale: { ms: boolean; labels: string[] } = { ms: false, labels: [] };
  const ticks = handoff(
    () => {
      if (held()) return scale;
      const ms = live.msScale();
      const label = (f: number) =>
        fmtTick(
          ms ? scaleMs() * f : toRateUnit(gaugeValue(f, gaugeScale()), units(), units().tier ?? 0),
        );
      const shown = !unusable() && LABELED.includes(reads());
      return (scale = { ms, labels: shown ? DIAL_LABELS.map(label) : [] });
    },
    ({ ms, labels }) => (labels.length ? ms : null),
    ({ labels }) => (labels.length ? HANDOFF_OUT_MS : 0),
  );

  // A result hands off to the live readout and back; the unit is not part of either, so a switch relabels in place.
  const hero = handoff(
    () => {
      const arc = headline();
      return {
        terminal: arc && {
          arc,
          arcs: arcs(),
          value: rate(arc.bytesPerSec),
          unit: unit(),
        },
        key: arc
          ? `result:${run.result()?.startedAt ?? ""}:${live.lens()}`
          : live.ready()
            ? "plan"
            : "live",
      };
    },
    (view) => view.key,
    (leaving) =>
      leaving.terminal ? RESULT_DRAIN_MS : leaving.key === "plan" ? 160 : HANDOFF_OUT_MS,
  );
  // The name and figure hand off apart: the name once per stage, the figure on its first value, so a lasting dash never blinks.
  const stageName = handoff<Stage | null>(
    () => view().stage,
    (stage) => stage,
    (leaving) => (leaving === null ? 0 : HANDOFF_OUT_MS),
  );
  const figure = handoff(
    view,
    (view) => (view.reading === null ? MISSING : view.stage),
    // A first value takes the dash's place at once; only a value hands off to the next.
    (leaving) => (leaving.reading === null ? 0 : HANDOFF_OUT_MS),
  );
  // A screen reader hears the unanimated value: the receiver's accounting, or the round trip shown.
  const spoken = computed(() => {
    if (live.ready()) return "";
    const arc = headline();
    if (arc) return `${rate(arc.bytesPerSec)} ${unit()}, ${arcLabel(arc)}`;
    const shown = reading();
    if (shown === "ms") return withUnit(fmtMs(live.completedRtt() ?? live.replies().rttMs), "ms");
    const sample = run.live();
    if (shown === "rate" && sample)
      return withUnit(rate((sample.down ?? 0) + (sample.bridgedUp ?? sample.up ?? 0)), unit());
    return MISSING;
  });

  // The note under the ring: a check, a refused start, how the run ended, a stall or what comes next; only a new kind hands off.
  const unanswered = computed(() => {
    if (phase() !== "latency" || !live.replies().lost) return null;
    const buckets = live.buckets();
    const newest = buckets.at(-1)?.endT ?? 0;
    const answered =
      buckets.findLast((bucket) => bucket.phase === "latency" && bucket.medianRttMs !== null)
        ?.endT ?? run.shownAt();
    return newest - answered >= 1_000 ? newest - answered : null;
  });
  // A failed check names the path the first selected server's check failed on, or the cause when only the user can
  // clear it; else why the start was refused.
  const refusal = computed(() => {
    const preparation = live.preparation();
    const detail = run.startError() || app.blocker();
    if (preparation === "blocked") return { status: PHASE.blocked, detail };
    if (preparation !== "failed") return null;
    const view = app.servers.views().get(app.servers.selected()[0] ?? "");
    const throughput = view?.throughput.state === "failed";
    const latency = live.latencyPlanned() && view?.latency.state === "failed";
    if (!throughput && !latency) return { status: PHASE["start-failed"], detail };
    const roles = [throughput ? view.throughput : null, latency ? view.latency : null];
    const waiting = roles.find((role) => role?.waits && role.message);
    if (waiting) return { status: CHECK_FAILED, detail: waiting.message! };
    return { status: CHECK_FAILED, detail: DIAL.unavailable(throughput, latency) };
  });
  // How the run ended, when that needs saying: stopped, or short of complete with its first cause.
  const ending = computed(() => {
    if (phase() === "aborted")
      return { status: PHASE.stopped, tone: "", hint: app.saving() ? DIAL.unsaved : "" };
    const result = run.result();
    const table = run.table();
    if (phase() !== "complete" || !result || !table || result.outcome === "complete") return null;
    const word = runWord(result);
    return {
      status: word.label,
      tone: word.tone === "err" ? "error" : "warn",
      hint: endingHint(table),
    };
  });
  const quietText = computed(() => quietDuration(run.live()?.quietMs, 0));
  const note = handoff(
    (): { status?: string; tone?: string; hint?: string; tip?: string } => {
      const refused = refusal();
      const ended = ending();
      if (run.preparing())
        return live.ready()
          ? {}
          : { status: statusLabel(live.preparation(), phase(), null), tone: "preparation" };
      if (live.preparation() === "waiting")
        return { status: PHASE.waiting, tone: "preparation", hint: DIAL.otherTab };
      if (refused) return { status: refused.status, tone: "error", hint: refused.detail };
      if (ended) return ended;
      if (live.ready()) return {};
      const quiet = quietText();
      if (quiet) return { hint: DIAL.noData(quiet), tip: TIP.noData };
      const silent = unanswered();
      if (silent !== null)
        return { hint: DIAL.noReplies(fmtDuration(silent, 0)), tip: TIP.noReplies };
      const known = held() ? null : PHASE_HINT[phase()];
      return known ? { status: known.status, hint: known.text, tip: known.tip } : {};
    },
    (view) => `${view.status}|${view.tip ?? view.hint}`,
    (leaving) =>
      leaving.tone !== "preparation" && (leaving.status || leaving.hint) ? HANDOFF_OUT_MS : 0,
  );
  // Preparation speaks only through its outcome or its wait; the cards announce a completed run.
  announceChanges(() => {
    const refused = refusal();
    const ended = ending();
    if (refused) return [refused.status, refused.detail].filter(Boolean).join(": ");
    if (live.preparation() === "waiting") return `${PHASE.waiting}: ${DIAL.otherTab}`;
    if (ended) return [ended.status, ended.hint].filter(Boolean).join(": ");
    const now = phase();
    if (run.preparing() || now === "idle" || now === "connecting" || now === "complete") return "";
    return now === "warmup" ? PHASE.warmup : STAGE[now as Stage].label;
  });

  const face = (<div class="gauge-face" data-flip="dial" />) as HTMLElement;
  const footer = (<div class="gauge-footer handoff" />) as HTMLElement;
  const size = measure(face);
  const layout = computed(() => {
    const { width, height } = size();
    return dialLayout(width, height);
  });
  flipSize(face, () => {
    resized(face);
    return layout.peek().radius;
  });
  effect(() => footer.classList.toggle("handoff-out", note.out()));

  const dial = (<div class="gauge-dial" />) as HTMLElement;
  dial.style.setProperty("--drain", `${RESULT_DRAIN_MS}ms`);
  dial.style.setProperty("--rescale", `${RESCALE_MS}ms`);
  const seen = inView(dial, true);
  // An unseen dial snaps, and runs no transitions.
  const motion = computed(() => seen() && !reducedMotion());
  effect(() => dial.classList.toggle("motion", motion()));
  // From its warmup on, the track takes a faint tint of the running stage's hue.
  effect(() => {
    const stage = run.running() ? run.stage() : null;
    dial.style.setProperty("--ring", stage ? `var(--phase-${stage})` : "");
  });

  const needle = new Needle();
  // The live arc in sectors, each its own drawing, so a frame redraws only the sector the needle ends in.
  const sectors = Array.from({ length: 360 / SECTOR_DEG }, (_, i) => {
    const art = svg("svg");
    const path = svg("path");
    art.append(path);
    return { art, path, from: i * SECTOR_DEG, end: NaN };
  });
  const head = (
    <div class="live-head">
      <span class="dial-pin" />
    </div>
  ) as HTMLElement;
  const needleLayer = (
    <div class="live" aria-hidden="true">
      {sectors.map(({ art }) => art)}
      {head}
    </div>
  ) as HTMLElement;
  effect(() => needleLayer.classList.toggle("muted", muted()));
  // Between runs the needle keeps the hue it last showed; a finished run's latency takes its own.
  effect(() => {
    const stage = view().stage;
    if (stage) needleLayer.style.setProperty("--accent", `var(--phase-${stage})`);
  });

  const number = new Figure("dial-figure", 5);
  number.set(MISSING);
  const value = (
    <span
      class={() =>
        `gauge-value handoff${figure.out() ? " handoff-out" : ""}${figure.shown().reading && !muted() ? "" : " quiet"}`
      }
    >
      {number.box}
    </span>
  ) as HTMLElement;

  // What the painter last wrote, so it writes only changes.
  let drawn = Number.NaN;
  let lit = false;
  let written = Number.NaN;
  let figured = false;
  function draw(now: number): boolean | number {
    const kind = pointing.peek();
    const target =
      kind === "rate"
        ? gaugeFraction(live.down.at(now) + live.up.at(now), gaugeScale.peek()) * SWEEP_DEG
        : kind === "ms"
          ? Math.min(1, Math.max(0, live.rtt.at(now) / scaleMs.peek())) * SWEEP_DEG
          : null;
    const degrees = needle.angle(now, visible.peek() ? target : null);
    const turned = !(Math.abs(degrees - drawn) < 0.15);
    if (turned) {
      drawn = degrees;
      const { center, radius } = layout.peek();
      for (const sector of sectors) {
        const { from, path } = sector;
        const end = degrees <= from ? 0 : Math.min(degrees, from + SECTOR_DEG);
        if (end === sector.end) continue;
        sector.end = end;
        if (end) path.setAttribute("d", sectorPath(center, radius, from, end));
        else path.removeAttribute("d");
      }
      head.style.transform = pinAt((degrees * Math.PI) / 180, radius);
    }
    const on = needle.lit(visible.peek(), motion.peek());
    if (on !== lit) needleLayer.classList.toggle("visible", (lit = on));
    // The figure reads the shown view, glided, on the cards' beat, so one quantity never reads two values at once.
    if (beatFrame(now, figured ? live.beat() : null)) {
      figured = true;
      const shown = figure.shown.peek().reading;
      const page = units.peek();
      const amount =
        shown === "rate"
          ? toRateUnit(live.down.at(now) + live.up.at(now), page, page.tier ?? 0)
          : (live.completedRtt.peek() ?? live.rtt.at(now));
      const key = shown === null ? -1 : amount;
      if (key !== written) {
        written = key;
        number.set(shown === null ? MISSING : shown === "ms" ? fmtMs(amount) : fmtSpeed(amount));
      }
    }
    // A needle at rest looks for its next move at the drift's pace.
    return turned || (needle.moving(now) || live.active(now) ? drift.rest : false);
  }
  const wake = painter(draw, props.away);
  effect(() => {
    needle.update(
      {
        visible: visible(),
        hold: headline() !== null,
        motion: motion(),
        course: `${gaugeScale()}:${scaleMs()}`,
      },
      pageMs(),
    );
    wake();
  });
  effect(() => {
    figure.shown();
    units();
    written = Number.NaN;
    wake();
  });
  effect(() => {
    live.moved();
    run.running();
    figured = false;
    wake();
  });
  effect(() => {
    const { center, radius, arcWidth, pinLength } = layout();
    // Two pixels past the stroke for its antialiasing.
    const reach = arcWidth / 2 + 2;
    for (const sector of sectors) {
      const { art, path, from } = sector;
      boxArt(art, sectorBox(center, radius, reach, from, from + SECTOR_DEG));
      path.setAttribute("stroke-width", String(arcWidth));
      sector.end = NaN;
    }
    dial.style.setProperty("--center-x", `${center.x}px`);
    dial.style.setProperty("--center-y", `${center.y}px`);
    dial.style.setProperty("--pin-length", `${pinLength}px`);
    drawn = Number.NaN;
    wake(true);
  });

  // One ring per idle reply, never two at once: a steady link is seen to answer, a stalled one holds still.
  let beating = false;
  const reply = computed(() => {
    if (phase() === "latency")
      return live.buckets().findLast((bucket) => bucket.medianRttMs !== null)?.startT ?? null;
    // The latency warmup answers too, muted with the needle: one ring per new median of the shown server.
    return warming() && run.stage() === "latency"
      ? (run.warmupRtt()[live.focus() ?? ""] ?? null)
      : null;
  });
  effect(() => {
    if (reply() === null || beating || !motion.peek()) return;
    beating = true;
    const ripple = document.createElement("span");
    ripple.className = "ripple";
    const done = () => {
      ripple.remove();
      beating = false;
    };
    ripple.addEventListener("animationend", done);
    ripple.addEventListener("animationcancel", done);
    head.prepend(ripple);
  });

  const planning = computed(() => hero.shown().key === "plan");
  const estimate = computed(() => {
    const text = fmtDuration(app.plannedMs(), 0);
    const [value, unit, more] = text.split(" ");
    if (more || !unit) return { value: text, unit: "" };
    const word = unit === "s" ? "second" : unit === "min" ? "minute" : "hour";
    return { value, unit: value === "1" ? word : `${word}s` };
  });
  const spans = computed(() => {
    const total = app.plannedMs() || 1;
    const segments = app.plannedSegments();
    let start = 0;
    return STAGES.map((stage) => {
      const end = segments.find((segment) => segment.phase === stage)?.end ?? start;
      const span = (SWEEP_DEG * (end - start)) / total;
      const gap = Math.min(2.5, span / 4);
      const offset = (SWEEP_DEG * start) / total + gap / 2;
      start = end;
      return { offset, length: span - gap };
    });
  });
  const terminal = computed(() => hero.shown().terminal);
  const resultLabel = (arc: ResultArc) =>
    `${arcLabel(arc)} ${withUnit(rate(arc.bytesPerSec), unit())}`;
  const plotted = computed(() => {
    const result = terminal();
    if (!result) return [];
    return result.arcs
      .map((arc) => ({
        ...arc,
        selected: arc.stage === result.arc.stage,
        fraction: gaugeFraction(arc.bytesPerSec, gaugeScale()),
      }))
      .sort((a, b) => b.fraction - a.fraction);
  });
  const light = (<div class="dial-light" aria-hidden="true" />) as HTMLElement;
  effect(() => {
    const lamps: string[] = [];
    const center = { x: 50, y: 50 };
    const illuminate = (stage: Stage, angle: number, layer: "glint" | "wash", strength = 1) => {
      const spot = pointAt(center, layer === "glint" ? 25 : 21, angle);
      const size = layer === "glint" ? "18% 16%" : "30% 26%";
      const tint = (weight: number) =>
        `color-mix(in srgb, var(--phase-${stage}) calc(var(--${layer}) * ${strength * weight}), transparent)`;
      lamps.push(
        `radial-gradient(ellipse ${size} at ${spot.x}% ${spot.y}%, ${tint(1)}, ${tint(0.55)} 35%, ${tint(0.12)} 65%, ${tint(0.02)} 85%, transparent)`,
      );
    };
    if (live.ready()) {
      spans().forEach(({ offset, length }, i) => {
        if (!length) return;
        illuminate(STAGES[i]!, offset + 0.68 * length, "glint");
        illuminate(STAGES[i]!, offset + 0.41 * length, "wash");
      });
    } else {
      for (const { stage, fraction, selected } of plotted()) {
        illuminate(stage, SWEEP_DEG * fraction, "glint", selected ? 1 : 0.45);
        if (selected) illuminate(stage, SWEEP_DEG * fraction, "wash");
      }
    }
    light.hidden = lamps.length === 0;
    light.style.backgroundImage = lamps.join(",");
  });
  const art = (
    <svg class="dial-art" aria-hidden="true">
      <g fill="none">
        <path class="track" d={() => layout().track} stroke-width={() => layout().arcWidth} />
        <path class="ticks" d={() => layout().ticks} />
        <path class="major-ticks" d={() => layout().majorTicks} />
      </g>
      <Show when={planning}>
        {() => (
          <g class="plan-ring" fill="none" stroke-width={() => layout().arcWidth}>
            {STAGES.map((stage, index) => (
              <path
                data-tone={stage}
                d={() => layout().track}
                pathLength={SWEEP_DEG}
                stroke-dasharray={() => `${live.ready() ? spans()[index]!.length : 0} ${SWEEP_DEG}`}
                stroke-dashoffset={() => (live.ready() ? -spans()[index]!.offset : 0)}
              />
            ))}
          </g>
        )}
      </Show>
    </svg>
  ) as SVGSVGElement;
  effect(() => sizeArt(art, layout().width, layout().height));

  const mask = `dial-${++dials}`;
  const result = (
    <Show when={terminal}>
      {() => {
        const from = needle.takeover(motion.peek(), pageMs());
        dial.style.setProperty("--from", String(from));
        dial.style.setProperty("--sweep-ms", `${resultSweepMs(from)}ms`);
        wake();
        return (
          <ResultLayer
            arcs={plotted}
            label={resultLabel}
            out={hero.out}
            layout={layout}
            mask={mask}
            from={from}
          />
        );
      }}
    </Show>
  );
  dial.append(art, result, needleLayer);

  const labels = (
    <Show when={() => ticks.shown().labels.length > 1}>
      {() => (
        <div
          class={() => (ticks.out() ? "gauge-ticks handoff handoff-out" : "gauge-ticks handoff")}
          aria-hidden="true"
        >
          {DIAL_LABELS.map((_, index) => {
            const label = (
              <span class="gauge-tick">{() => ticks.shown().labels[index] ?? ""}</span>
            ) as HTMLElement;
            effect(() => {
              const point = layout().labels[index]!;
              label.dataset.anchorX = point.anchorX;
              label.dataset.anchorY = point.anchorY;
              label.style.left = `${point.x}px`;
              label.style.top = `${point.y}px`;
            });
            return label;
          })}
        </div>
      )}
    </Show>
  );

  const dialStage = (stage: Stage) =>
    layout().radius < 60 ? compactStage(stage) : STAGE[stage].label;
  const readout = (
    <div class={() => (hero.out() ? "metric-wrap handoff handoff-out" : "metric-wrap handoff")}>
      <div
        class={() => `hero${terminal() ? " terminal" : ""}${layout().radius < 60 ? " short" : ""}`}
      >
        <Show
          when={terminal}
          fallback={() => (
            <div class="terminal-readout" aria-hidden="true">
              <Show when={() => (planning() ? null : stageName.shown())}>
                {(stage) => (
                  <span
                    class={() =>
                      stageName.out()
                        ? "terminal-direction handoff handoff-out"
                        : "terminal-direction handoff"
                    }
                    data-tone={stage}
                  >
                    {() => <Icon tone name={STAGE[stage()].icon} />}
                    {() => dialStage(stage())}
                  </span>
                )}
              </Show>
              <Show when={planning} fallback={() => value}>
                {() => (
                  <>
                    <span class="terminal-direction">
                      {() =>
                        run.preparing()
                          ? statusLabel(live.preparation(), phase(), null)
                          : layout().radius < 72
                            ? "Estimate"
                            : "Estimated time"
                      }
                    </span>
                    <span
                      class={() => (estimate().unit ? "terminal-number" : "terminal-number long")}
                    >
                      {() => estimate().value}
                    </span>
                  </>
                )}
              </Show>
              <span
                class={() =>
                  figure.out() ? "gauge-unit handoff handoff-out" : "gauge-unit handoff"
                }
              >
                {() => (planning() ? estimate().unit : figure.shown().unit)}
              </span>
            </div>
          )}
        >
          {(shown) => (
            <div class="terminal-readout" aria-hidden="true">
              <span class="terminal-direction" data-tone={() => shown().arc.direction}>
                {() => <Icon tone name={STAGE[shown().arc.direction].icon} />}
                {() => dialStage(shown().arc.direction) + (shown().arc.dashed ? " only" : "")}
              </span>
              <span class="terminal-number">{() => shown().value}</span>
              <span class="terminal-unit">{() => shown().unit}</span>
            </div>
          )}
        </Show>
        <span class="sr-only">
          <span class="spoken">{spoken}</span>
        </span>
      </div>
    </div>
  ) as HTMLElement;
  effect(() => {
    const { center, height, faceMin, radius } = layout();
    light.style.backgroundSize = `${4 * radius}px ${4 * radius}px`;
    light.style.backgroundPosition = `50% calc(50% + ${center.y - height / 2}px)`;
    readout.style.setProperty("--gauge-center-offset", `${center.y - height / 2}px`);
    readout.style.setProperty("--face-min", `${faceMin}px`);
  });
  const stage = computed(() => (unusable() ? null : (headline()?.stage ?? stageName.shown())));
  face.append(
    light,
    <Horizon
      app={app}
      live={live}
      stage={stage}
      result={headline}
      layout={layout}
      visible={() => seen() && !props.away()}
    />,
    dial,
    labels,
    readout,
  );

  footer.append(
    <Show when={() => phase() === "complete" && choices().length > 1}>
      {() => (
        <div
          class="result-choices dial-choices"
          data-flip="choices"
          data-tone={plotStage}
          style={() => `--n: ${choices().length}; --i: ${choices().indexOf(plotStage()!)}`}
          role="radiogroup"
          aria-label="Gauge result"
        >
          <For each={choices} by={(stage) => stage}>
            {(item) => {
              const stage = item();
              const chosen = () => plotStage() === stage;
              const arc = computed(() => arcs().find((a) => a.stage === stage));
              const value = computed(() => {
                if (stage === "latency") return fmtMs(live.evidence().latency?.reportedMs);
                const result = arc();
                return result ? rate(result.bytesPerSec) : MISSING;
              });
              const suffix = () => (stage === "latency" ? "ms" : unit());
              const label = () => {
                const shown = arc();
                return shown
                  ? resultLabel(shown)
                  : `${STAGE[stage].label} ${withUnit(value(), suffix())}`;
              };
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={() => String(chosen())}
                  tabindex={() => (chosen() ? 0 : -1)}
                  aria-label={() =>
                    props.wide() && stage !== "bidirectional" ? label() : undefined
                  }
                  aria-description={() => {
                    const shown = arc();
                    return shown && (!props.wide() || shown.dashed) ? arcLabel(shown) : undefined;
                  }}
                  data-tone={stage}
                  ref={tip(label)}
                  onclick={() => selected.set(stage)}
                  onkeydown={(event) => {
                    const stages = choices();
                    const next = roveTo(event.key, stages.indexOf(stage), stages.length);
                    if (next < 0) return;
                    event.preventDefault();
                    const buttons = event.currentTarget.parentElement!.children;
                    selected.set(stages[next]!);
                    (buttons[next] as HTMLElement).focus();
                  }}
                >
                  <ResultReading stage={stage} wide={props.wide} value={value} unit={suffix} />
                </button>
              );
            }}
          </For>
        </div>
      )}
    </Show>,
    <Show
      when={() => (live.ready() || !planning()) && !!(note.shown().status || note.shown().hint)}
    >
      {() => (
        <div
          class={() =>
            note.shown().status === PHASE.warmup ? "gauge-notes warmup-note" : "gauge-notes"
          }
        >
          <Show when={() => note.shown().status}>
            {(status) => (
              <span class={() => `gauge-status ${note.shown().tone ?? ""}`.trimEnd()}>
                {status}
              </span>
            )}
          </Show>
          <Show when={() => note.shown().hint}>
            {(hint) => (
              <span class="gauge-hint" ref={tip(() => note.shown().tip ?? "")}>
                {hint}
              </span>
            )}
          </Show>
        </div>
      )}
    </Show>,
  );

  return (
    <div class="dial">
      {props.lens}
      {face}
      {footer}
      {props.plan}
    </div>
  ) as HTMLElement;
}

function sizeArt(art: SVGSVGElement, width: number, height: number): void {
  art.setAttribute("width", String(width));
  art.setAttribute("height", String(height));
  art.setAttribute("viewBox", `0 0 ${width} ${height}`);
}

const SECTOR_DEG = 30;

const pinAt = (angle: number, radius: number) =>
  `rotate(${ARC_START + angle}rad) translateX(${radius}px)`;

const pointAt = (center: { x: number; y: number }, radius: number, degrees: number) => {
  const at = ARC_START + (degrees * Math.PI) / 180;
  return { x: center.x + Math.cos(at) * radius, y: center.y + Math.sin(at) * radius };
};

/** A later sector starts a pixel early, so no seam shows where two meet. */
const sectorStart = (radius: number, from: number) => from && from - 180 / (Math.PI * radius);

function sectorPath(center: { x: number; y: number }, radius: number, from: number, to: number) {
  const start = pointAt(center, radius, sectorStart(radius, from));
  const end = pointAt(center, radius, to);
  return `M${start.x} ${start.y}A${radius} ${radius} 0 0 1 ${end.x} ${end.y}`;
}

/** The box around the ring's sector from `from` to `to` degrees, `reach` either side of its center line. */
function sectorBox(
  center: { x: number; y: number },
  radius: number,
  reach: number,
  from: number,
  to: number,
): number[] {
  // Its corners, and the ring's outermost points between them.
  const points = [sectorStart(radius, from), to, 45, 135, 225, 315]
    .filter((degrees, index) => index < 2 || (degrees > from && degrees < to))
    .flatMap((degrees) => [radius - reach, radius + reach].map((r) => pointAt(center, r, degrees)));
  const x = Math.min(...points.map((point) => point.x));
  const y = Math.min(...points.map((point) => point.y));
  return [
    x,
    y,
    Math.max(...points.map((point) => point.x)) - x,
    Math.max(...points.map((point) => point.y)) - y,
  ];
}

/** Sizes a drawing to the whole pixels around a box of the dial, drawn in the dial's own coordinates. */
function boxArt(art: SVGSVGElement, [left, top, across, down]: number[]): void {
  const [x, y] = [Math.floor(left!), Math.floor(top!)];
  const width = Math.ceil(left! + across!) - x;
  const height = Math.ceil(top! + down!) - y;
  Object.assign(art.style, { left: `${x}px`, top: `${y}px` });
  art.setAttribute("width", String(width));
  art.setAttribute("height", String(height));
  art.setAttribute("viewBox", `${x} ${y} ${width} ${height}`);
}

function ResultLayer(props: {
  arcs: Read<(ResultArc & { selected: boolean; fraction: number })[]>;
  label: (arc: ResultArc) => string;
  out: Read<boolean>;
  layout: Read<DialLayout>;
  mask: string;
  from: number;
}): Node {
  const { layout, arcs } = props;
  // Pins closer than their painted thickness share the width of the track.
  const gap = (i: number) => {
    const a = arcs()[i];
    const b = arcs()[i + 1];
    return a && b ? (a.fraction - b.fraction) * ARC_SWEEP * layout().radius : Infinity;
  };
  const path = () => layout().track;
  const width = () => layout().arcWidth;
  const art = (
    <svg class="dial-art" aria-hidden="true">
      <g fill="none">
        <For each={arcs} by={(arc) => arc.stage}>
          {(arc) => {
            const mask = `${props.mask}-${arc().stage}`;
            const stroke = (
              <path
                class="result-arc"
                data-selected={() => String(arc().selected)}
                data-tone={arc().stage}
                d={path}
                stroke-width={width}
                mask={() => (arc().dashed ? `url(#${mask})` : undefined)}
              />
            ) as SVGPathElement;
            effect(() => {
              stroke.style.setProperty("--arc", `${layout().radius * ARC_SWEEP}px`);
              stroke.style.setProperty("--fraction", String(arc().fraction));
            });
            return [
              <Show when={() => arc().dashed}>
                {() => (
                  <mask
                    id={mask}
                    maskUnits="userSpaceOnUse"
                    x="0"
                    y="0"
                    width={() => layout().width}
                    height={() => layout().height}
                  >
                    <path
                      d={path}
                      stroke="white"
                      stroke-width={width}
                      stroke-dasharray={() => `${width() * 0.5} ${width() * 2}`}
                    />
                  </mask>
                )}
              </Show>,
              stroke,
            ];
          }}
        </For>
      </g>
    </svg>
  ) as SVGSVGElement;
  effect(() => sizeArt(art, layout().width, layout().height));
  return (
    <div class={() => (props.out() ? "result-layer handoff handoff-out" : "result-layer handoff")}>
      {art}
      <For each={arcs} by={(arc) => arc.stage}>
        {(arc, index) => {
          const pin = (
            <span
              class={() => (arc().dashed ? "dial-pin hollow" : "dial-pin")}
              tabindex="-1"
              aria-hidden="true"
              ref={tip(() => (props.out() ? "" : props.label(arc())))}
            />
          ) as HTMLElement;
          const head = (
            <div
              class="result-head"
              data-tone={arc().stage}
              data-selected={() => String(arc().selected)}
            >
              {pin}
            </div>
          ) as HTMLElement;
          pin.style.setProperty(
            "--at",
            `${reachMs(arc().fraction, props.from, resultSweepMs(props.from))}ms`,
          );
          effect(() => {
            head.style.rotate = `${ARC_START + arc().fraction * ARC_SWEEP}rad`;
            head.style.transform = `translateX(${layout().radius}px)`;
            const i = index();
            let first = i;
            let last = i;
            while (gap(first - 1) < 8) first--;
            while (gap(last) < 8) last++;
            const length = layout().pinLength / (last - first + 1);
            pin.style.setProperty("--pin-hit", `${Math.min(26, gap(first - 1), gap(last))}px`);
            pin.style.width = `${length}px`;
            pin.style.left = `${((first + last) / 2 - i) * length}px`;
          });
          return head;
        }}
      </For>
    </div>
  );
}

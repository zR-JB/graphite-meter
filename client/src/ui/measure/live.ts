// Holds the instrument's live values, one set per app, which say how the run model's facts move on screen.
import type { App } from "../../app/app";
import { plotPeak } from "../../app/series";
import type { Preparation, ShownPhase } from "../../app/run";
import type { LatencyBucket } from "../../engine/measure/buckets";
import type { LatencySummary } from "../../engine/measure/latency";
import { needsPings } from "../../engine/net/streams";
import type { Phase } from "../../engine/run/run";
import {
  activities,
  planned,
  STAGES,
  type Stage,
  type TransferStage,
} from "../../engine/run/schedule";
import { animate, pageMs } from "../../lib/frame";
import { Glide } from "../../lib/motion";
import { batch, computed, effect, onCleanup, signal, untrack, type Read } from "../../lib/signal";
import type { RateUnits } from "../../view/format";
import { latencyAxisMs, throughputScales } from "../../view/scales";
import { stageState, type StageFacts, type StageState } from "../../view/words";
import { selectedServers } from "../kit/scope";
import { cardLine, shownEvidence } from "./cards-model";
import { resultArcs } from "./dial-model";
import { page } from "./paint";

/** How often a running card's facts and the byte counts read; sooner they would only flicker. */
const TALLY_MS = 250;
/** A stalled sample fades the rates to zero once, over this long. */
const STALL_FADE_MS = 800;
/** Views keep painting this long after the last change, for glides to land. */
const SETTLE_MS = 1_000;
const RUNNING: readonly ShownPhase[] = ["connecting", "warmup", ...STAGES];
const runningPhase = (phase: ShownPhase): phase is Phase => RUNNING.includes(phase);

export type Live = ReturnType<typeof createLive>;

export function createLive(app: App) {
  const { run, preferences, servers, units } = app;
  let movedAt = Number.NEGATIVE_INFINITY;
  const moved = signal(0);
  const bump = () => {
    movedAt = pageMs();
    moved.set(moved.peek() + 1);
  };

  const tally = signal({ run: 0, stage: 0 });
  let talliedAt = Number.NEGATIVE_INFINITY;
  effect(() => {
    const next = { run: run.bytes(), stage: run.stageBytes() };
    const growing = run.running() && next.run > tally.peek().run;
    if (growing && pageMs() - talliedAt < TALLY_MS) return;
    talliedAt = pageMs();
    tally.set(next);
  });

  // The peaks are running maxima of what live ticks drew, warmups included, so axes never step back; a new run starts them over.
  const peaks = signal({ lane: 0, combined: 0 });
  effect(() => {
    run.throughputVersion();
    const sample = run.live();
    untrack(() => {
      const current = peaks.peek();
      if (!run.throughput.length && !sample) {
        if (current.lane || current.combined) peaks.set({ lane: 0, combined: 0 });
        return;
      }
      const down = sample?.down ?? 0;
      const up = sample?.up ?? 0;
      if (Math.max(down, up) > current.lane || down + up > current.combined)
        peaks.set({
          lane: Math.max(current.lane, down, up),
          combined: Math.max(current.combined, down + up),
        });
    });
  });
  const finishedPeak = computed(() =>
    run.phase() === "complete" ? plotPeak(run.throughput) : null,
  );
  let prevScales: ReturnType<typeof throughputScales> | undefined;
  const scales = computed(() => {
    const next = throughputScales(
      run.results(),
      {
        lane: finishedPeak() ?? peaks().lane,
        combined: finishedPeak() ?? peaks().combined,
        running: run.running(),
      },
      preferences.config().visualization.throughputMaxBytesPerSec,
      units(),
    );
    if (
      prevScales &&
      prevScales.chartBytesPerSec === next.chartBytesPerSec &&
      prevScales.gaugeBytesPerSec === next.gaugeBytesPerSec &&
      prevScales.tier === next.tier
    )
      return prevScales;
    return (prevScales = next);
  });
  /** Every rate on the page reads in one unit, the dial's. */
  let prevRateUnits: RateUnits | undefined;
  const rateUnits = computed<RateUnits>(() => {
    const base = units();
    const tier = scales().tier;
    if (
      prevRateUnits &&
      prevRateUnits.base === base.base &&
      prevRateUnits.kind === base.kind &&
      prevRateUnits.tier === tier
    )
      return prevRateUnits;
    return (prevRateUnits = { ...base, tier });
  });

  // The rates show one stage at a time; a new stage has no rate, its first evidence snaps in and a stall fades once.
  const down = new Glide();
  const up = new Glide();
  const rateStage = signal<TransferStage | null>(null);
  let stalled = false;
  effect(() => {
    const sample = run.live();
    // A stopped run keeps the rate it last showed, until the next run leaves "aborted".
    const held = !sample && run.phase() === "aborted";
    untrack(() => {
      if (!held && sample?.stage !== rateStage.peek()) {
        rateStage.set(null);
        stalled = false;
      }
      if (!sample || (sample.down === null && sample.up === null) || (sample.stalled && stalled))
        return;
      const correction = {
        snap: rateStage.peek() === null,
        over: sample.stalled ? STALL_FADE_MS : undefined,
      };
      stalled = sample.stalled;
      down.set(sample.down ?? 0, correction);
      up.set(sample.bridgedUp ?? sample.up ?? 0, correction);
      rateStage.set(sample.stage);
      bump();
    });
  });

  // The result lens and the latency focus; all servers follow the run's focus, and a server shown alone takes it when it measured latency.
  const lens = signal("");
  const chosen = signal<string | null>(null);
  const measuredLatency = (id: string | null) =>
    !!id &&
    (run.details.peek()?.servers.some((entry) => entry.server.id === id && entry.latencyTarget) ??
      true);
  function showServer(id: string): void {
    const pin = app.latencyPin.peek();
    batch(() => {
      lens.set(id);
      chosen.set(
        measuredLatency(id)
          ? id
          : measuredLatency(pin)
            ? pin
            : (run.details.peek()?.latencyFocus ?? null),
      );
    });
  }
  /** Shows one server's latency, mid-run included; every server is probed alike, only the view changes. */
  function showLatency(id: string): void {
    batch(() => {
      app.latencyPin.set(id);
      chosen.set(id);
    });
  }
  effect(() => {
    const details = run.details();
    const running = run.running();
    untrack(() => {
      if (!details)
        return batch(() => {
          lens.set("");
          chosen.set(null);
        });
      if (running) lens.set("");
      if (!lens.peek()) showServer("");
    });
  });
  const focus = computed(() => chosen() ?? servers.latencyServer());
  const series = computed(() => {
    const id = focus();
    return id ? run.latency(id) : null;
  });
  // A late reply revises a closed bucket hundreds of times a second, so views follow the series on the page's frames.
  const bucketFrame = signal(0);
  let bucketPending: (() => void) | null = null;
  onCleanup(() => bucketPending?.());
  effect(() => {
    series()?.version();
    untrack(() => {
      if (!bucketPending)
        bucketPending = animate((now) => {
          const wait = page.waits(now);
          if (wait) return wait;
          bucketPending = null;
          bucketFrame.set(bucketFrame.peek() + 1);
          return false;
        });
    });
  });
  const buckets = (): readonly LatencyBucket[] => {
    bucketFrame();
    return series()?.buckets ?? [];
  };
  /** Gives the idle monitor's probes between runs, else the run's. */
  const pulse = (): readonly LatencyBucket[] => {
    app.idle.version();
    const own = buckets();
    return run.running() || !app.idle.buckets.length ? own : app.idle.buckets;
  };
  const replies = computed(() => {
    const newest = pulse().at(-1);
    // Until the window's first bucket closes, the latency warmup's own replies read.
    const warm = !newest && run.stage() === "latency" ? run.warmupRtt()[focus() ?? ""] : undefined;
    const view = run.phase() === "warmup" ? servers.views().get(focus() ?? "") : null;
    return {
      rttMs: newest ? newest.medianRttMs : (warm ?? view?.latency.path?.rttMs ?? null),
      lost: !!newest && newest.pingCount > 0 && newest.medianRttMs === null,
    };
  });
  /** Gives the streamed summaries while running, the saved ones once complete. */
  const focused = computed(() =>
    run.details()?.servers.find((entry) => entry.server.id === focus()),
  );
  const ready = computed(() => run.phase() === "idle" && run.plan() === null);
  const summaries = computed<Partial<Record<Stage, LatencySummary | null>>>(() => {
    const saved = focused()?.latencyByStage;
    if (run.phase() === "complete" && saved) return saved;
    const streamed = series()?.summaries() ?? {};
    return Object.keys(streamed).length ? streamed : (saved ?? {});
  });

  const added = computed(() => (run.result() ? (focused()?.addedLatency ?? null) : null));
  const idle = computed(() => summaries().latency ?? null);
  const evidence = computed(() =>
    shownEvidence({
      table: run.table(),
      details: run.details(),
      lens: lens(),
      focus: focus(),
      run: { ...run.results(), status: run.statuses() },
      idle: idle(),
    }),
  );
  const arcs = computed(() => (run.phase() === "complete" ? resultArcs(evidence()) : []));
  const selected = signal<Stage | null>(null);
  effect(() => {
    run.result();
    lens();
    selected.set(null);
  });
  const resultStage = computed(() => selected() ?? arcs()[0]?.stage ?? "latency");
  const completedRtt = computed(() =>
    run.phase() === "complete" && resultStage() === "latency"
      ? (evidence().latency?.reportedMs ?? null)
      : null,
  );
  const msScale = computed(() => {
    const phase = run.phase();
    return (
      phase === "latency" ||
      (phase === "warmup" && run.stage() === "latency") ||
      completedRtt() !== null
    );
  });
  const latencyAxis = computed(() => latencyAxisMs(buckets(), !run.running()));
  // The round trip shows only on the millisecond scale; between runs the idle probes move it unseen and wake nothing.
  const rtt = new Glide();
  effect(() => {
    const ms = completedRtt() ?? replies().rttMs;
    const shown = msScale();
    if (ms === null) return;
    untrack(() => {
      rtt.set(ms, { snap: !shown });
      if (shown) bump();
    });
  });

  const stageSamples = () => {
    run.throughputVersion();
    return run.traces;
  };
  const bucketVersion = (stage: Stage) => {
    bucketFrame();
    return series()?.versions[stage] ?? 0;
  };

  // Progress corrects the shown segment's clock, a running segment keeps it moving, a new segment starts it at zero.
  const phaseClock = new Glide();
  const budget = signal(0);
  let segment = "";
  let stale: object | null = null;
  let fresh = true;
  effect(() => {
    const progress = run.progress();
    const key = `${run.phase()}:${run.shownAt()}`;
    const step = run.step();
    untrack(() => {
      if (run.phase.peek() === "aborted") phaseClock.hold();
      else if (key !== segment) {
        segment = key;
        stale = progress;
        fresh = true;
        phaseClock.set(0, { snap: true });
        budget.set(0);
      } else if (progress !== stale) {
        const running = step === "running" && progress.budgetMs > 0;
        phaseClock.set(progress.elapsedMs, {
          rate: running ? 1 : 0,
          max: progress.budgetMs,
          snap: fresh,
        });
        budget.set(progress.budgetMs);
        fresh = false;
      }
      bump();
    });
  });

  // The run clock counts from the start; it holds when the run stops and reads the result's own duration once complete.
  const runClock = new Glide();
  effect(() => {
    const phase = run.phase();
    const result = run.result();
    untrack(() => {
      if (phase === "connecting") runClock.set(0, { rate: 1, snap: true });
      else if (phase === "idle") runClock.set(0, { snap: true });
      else if (phase === "complete" && result) runClock.set(result.durationMs, { snap: true });
      else if (phase === "aborted") runClock.hold();
      bump();
    });
  });

  // Each stage's state in the shown run, from one projection of its facts; an ended run keeps its last phase for its stage.
  const lastPhase = signal<Phase | null>(null);
  effect(() => {
    const phase = run.phase();
    untrack(() => {
      if (runningPhase(phase)) lastPhase.set(phase);
      else if (phase === "idle") lastPhase.set(null);
    });
  });
  const shownPlan = computed(() => run.plan() ?? preferences.config());
  const states = computed<Record<Stage, StageState>>(() => {
    const phase = run.phase();
    const shown = runningPhase(phase) ? phase : lastPhase();
    const current = run.stage();
    const statuses = run.statuses();
    const stall = run.stall() !== null;
    const ended: StageFacts["ended"] =
      phase === "complete" ? "complete" : phase === "aborted" ? "stopped" : null;
    const plan = shownPlan();
    const entries = STAGES.map((stage) => {
      const mine = current === stage;
      const facts = {
        planned: planned(plan, stage),
        settled: statuses[stage] ?? null,
        phase: mine ? shown : null,
        stalled: mine && stall,
        ended,
      };
      return [stage, stageState(facts)] as const;
    });
    return Object.fromEntries(entries) as Record<Stage, StageState>;
  });

  const stages = computed(() => STAGES.filter((stage) => planned(shownPlan(), stage)));
  const plotStage = computed(() => {
    const current = run.phase() === "complete" ? resultStage() : run.stage();
    return current && stages().includes(current) ? current : stages()[0];
  });
  const shownState = (stage: Stage) => evidence().status[stage] ?? states()[stage];
  const reason = (stage: Stage) => {
    const table = run.table();
    return table ? cardLine(table, stage, lens()) : "";
  };
  /** A start the servers already refuse reads as blocked before anyone presses Start. */
  const preparation = computed<Preparation>(() => {
    const own = run.preparation();
    return own === "idle" && run.phase() === "idle" && !servers.loading() && app.blocker()
      ? "blocked"
      : own;
  });
  const targets = computed(() => selectedServers(servers, servers.upcoming()));
  const indicated = computed(() => run.details()?.selection ?? targets());
  const latencyStages = computed(() =>
    activities(shownPlan())
      .filter(needsPings)
      .map(({ stage }) => stage),
  );
  const latencyEnabled = computed(() => latencyStages().length > 0);
  const latencyPlanned = computed(() => activities(preferences.config()).some(needsPings));

  return {
    units,
    rateUnits,
    scales,
    down,
    up,
    /** The rates show this transfer stage's evidence; null before its first. */
    rateStage: rateStage as Read<TransferStage | null>,
    rtt,
    /** Gives the newest reply's median, unanimated, and whether the newest probes went unanswered. */
    replies,
    arcs,
    selected,
    plotStage,
    evidence,
    completedRtt,
    msScale,
    latencyAxis,
    phaseClock,
    /** Holds the shown segment's length once its progress arrives; 0 before. */
    budget: budget as Read<number>,
    runClock,
    moved: moved as Read<number>,
    /** The bytes moved, read a few times a second; what reads beside them follows it. */
    tally: tally as Read<{ run: number; stage: number }>,
    beat: () => (rateStage.peek() === null ? null : moved.peek()),
    /** Painting may stop once no run is live and the last change has landed. */
    active: (now: number) => run.running.peek() || now - movedAt < SETTLE_MS,
    states,
    /** Keeps the phase the shown run was last in once it ends; a stop in a stage's warmup reached none of it. */
    endedIn: lastPhase as Read<Phase | null>,
    stages,
    shownState,
    reason,
    ready,
    preparation,
    latencyStages,
    shownPlan,
    latencyEnabled,
    latencyPlanned,
    /** The cards show this server; "" for every server together. */
    lens: lens as Read<string>,
    targets,
    indicated,
    showServer,
    showLatency,
    focus,
    buckets,
    bucketVersion,
    stageSamples,
    pulse,
    summaries,
    added,
    idle,
  };
}

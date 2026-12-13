// The run as the page sees it; only the current run writes the facts views read.
import type { LatencyBucket } from "../engine/measure/buckets";
import type { LatencySummary } from "../engine/measure/latency";
import type { Clock } from "../engine/run/clock";
import {
  grid,
  type CellStatus,
  type Grid,
  type StageStatus,
  type MultiServerResult,
  type RunResult,
  type ServerFailure,
  type StagePlans,
  type StageResults,
} from "../engine/run/result";
import {
  Run,
  type StartFailure,
  type LiveSample,
  type Phase,
  type RunOptions,
  type RunPlan,
} from "../engine/run/run";
import { CHECK_FAILED } from "../engine/net/checks";
import { needsPings } from "../engine/net/streams";
import {
  activities,
  adaptWarmup,
  planned,
  STAGES,
  totalMs,
  type Stage,
} from "../engine/run/schedule";
import type { FailureReason, OpenStage, PreparedServer, Stall, TestConfig } from "../engine/types";
import { batch, computed, effect, signal, untrack, type Read, type Signal } from "../lib/signal";
import type { PreferenceStore } from "./preferences";
import { BucketSeries, ThroughputSeries, type ThroughputSample } from "./series";

/** Coverage assumes the longest warmup, since the RTT that adapts it is known only after the checks. */
const SESSION_MARGIN_MS = 60_000;
const LONGEST_WARMUP_RTT_MS = Number.POSITIVE_INFINITY;
const LIVE: readonly (keyof TestConfig)[] = ["stages", "duration", "adaptive", "visualization"];

const pick = (config: Partial<TestConfig>, keys: readonly (keyof TestConfig)[]) =>
  Object.fromEntries(
    Object.entries(config).filter(([key]) => keys.includes(key as keyof TestConfig)),
  ) as Partial<TestConfig>;
const omit = (config: Partial<TestConfig>, keys: readonly (keyof TestConfig)[]) =>
  Object.fromEntries(
    Object.entries(config).filter(([key]) => !keys.includes(key as keyof TestConfig)),
  ) as Partial<TestConfig>;

const valid = (config: TestConfig) =>
  STAGES.some((name) => planned(config, name)) &&
  Object.values(config.duration).every((ms) => Number.isFinite(ms) && ms >= 0);

interface RunEnvironment {
  preferences: PreferenceStore;
  /** Why Start cannot run now; it shows where it arises, so a refused Start adds nothing. */
  blocker: Read<string>;
  /** Why a Start now is refused at once, said in its place until its cause clears; "" lets it run. */
  refusal: Read<string>;
  /** The page's sign-in and every grant must cover `plannedMs`; throws with the words to show. */
  authorize(plannedMs: number, signal: AbortSignal): Promise<void>;
  /** Checks the selected servers again and takes their leases, which `release` lowers; throws the words to show when one
   *  refuses `config`, or an AbortError when superseded. */
  prepare(
    signal: AbortSignal,
    config: TestConfig,
  ): Promise<{
    servers: PreparedServer[];
    failures: StartFailure[];
    focus: string;
    release(): void;
  }>;
  lock(signal: AbortSignal, queued: () => void): Promise<() => void>;
  /** Whether a run of `totalMs` still fits the sign-in; a live change that lengthens the test must. */
  fits(totalMs: number): boolean;
  /** A server failed during the run, or with null the whole run did: a path that failed is checked again. */
  recheck(failure: ServerFailure | null): void;
  /** Hands a finished run to History; null withdraws the one shown. */
  finished(run: { result: RunResult; plans: StagePlans } | null): void;
  open: OpenStage;
  mint: RunOptions["mint"];
  streams: RunOptions["streams"];
  clock?: Clock;
}

export type Preparation =
  "idle" | "waiting" | "authenticating" | "checking" | "launching" | "blocked" | "failed";
/** What the console shows; `data-phase` carries it. */
export type ShownPhase = "idle" | Phase | "complete" | "aborted";
type Step = "preparing" | "running" | "finalizing";

interface ServerSeries {
  series: BucketSeries;
  buckets: readonly LatencyBucket[];
  version: Signal<number>;
  summaries: Signal<Partial<Record<Stage, LatencySummary | null>>>;
}

interface LatencySeries {
  readonly buckets: readonly LatencyBucket[];
  readonly version: Read<number>;
  readonly summaries: Read<Partial<Record<Stage, LatencySummary | null>>>;
}

const NO_RESULTS: StageResults = {
  latency: null,
  download: null,
  upload: null,
  bidirectional: null,
};

export function createRun(env: RunEnvironment) {
  const { preferences } = env;
  const phase = signal<ShownPhase>("idle");
  const stage = signal<Stage | null>(null);
  const step = signal<Step | null>(null);
  const shownAt = signal(0);
  const origins = signal<Partial<Record<Stage, number>>>({});
  const progress = signal({ elapsedMs: 0, budgetMs: 0 });
  const stall = signal<Stall | null>(null);
  const live = signal<LiveSample | null>(null);
  /** Each server's latest latency-warmup median. */
  const warmupRtt = signal<Readonly<Record<string, number>>>({});
  const stageBytes = signal(0);
  const throughput = new ThroughputSeries();
  const throughputVersion = signal(0);
  const serverSeries = new Map<string, ServerSeries>();
  /** Bumped when the series of a run that went are let go. */
  const seriesReset = signal(0);
  const results = signal(NO_RESULTS);
  /** Each settled stage as the run reported it. */
  const settled = signal<Partial<Record<Stage, StageStatus>>>({});
  const details = signal<MultiServerResult | null>(null);
  const result = signal<RunResult | null>(null);
  const plan = signal<RunPlan | null>(null);
  const preparation = signal<Preparation>("idle");
  const startError = signal("");
  /** Why the latest live change was refused, until a change applies or the run goes. */
  const refusal = signal("");
  /** The servers the current or last run measured, as Start prepared them. */
  const prepared = signal<readonly PreparedServer[]>([]);
  /** Edits made while a test starts, or that a running one cannot take: the next test's, until this one goes. */
  const waiting = signal<Partial<TestConfig>>({});
  const upcoming = computed(() => ({ ...preferences.config(), ...waiting() }));

  let run: Run | null = null;
  let rttMs = 0;
  let release = () => {};
  let pending: AbortController | null = null;
  /** The start error shown is an outright refusal, which clears with its cause. */
  let refusedOutright = false;
  /** The cumulative bytes the shown stage started from, and the latest reading. */
  let stageBase = { stage: "", bytes: 0, last: 0 };

  const running = computed(() => !["idle", "complete", "aborted"].includes(phase()));
  const queued = computed(() => preparation() === "waiting");
  /** The shown run as servers by stages: the finished result's, or so far, the running stage as each server stands. */
  const table = computed<Grid | null>(() => {
    const finished = result();
    if (finished) return grid(finished);
    const shown = details();
    if (!shown) return null;
    const reported = settled();
    const stages = Object.fromEntries(
      STAGES.map((name) => [name, reported[name] ?? "not-run"]),
    ) as Record<Stage, StageStatus>;
    // A stopped run keeps the stage it stopped in as it stood.
    const now = stage();
    const current = (running() || phase() === "aborted") && now && !reported[now] ? now : null;
    return grid({ ...results(), stages, multiServer: shown }, current);
  });
  /** Each settled stage as the grid judges it. */
  const statuses = computed(() => {
    const judged = table();
    const reported = settled();
    return Object.fromEntries(
      STAGES.filter((name) => reported[name]).map((name) => [name, judged!.columns[name]]),
    ) as Partial<Record<Stage, CellStatus>>;
  });
  const preparing = computed(() =>
    ["authenticating", "checking", "launching"].includes(preparation()),
  );

  const series = (id: string): ServerSeries => {
    let entry = serverSeries.get(id);
    if (!entry) {
      const own = new BucketSeries();
      entry = { series: own, buckets: own.buckets, version: signal(0), summaries: signal({}) };
      serverSeries.set(id, entry);
    }
    return entry;
  };

  function reset(): void {
    batch(() => {
      throughput.clear();
      throughputVersion.set(throughputVersion.peek() + 1);
      serverSeries.clear();
      seriesReset.set(seriesReset.peek() + 1);
      phase.set("idle");
      stage.set(null);
      step.set(null);
      shownAt.set(0);
      origins.set({});
      progress.set({ elapsedMs: 0, budgetMs: 0 });
      stall.set(null);
      live.set(null);
      warmupRtt.set({});
      stageBytes.set(0);
      results.set(NO_RESULTS);
      settled.set({});
      details.set(null);
      result.set(null);
      plan.set(null);
      startError.set("");
      refusal.set("");
      prepared.set([]);
      preparation.set("idle");
    });
    stageBase = { stage: "", bytes: 0, last: 0 };
  }

  /** Lets go of the run: its late events can never reach the facts of a newer one. */
  function releaseRun(): void {
    release();
    release = () => {};
    run?.abort();
    run = null;
  }

  function follow(current: Run): void {
    const unsubscribe = current.on((event) => {
      switch (event.type) {
        case "phase":
          return batch(() => {
            if (event.phase !== phase.peek()) stageBytes.set(0);
            // A stage's warmup hands its live rate on to its window; only a new stage starts without one.
            if (event.stage !== stage.peek()) live.set(null);
            phase.set(event.phase);
            stage.set(event.stage);
            step.set(event.step);
            shownAt.set(event.t);
            if (event.phase === event.stage)
              origins.set({ ...origins.peek(), [event.stage]: event.t });
            if (event.step === "preparing") progress.set({ elapsedMs: 0, budgetMs: 0 });
            if (event.phase === "connecting") preparation.set("idle");
          });
        case "progress":
          return progress.set({ elapsedMs: event.elapsedMs, budgetMs: event.budgetMs });
        case "stall":
          return stall.set(event.stall);
        case "live": {
          const { sample } = event;
          if (sample.warmup) return live.set(sample);
          // A new stage counts from the last reading; a count that went backwards starts over.
          if (sample.stage !== stageBase.stage || sample.bytes < stageBase.last)
            stageBase = {
              stage: sample.stage,
              bytes: sample.bytes < stageBase.last ? 0 : stageBase.last,
              last: 0,
            };
          stageBase.last = sample.bytes;
          for (const dir of ["down", "up"] as const) {
            const bytesPerSec = sample[dir];
            if (bytesPerSec !== null)
              throughput.append({
                t: sample.t,
                bytesPerSec,
                bytesCumulative: sample.bytes,
                dir,
                stage: sample.stage,
                continuityId: sample.continuityId,
                ticks: 1,
                t0: sample.t,
                t1: sample.t,
              });
          }
          return batch(() => {
            live.set(sample);
            stageBytes.set(sample.bytes - stageBase.bytes);
            throughputVersion.set(throughputVersion.peek() + 1);
          });
        }
        case "warmupReply":
          return warmupRtt.set({ ...warmupRtt.peek(), [event.serverId]: event.rttMs });
        case "latency": {
          const entry = series(event.serverId);
          entry.series.upsert(event.bucket);
          return entry.version.set(entry.version.peek() + 1);
        }
        case "summary": {
          const entry = series(event.serverId);
          return entry.summaries.set({ ...entry.summaries.peek(), [event.stage]: event.summary });
        }
        case "failure":
          if (!event.start) env.recheck(event.failure);
          return details.set(current.details());
        case "stageEnd":
          return batch(() => {
            settled.set({ ...settled.peek(), [event.stage]: event.status });
            results.set(event.results);
            details.set(current.details());
          });
        case "complete": {
          const { result: finished, plans } = event;
          // A run that measured nothing puts every path it used in doubt.
          if (!grid(finished).measured) env.recheck(null);
          batch(() => {
            live.set(null);
            stall.set(null);
            result.set(finished);
            settled.set(finished.stages);
            results.set(finished);
            details.set(finished.multiServer);
            stage.set(null);
            step.set(null);
            phase.set("complete");
          });
          env.finished({ result: finished, plans });
          releaseRun();
          return settle();
        }
        case "aborted":
          batch(() => {
            live.set(null);
            stall.set(null);
            phase.set("aborted");
          });
          // Nothing reads a run that ended; what it measured lives in the facts above.
          releaseRun();
          return settle();
      }
    });
    release = unsubscribe;
  }

  async function launch(signal: AbortSignal): Promise<void> {
    const unlock = await env.lock(signal, () => preparation.set("waiting"));
    try {
      signal.throwIfAborted();
      preparation.set("authenticating");
      await begin(structuredClone(preferences.config.peek()), signal, unlock);
    } catch (error) {
      unlock();
      throw error;
    }
  }

  async function begin(config: TestConfig, signal: AbortSignal, unlock: () => void): Promise<void> {
    await env.authorize(
      totalMs(adaptWarmup(config, LONGEST_WARMUP_RTT_MS)) + SESSION_MARGIN_MS,
      signal,
    );
    signal.throwIfAborted();
    preparation.set("checking");
    const ready = await env.prepare(signal, config);
    let next: Run;
    let focus: PreparedServer;
    let runPlan: RunPlan;
    try {
      signal.throwIfAborted();
      if (!ready.servers.length)
        throw new Error(
          ready.failures
            .map(({ server, message }) =>
              ready.failures.length > 1 ? `${server.name}: ${message}` : message,
            )
            .join("; ") || CHECK_FAILED,
        );
      focus = ready.servers.find(({ server }) => server.id === ready.focus) ?? ready.servers[0]!;
      // Stage edits made while it prepared shape the run, unless they move its proven paths or outlast the sign-in.
      const live = pick(waiting.peek(), LIVE);
      const merged = { ...config, ...live };
      const pings = (each: TestConfig) => activities(each).some(needsPings);
      if (
        Object.keys(live).length &&
        pings(merged) === pings(config) &&
        env.fits(totalMs(adaptWarmup(merged, LONGEST_WARMUP_RTT_MS)) + SESSION_MARGIN_MS)
      ) {
        config = merged;
        batch(() => {
          waiting.set(omit(waiting.peek(), LIVE));
          preferences.set({ config: { ...preferences.config.peek(), ...live } });
        });
      }
      runPlan = adaptWarmup(config, focus.latency?.rttMs ?? 0);
      next = new Run({
        servers: ready.servers,
        focus: focus.server.id,
        failures: ready.failures,
        plan: runPlan,
        open: env.open,
        mint: env.mint,
        streams: env.streams,
        clock: env.clock,
      });
    } catch (error) {
      ready.release();
      throw error;
    }
    // The previous result clears only now: canceling earlier keeps it. One batch, so Start never looks idle.
    batch(() => {
      releaseRun();
      env.finished(null);
      reset();
      preparation.set("launching");
      prepared.set(ready.servers);
      plan.set(runPlan);
      details.set(next.details());
    });
    run = next;
    rttMs = focus.latency?.rttMs ?? 0;
    follow(next);
    const unfollow = release;
    release = () => {
      unfollow();
      ready.release();
      unlock();
    };
    next.start();
  }

  function toggle(): void {
    if (running.peek()) {
      cancel();
      run?.stop();
      return;
    }
    if (pending) return cancel();
    const refused = env.refusal.peek();
    if (refused) {
      refusedOutright = true;
      return batch(() => {
        startError.set(refused);
        preparation.set("blocked");
      });
    }
    if (env.blocker.peek()) return;
    const task = new AbortController();
    pending = task;
    batch(() => {
      startError.set("");
      preparation.set("authenticating");
    });
    const current = () => pending === task;
    launch(task.signal)
      .catch((cause) => {
        if (!current() || (cause instanceof DOMException && cause.name === "AbortError")) return;
        batch(() => {
          startError.set(cause instanceof Error ? cause.message : CHECK_FAILED);
          preparation.set(preparation.peek() === "authenticating" ? "blocked" : "failed");
        });
      })
      .finally(() => {
        if (!current()) return;
        pending = null;
        if (preparing.peek()) preparation.set("idle");
        if (!running.peek()) return settle();
        const live = pick(waiting.peek(), LIVE);
        if (!Object.keys(live).length) return;
        waiting.set(omit(waiting.peek(), LIVE));
        if (!configure(live)) wait(live);
      });
  }

  function cancel(): void {
    pending?.abort();
    pending = null;
    refusedOutright = false;
    batch(() => {
      startError.set("");
      preparation.set("idle");
    });
    if (!running.peek()) settle();
  }

  function settle(): void {
    const edits = waiting.peek();
    if (pending || running.peek() || !Object.keys(edits).length) return;
    batch(() => {
      waiting.set({});
      preferences.set({ config: { ...preferences.config.peek(), ...edits } });
    });
  }

  const stopLapse = effect(() => {
    if (env.refusal() || !refusedOutright) return;
    untrack(cancel);
  });

  const onlyStage = (name: Stage) => {
    const { stages } = upcoming();
    return stages[name] && !STAGES.some((each) => each !== name && stages[each]);
  };

  /** Whether a stage may be turned on or off now; while a test runs, the run's own rule decides. */
  const canToggle = (name: Stage) => {
    if (onlyStage(name)) return false;
    if (!running() || preparing()) return true;
    // The first stage locks as preparation ends: follow every phase.
    phase();
    return run?.canChange(name) ?? false;
  };

  /** The one writer of test settings; an edit a starting or running test cannot take waits for the next test. */
  function configure(patch: Partial<TestConfig>): boolean {
    // A refusal speaks for the change that caused it, never for a later one.
    refusal.set("");
    const current = run && running.peek() ? run : null;
    const later = preparing.peek()
      ? omit(patch, ["visualization"])
      : current
        ? omit(patch, LIVE)
        : {};
    if (!valid({ ...upcoming.peek(), ...patch })) return false;
    if (Object.keys(later).length) {
      wait(later);
      patch = omit(patch, Object.keys(later) as (keyof TestConfig)[]);
    }
    const keys = Object.keys(patch);
    if (!keys.length) return true;
    const candidate = { ...preferences.config.peek(), ...patch };
    if (current && keys.some((key) => key !== "visualization")) {
      const runPlan = adaptWarmup(
        {
          ...current.plan,
          stages: candidate.stages,
          duration: candidate.duration,
          adaptive: candidate.adaptive,
        },
        rttMs,
      );
      const refuse = (message: string) => (refusal.set(message), false);
      const remainingMs = totalMs(runPlan) - shownAt.peek() - progress.peek().elapsedMs;
      if (totalMs(runPlan) > totalMs(current.plan) && !env.fits(remainingMs + SESSION_MARGIN_MS))
        return refuse("This change would extend the test beyond the current sign-in.");
      try {
        current.reconfigure({
          stages: runPlan.stages,
          duration: runPlan.duration,
          adaptive: runPlan.adaptive,
        });
      } catch (cause) {
        return refuse(
          cause instanceof Error ? cause.message : "This change cannot apply to the running test.",
        );
      }
      plan.set(current.plan);
    }
    // A change to what Start would run lapses a refused or failed start; the gauge alone leaves it be.
    if (keys.some((key) => key !== "visualization") && !queued.peek()) cancel();
    preferences.set({ config: { ...preferences.config.peek(), ...patch } });
    return true;
  }

  function wait(edits: Partial<TestConfig>): void {
    const settled = preferences.config.peek();
    const next = { ...waiting.peek(), ...edits };
    waiting.set(
      Object.fromEntries(
        Object.entries(next).filter(
          ([key, value]) =>
            JSON.stringify(value) !== JSON.stringify(settled[key as keyof TestConfig]),
        ),
      ),
    );
  }

  function toggleStage(name: Stage): boolean {
    const config = upcoming.peek();
    const stages = { ...config.stages, [name]: !config.stages[name] };
    if (!canToggle(name)) return false;
    return configure({ stages });
  }

  function returnToStart(): void {
    cancel();
    releaseRun();
    env.finished(null);
    reset();
    settle();
  }

  function end(reason: FailureReason, message: string): void {
    if (running.peek()) run?.end(reason, message);
  }

  return {
    phase: phase as Read<ShownPhase>,
    stage: stage as Read<Stage | null>,
    step: step as Read<Step | null>,
    shownAt: shownAt as Read<number>,
    origins: origins as Read<Partial<Record<Stage, number>>>,
    progress: progress as Read<{ elapsedMs: number; budgetMs: number }>,
    stall: stall as Read<Stall | null>,
    live: live as Read<LiveSample | null>,
    warmupRtt: warmupRtt as Read<Readonly<Record<string, number>>>,
    stageBytes: stageBytes as Read<number>,
    throughput: throughput.samples as readonly ThroughputSample[],
    traces: throughput.traces as Readonly<ThroughputSeries["traces"]>,
    throughputVersion: throughputVersion as Read<number>,
    /** One server's latency buckets and summaries; read `version` to follow the buckets. */
    latency: (id: string): LatencySeries => {
      seriesReset();
      return series(id);
    },
    results: results as Read<StageResults>,
    statuses,
    table,
    details: details as Read<MultiServerResult | null>,
    result: result as Read<RunResult | null>,
    plan: plan as Read<RunPlan | null>,
    preparation: preparation as Read<Preparation>,
    startError: startError as Read<string>,
    refusal: refusal as Read<string>,
    prepared: prepared as Read<readonly PreparedServer[]>,
    running,
    preparing,
    queued: queued as Read<boolean>,
    onlyStage,
    canToggle,
    upcoming: upcoming as Read<TestConfig>,
    waiting: waiting as Read<Partial<TestConfig>>,
    toggle,
    cancel,
    configure,
    toggleStage,
    returnToStart,
    end,
    dispose() {
      stopLapse();
      cancel();
      releaseRun();
    },
  };
}

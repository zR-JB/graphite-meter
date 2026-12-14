// The run as the page sees it; only the current run writes the facts views read.
import type { LatencySummary } from "../engine/measure/latency";
import {
  grid,
  type CellStatus,
  movedBytes,
  type RunResult,
  type ServerFailure,
  type StagePlans,
  type StageResults,
} from "../engine/run/result";
import {
  Run,
  type LiveSample,
  type Phase,
  type RunEvent,
  type RunOptions,
  type RunPlan,
} from "../engine/run/run";
import { stageLimit, type Prepared } from "../engine/net/servers";
import { CHECK_FAILED } from "../engine/net/checks";
import { needsPings } from "../engine/net/streams";
import {
  activities,
  adaptWarmup,
  planned,
  directions,
  STAGES,
  totalMs,
  type Stage,
} from "../engine/run/schedule";
import type { FailureReason, PreparedServer, Stall, TestConfig } from "../engine/types";
import { batch, computed, effect, signal, untrack, type Read } from "../lib/signal";
import { stageLimitError } from "../view/words";
import type { PreferenceStore } from "./preferences";
import { BucketSeries, ThroughputSeries } from "./series";

/** Coverage assumes the longest warmup, since the RTT that adapts it is known only after the checks. */
const SESSION_MARGIN_MS = 60_000;
const sessionMs = (config: TestConfig) =>
  totalMs(adaptWarmup(config, Number.POSITIVE_INFINITY)) + SESSION_MARGIN_MS;
const LIVE: readonly (keyof TestConfig)[] = ["stages", "duration", "adaptive", "visualization"];

function split(config: Partial<TestConfig>, now: readonly (keyof TestConfig)[] = LIVE) {
  const groups = Object.groupBy(Object.entries(config), ([key]) =>
    now.includes(key as keyof TestConfig) ? "live" : "later",
  );
  return {
    live: Object.fromEntries(groups.live ?? []) as Partial<TestConfig>,
    later: Object.fromEntries(groups.later ?? []) as Partial<TestConfig>,
  };
}

const valid = (config: TestConfig) =>
  STAGES.some((name) => planned(config, name)) &&
  Object.values(config.duration).every((ms) => Number.isFinite(ms) && ms >= 0);

interface RunEnvironment extends Pick<RunOptions, "open" | "mint" | "streams" | "clock"> {
  preferences: PreferenceStore;
  /** Why Start cannot run now; it shows where it arises, so a refused Start adds nothing. */
  blocker: Read<string>;
  /** Why a Start now is refused at once, said in its place until its cause clears; "" lets it run. */
  refusal: Read<string>;
  /** The page's sign-in and every grant must cover `plannedMs`; throws with the words to show. */
  authorize(plannedMs: number, signal: AbortSignal): Promise<void>;
  /** Checks the selected servers again and takes their leases, which `release` lowers; throws the words to show when one
   *  refuses `config`, or an AbortError when superseded. */
  prepare(signal: AbortSignal, config: TestConfig): Promise<Prepared>;
  lock(signal: AbortSignal, queued: () => void): Promise<() => void>;
  /** Whether a run of `totalMs` still fits the sign-in; a live change that lengthens the test must. */
  fits(totalMs: number): boolean;
  /** A server failed during the run, or with null the whole run did: a path that failed is checked again. */
  recheck(failure: ServerFailure | null): void;
  /** Hands a finished run to History; null withdraws the one shown. */
  finished(run: { result: RunResult; plans: StagePlans } | null): void;
}

export type Preparation = "idle" | "waiting" | "authenticating" | "checking" | "blocked" | "failed";
/** What the console shows; `data-phase` carries it. */
export type ShownPhase = "idle" | Phase | "complete" | "aborted";
type Snapshot = StageResults & Pick<RunResult, "stages" | "multiServer">;

class ServerSeries extends BucketSeries {
  readonly summaries = signal<Partial<Record<Stage, LatencySummary | null>>>({});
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
  const segment = signal<Extract<RunEvent, { type: "phase" }> | null>(null);
  const stage = computed(() => segment()?.stage ?? null);
  const shownAt = computed(() => segment()?.t ?? 0);
  const origins = signal<Partial<Record<Stage, number>>>({});
  const progress = signal({ elapsedMs: 0, budgetMs: 0 });
  const stall = signal<Stall | null>(null);
  const live = signal<LiveSample | null>(null);
  /** Each server's latest latency-warmup median. */
  const warmupRtt = signal<Readonly<Record<string, number>>>({});
  const bytes = signal(0);
  const stageBase = signal(0);
  const throughput = new ThroughputSeries();
  const throughputVersion = signal(0);
  const serverSeries = signal(new Map<string, ServerSeries>());
  const snapshot = signal<Snapshot | RunResult | null>(null);
  const result = computed(() => {
    const current = snapshot();
    return current && "durationMs" in current ? current : null;
  });
  const plans = signal<StagePlans | null>(null);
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

  let active: {
    engine: Run;
    rttMs: number;
    limit: ReturnType<typeof stageLimit>;
    release(): void;
  } | null = null;
  let pending: AbortController | null = null;
  /** The start error shown is an outright refusal, which clears with its cause. */
  let refusedOutright = false;
  const running = computed(() => !["idle", "complete", "aborted"].includes(phase()));
  const queued = computed(() => preparation() === "waiting");
  const table = computed(() => {
    const shown = snapshot();
    if (!shown) return null;
    const now = stage();
    return grid(shown, now && shown.stages[now] === "not-run" ? now : null);
  });
  const statuses = computed<Partial<Record<Stage, CellStatus>>>(() => {
    const shown = snapshot();
    if (!shown) return {};
    const { columns } = table()!;
    return result()
      ? columns
      : Object.fromEntries(
          STAGES.filter((stage) => shown.stages[stage] !== "not-run").map((stage) => [
            stage,
            columns[stage],
          ]),
        );
  });
  const preparing = computed(
    () => preparation() === "authenticating" || preparation() === "checking",
  );

  const series = (id: string) => {
    const all = serverSeries();
    let entry = all.get(id);
    if (!entry) all.set(id, (entry = new ServerSeries()));
    return entry;
  };

  function reset(): void {
    batch(() => {
      throughput.clear();
      throughputVersion.set(throughputVersion.peek() + 1);
      serverSeries.set(new Map());
      phase.set("idle");
      segment.set(null);
      origins.set({});
      progress.set({ elapsedMs: 0, budgetMs: 0 });
      stall.set(null);
      live.set(null);
      warmupRtt.set({});
      bytes.set(0);
      plans.set(null);
      stageBase.set(0);
      snapshot.set(null);
      plan.set(null);
      startError.set("");
      refusal.set("");
      prepared.set([]);
      preparation.set("idle");
    });
  }

  /** Lets go of the run: its late events can never reach the facts of a newer one. */
  function releaseRun(): void {
    const previous = active;
    active = null;
    previous?.release();
  }

  function follow(current: Run) {
    return current.on((event) => {
      switch (event.type) {
        case "phase":
          return batch(() => {
            if (event.stage !== stage.peek()) {
              stageBase.set(bytes.peek());
              live.set(null);
            }
            phase.set(event.phase);
            segment.set(event);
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
          for (const dir of directions(sample.stage)) {
            const bytesPerSec = sample[dir];
            if (bytesPerSec !== null)
              throughput.append({
                t: sample.t,
                bytesPerSec,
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
            if (sample.bytes < bytes.peek()) stageBase.set(0);
            bytes.set(sample.bytes);
            throughputVersion.set(throughputVersion.peek() + 1);
          });
        }
        case "warmupReply":
          return warmupRtt.set({ ...warmupRtt.peek(), [event.serverId]: event.rttMs });
        case "latency":
          return series(event.serverId).upsert(event.bucket);
        case "summary": {
          const entry = series(event.serverId);
          return entry.summaries.set({ ...entry.summaries.peek(), [event.stage]: event.summary });
        }
        case "failure":
          if (!event.start) env.recheck(event.failure);
          return snapshot.set({ ...snapshot.peek()!, multiServer: current.details() });
        case "stageEnd":
          return batch(() => {
            snapshot.set(event.result);
            bytes.set(movedBytes(event.result.multiServer));
          });
        case "complete":
        case "aborted":
          return batch(() => {
            live.set(null);
            stall.set(null);
            try {
              if (event.type === "aborted") {
                phase.set("aborted");
              } else {
                snapshot.set(event.result);
                plans.set(event.plans);
                bytes.set(movedBytes(event.result.multiServer));
                segment.set(null);
                phase.set("complete");
                // Sign-out sees the run end and the save queue together.
                if (!table.peek()!.measured) env.recheck(null);
                env.finished(event);
              }
            } finally {
              releaseRun();
              settle();
            }
          });
      }
    });
  }

  async function launch(signal: AbortSignal): Promise<void> {
    const unlock = await env.lock(signal, () => preparation.set("waiting"));
    let releaseLeases: (() => void) | undefined;
    let stop: (() => void) | undefined;
    const release = () => {
      stop?.();
      releaseLeases?.();
      unlock();
    };
    try {
      signal.throwIfAborted();
      preparation.set("authenticating");
      let config = preferences.config.peek();
      await env.authorize(sessionMs(config), signal);
      signal.throwIfAborted();
      preparation.set("checking");
      const ready = await env.prepare(signal, config);
      releaseLeases = () => ready.release();
      signal.throwIfAborted();
      if (!ready.servers.length)
        throw new Error(
          ready.failures
            .map(({ server, message }) =>
              ready.failures.length > 1 ? `${server.name}: ${message}` : message,
            )
            .join("; ") || CHECK_FAILED,
        );
      const focus =
        ready.servers.find(({ server }) => server.id === ready.focus) ?? ready.servers[0]!;
      // Stage edits made while it prepared shape the run, unless they move its proven paths or outlast the sign-in.
      const { live, later } = split(waiting.peek());
      const merged = { ...config, ...live };
      const pings = (each: TestConfig) => activities(each).some(needsPings);
      if (
        Object.keys(live).length &&
        pings(merged) === pings(config) &&
        env.fits(sessionMs(merged))
      ) {
        config = merged;
        batch(() => {
          waiting.set(later);
          preferences.set({ config: { ...preferences.config.peek(), ...live } });
        });
      }
      signal.throwIfAborted();
      const limit = stageLimit(
        ready.servers.map(({ server, discovery }) => ({ name: server.name, discovery })),
      );
      const refused = stageLimitError(config, limit);
      if (refused) throw new Error(refused);
      const rttMs = focus.latency?.rttMs ?? 0;
      const runPlan = adaptWarmup(config, rttMs);
      const next = new Run({
        servers: ready.servers,
        focus: focus.server.id,
        failures: ready.failures,
        plan: runPlan,
        open: env.open,
        mint: env.mint,
        streams: env.streams,
        clock: env.clock,
      });
      const unfollow = follow(next);
      stop = () => {
        unfollow();
        next.abort();
      };
      active = { engine: next, rttMs, limit, release };
      // Keep the previous result through cancellation. Run.start emits its first phase synchronously.
      batch(() => {
        env.finished(null);
        reset();
        prepared.set(ready.servers);
        plan.set(runPlan);
        snapshot.set({
          ...NO_RESULTS,
          stages: {
            latency: "not-run",
            download: "not-run",
            upload: "not-run",
            bidirectional: "not-run",
          },
          multiServer: next.details(),
        });
        next.start();
      });
    } catch (error) {
      if (active?.release === release) {
        releaseRun();
        reset();
      } else release();
      throw error;
    }
  }

  function toggle(): void {
    if (running.peek()) {
      cancel();
      active?.engine.stop();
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
        const { live, later } = split(waiting.peek());
        if (!Object.keys(live).length) return;
        waiting.set(later);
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
    return active?.engine.canChange(name) ?? false;
  };

  /** The one writer of test settings; an edit a starting or running test cannot take waits for the next test. */
  function configure(patch: Partial<TestConfig>): boolean {
    // A refusal speaks for the change that caused it, never for a later one.
    refusal.set("");
    const runningNow = active;
    if (!valid({ ...upcoming.peek(), ...patch })) return false;
    if (preparing.peek() || runningNow) {
      const { live, later } = split(patch, preparing.peek() ? ["visualization"] : LIVE);
      if (Object.keys(later).length) wait(later);
      patch = live;
    }
    const keys = Object.keys(patch);
    if (!keys.length) return true;
    const changing = keys.some((key) => key !== "visualization");
    if (runningNow && changing) {
      const config = { ...preferences.config.peek(), ...patch };
      const { engine: current, rttMs, limit } = runningNow;
      const refuse = (message: string) => (refusal.set(message), false);
      const refused = stageLimitError(config, limit);
      if (refused) return refuse(refused);
      const { stages, duration, adaptive } = config;
      const runPlan = adaptWarmup({ ...current.plan, stages, duration, adaptive }, rttMs);
      const previous = current.remainingMs();
      const remainingMs = current.remainingMs(runPlan);
      if (remainingMs > previous && !env.fits(remainingMs + SESSION_MARGIN_MS))
        return refuse("This change would extend the test beyond the current sign-in.");
      try {
        current.reconfigure({ stages, duration: runPlan.duration, adaptive });
      } catch (cause) {
        return refuse(
          cause instanceof Error ? cause.message : "This change cannot apply to the running test.",
        );
      }
      plan.set(current.plan);
    }
    // A change to what Start would run lapses a refused or failed start; the gauge alone leaves it be.
    if (changing && !queued.peek()) cancel();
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
    if (pending) cancel();
    if (running.peek()) active?.engine.end(reason, message);
  }

  return {
    phase: phase as Read<ShownPhase>,
    stage,
    step: computed(() => segment()?.step ?? null),
    shownAt,
    origins: origins as Read<Partial<Record<Stage, number>>>,
    progress: progress as Read<{ elapsedMs: number; budgetMs: number }>,
    stall: stall as Read<Stall | null>,
    live: live as Read<LiveSample | null>,
    warmupRtt: warmupRtt as Read<Readonly<Record<string, number>>>,
    bytes: bytes as Read<number>,
    stageBytes: computed(() => bytes() - stageBase()),
    throughput: throughput.samples,
    traces: throughput.traces as Readonly<ThroughputSeries["traces"]>,
    throughputVersion: throughputVersion as Read<number>,
    latency: series as (id: string) => {
      readonly buckets: ServerSeries["buckets"];
      readonly version: Read<number>;
      readonly versions: Readonly<ServerSeries["versions"]>;
      readonly summaries: Read<ReturnType<ServerSeries["summaries"]>>;
    },
    results: computed<StageResults>(() => snapshot() ?? NO_RESULTS),
    statuses,
    table,
    details: computed(() => snapshot()?.multiServer ?? null),
    result,
    plans: plans as Read<StagePlans | null>,
    plan: plan as Read<RunPlan | null>,
    preparation: preparation as Read<Preparation>,
    startError: startError as Read<string>,
    refusal: refusal as Read<string>,
    prepared: prepared as Read<readonly PreparedServer[]>,
    running,
    preparing,
    queued,
    onlyStage,
    canToggle,
    upcoming,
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

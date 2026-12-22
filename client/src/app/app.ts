// The application, wired once at boot; views read its signals and call its methods.
import { Population } from "../engine/measure/latency";
import { planStreams } from "../engine/net/streams";
import { readPageConfig, createPageSession } from "../engine/net/page";
import { createServers } from "../engine/net/servers";
import { openProbeChannel } from "../engine/lanes/probes";
import { mintUpload, openStage } from "../engine/lanes/stage";
import { adaptWarmup, timeline } from "../engine/run/schedule";
import { ROLES } from "../engine/types";
import { pageMs } from "../lib/frame";
import { batch, computed, effect, signal, untrack, type Read } from "../lib/signal";
import { AUTH_ROUTES } from "../protocol/routes";
import { savePlots } from "./history/plots";
import { historyRecord } from "./history/records";
import { HistoryRepository } from "./history/repository";
import { createHistorySaving } from "./history/saving";
import { createPreferences, savingResults } from "./preferences";
import { createRun } from "./run";
import { BucketSeries, IDLE_LIMIT, idleBucket } from "./series";
import { stageLimitError } from "../view/words";

/** Leaving waits at most this long for the result to reach History. */
const SIGN_OUT_SAVE_MS = 3_000;

export type App = ReturnType<typeof createApp>;

/** Storage that is absent or blocked reads as none. */
const local = () => {
  try {
    return localStorage;
  } catch {
    return null;
  }
};

async function holdRun(signal: AbortSignal, queued: () => void): Promise<() => void> {
  if (!navigator.locks) return () => {};
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const take = (options: LockOptions) =>
    new Promise<boolean>((taken, failed) => {
      navigator.locks
        .request("graphite-meter-run", options, (lock) => {
          taken(lock !== null);
          return lock && held;
        })
        .catch(failed);
    });
  if (!(await take({ ifAvailable: true }))) {
    signal.throwIfAborted();
    queued();
    await take({ signal });
  }
  return release;
}

export function createApp() {
  const preferences = createPreferences(local(), window);
  const page = readPageConfig();
  const session = createPageSession(page, pageMs);
  const saving = computed(() =>
    savingResults(preferences.resultHistoryPreference(), page.historyDefault),
  );
  const history = new HistoryRepository();
  const saver = createHistorySaving(history, saving, window);

  const booted = signal(false);
  const signingOut = signal(false);
  const visible = signal(document.visibilityState === "visible");
  const online = signal(navigator.onLine);
  const latencyPin = signal<string | null>(null);
  const idle = new BucketSeries(IDLE_LIMIT);
  let idlePopulation = new Population();
  const clearIdle = () => {
    idlePopulation = new Population();
    idle.clear();
  };
  let idleServer: string | null = null;
  /** Whether a test runs or starts, bound once the run exists: the servers it needs are made first. */
  const busy = signal<() => boolean>(() => false);

  const servers = createServers({
    page,
    session,
    config: preferences.config,
    setTransports: (transports) =>
      preferences.set({ config: { ...preferences.config.peek(), transports } }),
    active: computed(() => booted() && visible() && !signingOut() && !busy()()),
    busy: computed(() => busy()()),
    hidden: computed(() => !visible() && !busy()()),
    online,
    latencyPin,
    openProbeChannel,
    idleLatency(id, outcomes) {
      batch(() => {
        if (id !== idleServer) {
          idleServer = id;
          clearIdle();
        }
        for (const outcome of outcomes) {
          idlePopulation.observe({ ...outcome, inWindow: true });
          idle.upsert(idleBucket(outcome.observedAt, outcome.rttMs, outcome.timedOut));
        }
      });
    },
    now: pageMs,
  });

  const limitError = computed(() => stageLimitError(preferences.config(), servers.stageLimit()));
  // What Start waits for: the servers, then each planned stage within every server's limit, then lanes that fit.
  const blocker = computed(() =>
    signingOut() ? "Signing out" : servers.blocker() || limitError() || servers.streamPlanError(),
  );
  const run = createRun({
    preferences,
    blocker,
    refusal: computed(() => {
      if (servers.loading()) return "Test servers are still loading. Try again in a moment.";
      const { state } = servers.approval();
      return state === "preparing" || state === "waiting"
        ? "Finish signing in to the selected server before starting."
        : "";
    }),
    authorize: servers.authorize,
    prepare: servers.prepare,
    lock: holdRun,
    fits: servers.fits,
    recheck: servers.recheck,
    finished(finished) {
      if (!finished) return saver.withdraw();
      const { servers: measured, failures } = finished.result.multiServer;
      for (const own of measured)
        servers.proved(
          own.server.id,
          ROLES.filter(
            (role) =>
              !failures.some(
                (failure) => failure.serverId === own.server.id && failure.scope === role,
              ) &&
              (role === "throughput"
                ? !!(own.download || own.upload || own.bidirectional?.down || own.bidirectional?.up)
                : Object.values(own.latencyByStage).some(
                    (population) => population?.p50Ms != null,
                  )),
          ),
        );
      const record = historyRecord(finished);
      const focus = record.result.multiServer.latencyFocus;
      record.plots = savePlots(run.origins.peek(), run.throughput, run.latency(focus).buckets);
      saver.offer(record);
    },
    open: openStage,
    mint: mintUpload,
    streams: (prepared, activity) =>
      new Map(
        [...planStreams(prepared, activity, preferences.config.peek().transferStreams)].map(
          ([id, { down, up }]) => [id, { streams: { down: down.planned, up: up.planned } }],
        ),
      ),
  });
  busy.set(computed(() => run.running() || run.preparing()));
  const plannedSegments = computed(() => {
    const plan = run.running() ? run.plan() : null;
    if (plan) return timeline(plan);
    const rttMs = servers.views().get(servers.latencyServer() ?? "")?.latency.path?.rttMs ?? 0;
    return timeline(adaptWarmup(run.upcoming(), rttMs));
  });
  const plannedMs = computed(() => plannedSegments().at(-1)?.end ?? 0);
  const plannedWarmupMs = computed(() => {
    const first = plannedSegments()[0];
    return first?.phase === "warmup" ? first.end - first.start : 0;
  });
  // A run's latency replaces the idle series, and a newly shown server starts its own.
  const stopIdle = effect(() => {
    servers.latencyServer();
    run.running();
    clearIdle();
  });

  const onVisibility = () => {
    visible.set(document.visibilityState === "visible");
    if (visible.peek()) servers.resume();
  };
  const onOnline = () => online.set(navigator.onLine);
  const events = new AbortController();
  document.addEventListener("visibilitychange", onVisibility, events);
  window.addEventListener("online", onOnline, events);
  window.addEventListener("offline", onOnline, events);

  async function signOut(): Promise<void> {
    signingOut.set(true);
    run.end("sign-in-required", "Signed out during the test");
    if (!run.running.peek() && !saver.pending.peek()) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, SIGN_OUT_SAVE_MS);
    const stop = effect(() => {
      if (!run.running() && !saver.pending()) resolve();
    });
    await promise;
    clearTimeout(timer);
    stop();
  }

  function expired() {
    const reason = session.ended();
    if (!reason || signingOut.peek()) return;
    void untrack(signOut).then(() => {
      dispose();
      location.replace(`${AUTH_ROUTES.login}?reason=${encodeURIComponent(reason)}`);
    });
  }
  const stopSessionEnd = effect(expired);

  function dispose(): void {
    stopIdle();
    stopSessionEnd();
    events.abort();
    run.dispose();
    servers.dispose();
    saver.dispose();
    history.close();
    preferences.dispose();
  }

  return {
    page,
    session,
    preferences,
    units: computed(() => ({ base: preferences.unitBase(), kind: preferences.unitKind() })),
    servers,
    run,
    history,
    saver,
    saving,
    blocker,
    limitError,
    /** The running test's length, else the next one's, its warmup adapted to the latency server's round trip. */
    plannedMs,
    plannedWarmupMs,
    plannedSegments,
    latencyPin,
    /** The idle probes between runs; `summary` is a live reading, never a result. */
    idle: {
      buckets: idle.buckets,
      version: idle.version as Read<number>,
      summary: () => (idle.version(), idlePopulation.summary()),
    },
    boot() {
      if (booted.peek()) return;
      booted.set(true);
      void servers.load();
    },
    signOut,
    signingOut: signingOut as Read<boolean>,
    stay(): void {
      batch(() => {
        signingOut.set(false);
        expired();
      });
    },
    dispose,
  };
}

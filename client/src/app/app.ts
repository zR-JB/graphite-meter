// The application, wired once at boot; views read its signals and call its methods.
import { planStreams } from "../engine/net/streams";
import { readPageConfig, createPageSession } from "../engine/net/page";
import { createServers, stageLimit } from "../engine/net/servers";
import { openProbeChannel } from "../engine/lanes/probes";
import { mintUpload, openStage } from "../engine/lanes/stage";
import type { LatencyBucket } from "../engine/measure/buckets";
import { adaptWarmup, timeline } from "../engine/run/schedule";
import { ROLES } from "../engine/types";
import { pageMs } from "../lib/frame";
import { computed, effect, signal, untrack, type Read } from "../lib/signal";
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
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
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
  /** A lapsed sign-in is being left: nothing checks or probes against it any more. */
  const leaving = signal(false);
  const visible = signal(document.visibilityState === "visible");
  const online = signal(navigator.onLine);
  const latencyPin = signal<string | null>(null);
  const idleSeries = new BucketSeries(IDLE_LIMIT);
  const idle = {
    server: null as string | null,
    buckets: idleSeries.buckets,
    version: signal(0),
  };
  const clearIdle = () => {
    idleSeries.clear();
    idle.version.set(idle.version.peek() + 1);
  };
  /** Whether a test runs or starts, bound once the run exists: the servers it needs are made first. */
  const busy = signal<() => boolean>(() => false);

  const servers = createServers({
    page,
    session,
    config: preferences.config,
    setTransports: (transports) =>
      preferences.set({ config: { ...preferences.config.peek(), transports } }),
    active: computed(() => booted() && visible() && !leaving() && !busy()()),
    busy: computed(() => busy()()),
    hidden: computed(() => !visible() && !busy()()),
    online,
    latencyPin,
    openProbeChannel,
    idleLatency(id, outcomes) {
      if (id !== idle.server) {
        idle.server = id;
        idleSeries.clear();
      }
      for (const { observedAt, rttMs, timedOut } of outcomes)
        idleSeries.upsert(idleBucket(observedAt, rttMs, timedOut));
      idle.version.set(idle.version.peek() + 1);
    },
    now: pageMs,
  });

  const limitError = computed(() => stageLimitError(preferences.config(), servers.stageLimit()));
  // What Start waits for: the servers, then each planned stage within every server's limit, then lanes that fit.
  const blocker = computed(() => servers.blocker() || limitError() || servers.streamPlanError());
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
    async prepare(signal, config) {
      const ready = await servers.prepare(signal, config);
      const limit = stageLimit(
        ready.servers.map(({ server, discovery }) => ({ name: server.name, discovery })),
      );
      const refused = stageLimitError(config, limit);
      if (!refused) return ready;
      ready.release();
      throw new Error(refused);
    },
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
    const rttMs = servers.views().get(servers.latencyServer() ?? "")?.latency.path?.rttMs ?? 0;
    return timeline(plan ?? adaptWarmup(run.upcoming(), rttMs));
  });
  const plannedMs = computed(() => plannedSegments().at(-1)?.end ?? 0);
  // A run's latency replaces the idle series, and a newly shown server starts its own.
  const stopIdle = effect(() => {
    servers.latencyServer();
    run.running();
    untrack(clearIdle);
  });

  const onVisibility = () => {
    visible.set(document.visibilityState === "visible");
    if (visible.peek()) servers.resume();
  };
  const onOnline = () => online.set(navigator.onLine);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOnline);

  const signingOut = signal(false);
  const leave = () => {
    signingOut.set(true);
    run.end("sign-in-required", "Signed out during the test");
  };
  /** Resolves, within a few seconds, once no run is live and the result shown is saved. */
  const settled = () =>
    new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const timer = setTimeout(finish, SIGN_OUT_SAVE_MS);
      const stop = effect(() => {
        if (!run.running() && !saver.pending()) queueMicrotask(finish);
      });
    });
  // A lapsed sign-in ends the run, keeps what it can, and leaves for sign-in once.
  const stopSessionEnd = effect(() => {
    const reason = session.ended();
    if (!reason || signingOut.peek()) return;
    untrack(() => {
      leaving.set(true);
      leave();
    });
    void settled().then(() => {
      dispose();
      location.replace(`${AUTH_ROUTES.login}?reason=${encodeURIComponent(reason)}`);
    });
  });

  function dispose(): void {
    stopIdle();
    stopSessionEnd();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOnline);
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
    servers,
    run,
    history,
    saver,
    saving,
    blocker,
    limitError,
    /** The running test's length, else the next one's, its warmup adapted to the latency server's round trip. */
    plannedMs,
    plannedSegments,
    latencyPin,
    /** The latency server's idle probes between runs; `version` bumps when `buckets` changes in place. */
    idle: idle as {
      readonly buckets: readonly LatencyBucket[];
      readonly version: typeof idle.version;
    },
    boot() {
      if (booted.peek()) return;
      booted.set(true);
      void servers.load();
    },
    /** Before the sign-out form leaves: a running test ends, the result's write gets a few seconds, and nothing leaves for sign-in. */
    async signOut(): Promise<void> {
      leave();
      await settled();
    },
    /** Leaving for sign-out or an ended sign-in, which unload no longer asks about. */
    signingOut: signingOut as Read<boolean>,
    /** A sign-out given up: the page goes on, and an ended sign-in leaves for sign-in again. */
    stay(): void {
      signingOut.set(false);
    },
    dispose,
  };
}

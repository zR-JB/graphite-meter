// One server's connection evidence between runs, the Settings view of it, and its link: a bus and workers that last.
import {
  batch,
  computed,
  effect,
  onCleanup,
  scope,
  signal,
  untrack,
  type Read,
  type Signal,
} from "../../lib/signal";
import type { CatalogEntry } from "../../protocol/documents";
import {
  identityOf,
  ROLES,
  type Discovery,
  type FailureReason,
  type LatencyPath,
  type Link,
  type OpenProbeChannel,
  type PreparedServer,
  type ProbeChannelEvents,
  type ProbeOutcome,
  type Role,
  type ServerAuth,
  type ServerIdentity,
  type ThroughputPath,
} from "../types";
import {
  checkLatency,
  checkThroughput,
  discover,
  failureOf,
  withinBudget,
  type CheckContext,
  type Failure,
} from "./checks";
import { createBusSlot, IDLE_INTERVAL_MS } from "../lanes/probes";
import { createWorkerPool } from "../lanes/pool";
import { createLease } from "./lease";
import { delay } from "../run/clock";
import type { Limiter } from "./limiter";
import type { PageConfig, PageSession } from "./page";
import { isLoopback, selectionText, stillValid, type Selection } from "./paths";

export const FRESH_MS = 120_000;
/** A selected server re-reads its discovery this often, also after a failed read; the shown one's bus proves more. */
const LIVENESS_MS = 60_000;
const HIDDEN_MS = 30_000;
const DISCOVERY_BUDGET_MS = 5_000;
const ROLE_BUDGET_MS = 12_000;
const OFFLINE = "This device is offline";

export type Readiness = "unchecked" | "checking" | "verified" | "sign-in" | "failed";

interface RoleView<P> {
  /** The saved choice this role answers. */
  selection: string;
  state: "unchecked" | "checking" | "verified" | "failed";
  path: P | null;
  message: string | null;
  /** A start does not check its failure again: only the user, Retry or a changed server clears it. */
  waits?: boolean;
  reason?: FailureReason;
}

export interface ServerView {
  server: ServerIdentity;
  discovery: Discovery | null;
  readiness: Readiness;
  message: string | null;
  /** A sign-in is a reason no connection check can clear. */
  blocked: string | null;
  throughput: RoleView<ThroughputPath>;
  latency: RoleView<LatencyPath>;
  /** Whether all required paths have verified evidence. */
  ready: boolean;
  /** Settings is discovering this unselected server. */
  metadataChecking: boolean;
  /** An idle monitor probes this server's latency. Its outcomes reach `idleLatency`. */
  idle: boolean;
  /** An idle monitor last said that replies flow or that its bus went quiet. Null before one spoke. */
  connectivity: "connected" | "offline" | null;
}

interface CheckOptions {
  /** A retry re-reads discovery and redoes the role checks (all, or only `role`), whatever holds them back. */
  force?: boolean;
  role?: Role;
  /** Start and resume re-read discovery and re-check what failed or was verified before this page-ms instant. */
  since?: number;
  /** Start proves its paths as its run will use them, opening no session only to prove one. */
  start?: boolean;
  signal?: AbortSignal;
}

export interface ConnectionEnv {
  page: PageConfig;
  session: PageSession;
  limiter: Limiter;
  openProbeChannel: OpenProbeChannel;
  active: Read<boolean>;
  hidden: Read<boolean>;
  online: Read<boolean>;
  /** Settings is open, so unselected servers are discovered for their names and limits. */
  metadata: Read<boolean>;
  /** The server whose latency the console shows between runs. */
  latencyServer: Read<string | null>;
  selections: Record<Role, Read<Selection>>;
  latencyNeeded: Read<boolean>;
  idleLatency(id: string, outcomes: readonly ProbeOutcome[]): void;
  now(): number;
}

export interface Connection {
  readonly entry: CatalogEntry;
  readonly auth: ServerAuth;
  readonly view: Read<ServerView>;
  readonly link: Link;
  /** Without options, does what has fallen due. It never rejects, and outcomes land in the view. */
  check(options?: CheckOptions): Promise<void>;
  /** Missing latency does not invalidate a working throughput path. */
  prepared(since: number): PreparedServer | null;
  proved(roles: readonly Role[]): void;
  controlFailed(error: unknown): void;
  /** Verified roles become unchecked, e.g. after a run failed on them, which a `deferred` check proves again only at the next start. */
  invalidate(roles: readonly Role[], deferred?: boolean): void;
  requireSignIn(message?: string): void;
  /** The network or the page came back, so retryable failures fall due and stale evidence is checked again. */
  resume(): void;
  dispose(): void;
}

type Task = { abort: AbortController; quiet: boolean; promise: Promise<void> };
/** A failure and when to retry it. `due` is Infinity when only the user, a start or a changed server can clear it. */
type Fault = { failure: Failure; due: number };
type Outcome<P> =
  | { state: "verified"; path: P }
  | { state: "held"; selection: string; generation: string }
  | { state: "failed"; fault: Fault; selection: string; generation: string };

export function createConnection(
  entry: CatalogEntry,
  auth: ServerAuth,
  selected: Read<boolean>,
  env: ConnectionEnv,
): Connection {
  const [connection, dispose] = scope(() => connect(entry, auth, selected, env));
  return { ...connection, dispose };
}

function connect(
  entry: CatalogEntry,
  auth: ServerAuth,
  selected: Read<boolean>,
  env: ConnectionEnv,
): Omit<Connection, "dispose"> {
  const { now, page } = env;
  const parked: ProbeChannelEvents = {
    ready() {},
    outcomes(outcomes) {
      if (disposed || !watchedPath.peek()) return;
      env.idleLatency(entry.id, outcomes);
      // Timeouts alone prove the bus runs, not that the server answers.
      if (outcomes.some(({ timedOut }) => !timedOut)) connectivity.set("connected");
    },
    interrupted() {},
    // A bus that went quiet is a path to prove again, since a peer that died leaves Ready; a check dials it anew.
    stalled() {
      if (disposed) return;
      link.bus.dispose();
      if (watchedPath.peek()) connectivity.set("offline");
      quiet.set(true);
    },
    resumed() {},
    signInRequired() {
      queueMicrotask(() => disposed || requireSignIn());
    },
  };
  const workers = createWorkerPool();
  const lease = createLease(entry.url, auth);
  const link: Link = { bus: createBusSlot(env.openProbeChannel, parked), workers, lease };
  const context: CheckContext = { entry, auth, lease, page, bus: link.bus, now };
  const discovery = signal<Discovery | null>(null);
  /** Control failures stay visible through quiet re-reads. */
  const fault = signal<Fault | null>(null);
  const discovering = signal<Task | null>(null);
  const connectivity = signal<ServerView["connectivity"]>(null);
  const quiet = signal(false);
  let disposed = false;

  // The browser's offline word is advisory: a link without a gateway reads offline yet reaches its server.
  const loopback = isLoopback(new URL(entry.url).hostname);
  const offline = computed(() => !loopback && !env.online());
  const required = (role: Role) => selected() && (role === "throughput" || env.latencyNeeded());
  const name = computed(() => discovery()?.server.name || entry.name);
  const location = computed(() => {
    const known = discovery();
    return known ? known.server.location : entry.location;
  });
  const identity = computed(() => identityOf({ ...entry, name: name(), location: location() }));

  function roleCheck<P extends ThroughputPath | LatencyPath>(
    role: Role,
    verify: (
      context: CheckContext,
      discovery: Discovery,
      selection: Selection,
      signal: AbortSignal,
      start: boolean,
    ) => Promise<P>,
  ) {
    const task = signal<Task | null>(null);
    const outcome = signal<Outcome<P> | null>(null);
    const selection = env.selections[role];
    const current = computed(() => {
      const result = outcome();
      const known = discovery();
      if (!result || !known) return null;
      const matches =
        result.state === "verified"
          ? stillValid(result.path, known, role, selection(), page)
          : known.generation === result.generation &&
            selectionText(selection()) === result.selection;
      return matches ? result : null;
    });
    function probe(owner: AbortSignal | undefined, start: boolean) {
      const running = task.peek();
      if (running) return running.promise;
      const known = discovery.peek()!;
      const chosen = selection.peek();
      const text = selectionText(chosen);
      return job(
        task,
        false,
        ROLE_BUDGET_MS,
        owner,
        (signal) => verify(context, known, chosen, signal, start),
        (path) => outcome.set({ state: "verified", path }),
        (error) =>
          outcome.set({
            state: "failed",
            fault: faultAfter(error),
            selection: text,
            generation: known.generation,
          }),
      );
    }
    const path = () => {
      const result = current();
      return result?.state === "verified" ? result.path : null;
    };
    return {
      task,
      outcome,
      current,
      path,
      probe,
      busy: computed(() => task() !== null),
      prove() {
        const verified = current.peek();
        if (verified?.state === "verified")
          outcome.set({ state: "verified", path: { ...verified.path, verifiedAt: now() } });
      },
    };
  }
  const roles = {
    throughput: roleCheck("throughput", checkThroughput),
    latency: roleCheck("latency", checkLatency),
  };
  function failureHere(role: Role) {
    const result = roles[role].current();
    return result?.state === "failed" ? result.fault : null;
  }

  function paths(since: number): Pick<PreparedServer, "throughput" | "latency"> | null {
    if (!selected() || !discovery() || fault()) return null;
    const throughputPath = roles.throughput.path();
    if (!throughputPath || throughputPath.verifiedAt < since) return null;
    const latencyPath = roles.latency.path();
    return {
      throughput: throughputPath,
      latency:
        env.latencyNeeded() && latencyPath && latencyPath.verifiedAt >= since ? latencyPath : null,
    };
  }

  const watchedPath = computed(() =>
    env.latencyServer() === entry.id && env.active() && required("latency") && !fault()
      ? roles.latency.path()
      : null,
  );

  // These say what falls due, in page ms. Infinity means nothing, or what waits on the user.
  const roleDue = (role: Role): number => {
    const check = roles[role];
    if (!required(role) || check.busy()) return Infinity;
    const result = check.current();
    if (!result) return 0;
    return result.state === "failed" ? result.fault.due : Infinity;
  };
  const discoveryDue = computed((): number => {
    if (discovering() || (!selected() && !env.metadata())) return Infinity;
    const failed = fault();
    if (failed) return failed.due;
    const known = discovery();
    if (!known) return 0;
    if (!selected()) return known.readAt + FRESH_MS;
    return known.readAt + LIVENESS_MS;
  });
  const signedOut = () => auth.left() <= 0 && !fault.peek()?.failure.signIn;
  const dueAt = computed((): number => {
    let at = discoveryDue();
    // A grant's end falls due on the page clock. Its wall-clock end is caught where anything is checked.
    if (!fault()?.failure.signIn) at = Math.min(at, now() + auth.left());
    if (discovery() && !fault() && !discovering())
      for (const role of ROLES) at = Math.min(at, roleDue(role));
    return at;
  });

  function cancel(slot: Signal<Task | null>): void {
    const task = slot.peek();
    if (!task) return;
    slot.set(null);
    task.abort.abort(new DOMException("Connection selection changed", "AbortError"));
  }
  function cancelAll(): void {
    batch(() => {
      cancel(discovering);
      for (const role of ROLES) cancel(roles[role].task);
    });
  }

  function faultAfter(error: unknown, readAgainMs = Infinity): Fault {
    const failure = failureOf(error, name.peek());
    // The page's own login ends for the whole page; the app navigates to sign-in.
    if (failure.signIn && auth.kind === "session") env.session.end("expired");
    return { failure, due: failure.retry === "retryable" ? now() + readAgainMs : Infinity };
  }

  /** Runs one check owning `slot` after a limiter slot, within its budget; an outcome lands only while it is current. */
  function job<T>(
    slot: Signal<Task | null>,
    quiet: boolean,
    budgetMs: number,
    owner: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
    succeeded: (value: T) => void,
    failed: (error: unknown) => void,
  ): Promise<void> {
    const abort = new AbortController();
    const signal = owner ? AbortSignal.any([abort.signal, owner]) : abort.signal;
    const settle = (apply: () => void) =>
      batch(() => {
        if (slot.peek()?.abort !== abort) return;
        if (!disposed && !signal.aborted) apply();
        slot.set(null);
      });
    const promise = (async () => {
      let release: (() => void) | undefined;
      try {
        const value = await withinBudget(signal, budgetMs, async (bounded) => {
          release = await env.limiter.acquire(entry.url, () => (selected.peek() ? 0 : 1), bounded);
          bounded.throwIfAborted();
          return run(bounded);
        });
        settle(() => succeeded(value));
      } catch (error) {
        settle(() => failed(error));
      } finally {
        release?.();
      }
    })();
    slot.set({ abort, quiet, promise });
    return promise;
  }

  function rediscover(quiet: boolean, owner?: AbortSignal): Promise<void> {
    return job(
      discovering,
      quiet,
      DISCOVERY_BUDGET_MS,
      owner,
      (signal) => discover(context, signal),
      (next) => {
        const previous = discovery.peek();
        const same = previous?.generation === next.generation;
        // A restarted server answers for its new generation; checks against the old one are moot.
        if (previous && !same) for (const role of ROLES) cancel(roles[role].task);
        // Automatic ranks by the hop first seen for a generation, so a late or upgraded one never moves its head.
        discovery.set(
          same && previous.protocol !== null ? { ...next, protocol: previous.protocol } : next,
        );
        fault.set(null);
      },
      (error) => fault.set(faultAfter(error, LIVENESS_MS)),
    );
  }

  async function check({
    force = false,
    since,
    start = false,
    role,
    signal: owner,
  }: CheckOptions = {}): Promise<void> {
    if (disposed) return;
    if (signedOut()) return requireSignIn();
    const fresh = since !== undefined;
    const forced = (each: Role) => force && (!role || each === role);
    if (force)
      batch(() => {
        for (const each of ROLES) if (forced(each)) cancel(roles[each].task);
      });
    // A retry is seen to re-read, rather than joining a quiet liveness read.
    if (force && discovering.peek()?.quiet) cancel(discovering);
    const running = discovering.peek();
    const failed = fault.peek();
    const reread =
      force ||
      (fresh
        ? failed
          ? failed.failure.retry === "retryable"
          : !discovery.peek() || discovery.peek()!.readAt < since!
        : discoveryDue.peek() <= now());
    // A selected server's own re-read keeps showing what it knew, without a checking flash.
    const quiet =
      !force && !fresh && selected.peek() && (discovery.peek() !== null || failed !== null);
    if (running) await running.promise;
    else if (reread) await rediscover(quiet, owner);
    if (disposed || owner?.aborted || !selected.peek() || fault.peek() || !discovery.peek()) return;
    const at = now();
    const stale = since ?? at - FRESH_MS;
    const due = ROLES.filter((each) =>
      untrack(() => {
        if (!required(each)) return false;
        if (forced(each) || roles[each].task()) return true;
        const result = roles[each].current();
        if (!result) return true;
        if (result.state === "held") return force || fresh;
        if (result.state === "verified") return (force || fresh) && result.path.verifiedAt < stale;
        const { failure, due } = result.fault;
        // Retrying one role leaves another role's failure alone.
        return !role && failure.retry === "retryable" && (force || fresh || due <= at);
      }),
    );
    await Promise.all(due.map((each) => roles[each].probe(owner, start)));
    // A transient failure at Start gets one more attempt within the start's own deadline.
    if (!start || disposed || owner?.aborted || !selected.peek()) return;
    const retry = due.filter((each) => failureHere(each)?.failure.retry === "retryable");
    if (!retry.length) return;
    await delay(300, owner ?? new AbortController().signal);
    if (disposed || owner?.aborted || !selected.peek() || fault.peek() || !discovery.peek()) return;
    await Promise.all(
      retry
        .filter((each) => required(each) && failureHere(each)?.failure.retry === "retryable")
        .map((each) => roles[each].probe(owner, start)),
    );
  }

  function invalidate(which: readonly Role[], deferred = false): void {
    const generation = discovery.peek()?.generation ?? "";
    batch(() => {
      for (const role of which) {
        const check = roles[role];
        if (check.outcome.peek()?.state !== "verified") continue;
        cancel(check.task);
        const selection = selectionText(env.selections[role].peek());
        check.outcome.set(deferred ? { state: "held", selection, generation } : null);
      }
    });
  }

  function requireSignIn(message?: string): void {
    const failure: Failure = {
      message: message ?? `Sign in to ${name.peek()}`,
      retry: "needs-user",
      signIn: true,
      reason: "sign-in-required",
    };
    if (auth.kind === "session") env.session.end("expired");
    batch(() => {
      cancelAll();
      fault.set({ failure, due: Infinity });
    });
  }

  function resume(): void {
    if (signedOut()) return requireSignIn();
    const reset = (each: Fault): Fault =>
      each.failure.retry === "retryable" ? { ...each, due: 0 } : each;
    batch(() => {
      const failed = fault.peek();
      if (failed) fault.set(reset(failed));
      for (const role of ROLES) {
        const { outcome } = roles[role];
        const result = outcome.peek();
        if (result?.state === "failed") outcome.set({ ...result, fault: reset(result.fault) });
      }
    });
    if (selected.peek() && !watchedPath.peek() && env.active.peek())
      void check({ since: now() - FRESH_MS });
  }

  // A changed choice cancels only its own role's check. The old outcome stays, answering the old choice.
  for (const role of ROLES) {
    const intent = computed(() => (required(role) ? selectionText(env.selections[role]()) : null));
    effect(() => {
      intent();
      untrack(() => cancel(roles[role].task));
    });
  }
  effect(() => {
    if (!selected() && !env.metadata()) untrack(() => cancel(discovering));
  });
  // A server selected again never promotes evidence older than FRESH_MS.
  let wasSelected = false;
  effect(() => {
    const isSelected = selected();
    if (isSelected && !wasSelected)
      untrack(() => {
        const at = now();
        batch(() => {
          const known = discovery.peek();
          if (known && at - known.readAt > FRESH_MS) discovery.set(null);
          for (const role of ROLES) {
            const { outcome } = roles[role];
            const result = outcome.peek();
            if (result?.state === "verified" && at - result.path.verifiedAt > FRESH_MS)
              outcome.set(null);
          }
        });
      });
    wasSelected = isSelected;
  });
  // Paths proven before the network went away are no evidence for the one that comes back.
  let wasOnline = env.online.peek();
  effect(() => {
    const online = env.online();
    if (online === wasOnline) return;
    wasOnline = online;
    untrack(() => (online ? resume() : selected() && invalidate(ROLES)));
  });
  effect(() => {
    if (!env.active()) return;
    const at = dueAt();
    if (at === Infinity) return;
    let armed = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fire = () => {
      if (!armed) return;
      // A coarse page clock (Firefox's) can still read short of `at` when its timer fires, so nothing is due yet.
      const wait = Math.ceil(at - now());
      if (wait > 0) return void (timer = setTimeout(fire, wait));
      armed = false;
      // Workers no run took since the last timed read have waited a full read cadence.
      workers.sweep();
      void check();
    };
    // What is due already starts before the page paints, so a row never flashes its unchecked state.
    if (at <= now()) queueMicrotask(fire);
    else fire();
    onCleanup(() => {
      armed = false;
      clearTimeout(timer);
    });
  });
  effect(() => {
    const path = watchedPath();
    if (!path) return;
    const { bus } = link;
    let watched = true;
    // A bus that cannot even open is a path to prove again.
    const unopened = () => queueMicrotask(() => watched && !disposed && invalidate(["latency"]));
    const open = () => {
      if (!watched) return;
      try {
        const { target } = path;
        const held = bus.take(
          { target, auth: lease, control: entry.url, intervalMs: IDLE_INTERVAL_MS, maxInFlight: 2 },
          parked,
        );
        // Every idle probe counts, as there is no warmup.
        held.measure();
      } catch {
        unopened();
      }
    };
    untrack(() => void lease.renew().then(open, () => watched && unopened()));
    onCleanup(() => {
      watched = false;
      bus.park();
    });
  });
  effect(() => {
    if (!env.active() || !quiet()) return;
    untrack(() => {
      quiet.set(false);
      invalidate(["latency"]);
    });
  });
  effect(() => {
    if (!required("latency")) link.bus.dispose();
    if (selected()) return;
    workers.drain();
    lease.end();
  });
  effect(() => {
    if (!env.hidden()) return;
    const timer = setTimeout(() => {
      link.bus.dispose();
      workers.drain();
      lease.end();
    }, HIDDEN_MS);
    onCleanup(() => clearTimeout(timer));
  });
  onCleanup(() => {
    disposed = true;
    cancelAll();
    link.bus.dispose();
    workers.close();
    lease.end();
  });

  // The view reads settled booleans, so a quiet re-read that starts and ends changes nothing it shows.
  const loud = computed(() => discovering()?.quiet === false);
  const view = computed((): ServerView => {
    const known = discovery();
    const failed = loud() ? null : fault();
    // A failure other than a sign-in reads as the device's when it says it is offline.
    const isOffline = offline();
    const words = (failure: Failure) => (isOffline && !failure.signIn ? OFFLINE : failure.message);
    // The discovery's failure stands before any path.
    const standing = failed ? words(failed.failure) : null;
    const shown = <P>(role: Role, path: P | null): RoleView<P> => {
      const selection = selectionText(env.selections[role]());
      const needed = required(role);
      if (needed && (loud() || (!failed && roles[role].busy())))
        return { selection, state: "checking", path: null, message: null };
      const failure = needed ? (failed ?? failureHere(role))?.failure : null;
      if (failure)
        return {
          selection,
          state: "failed",
          path: null,
          message: words(failure),
          waits: failure.retry !== "retryable",
          reason: failure.reason,
        };
      if (path) return { selection, state: "verified", path, message: null };
      return { selection, state: "unchecked", path: null, message: null };
    };
    const throughputView = shown("throughput", roles.throughput.path());
    const latencyView = shown("latency", roles.latency.path());
    const roleViews = ROLES.filter(required).map((role) =>
      role === "throughput" ? throughputView : latencyView,
    );
    const message = standing ?? roleViews.find((each) => each.message)?.message ?? null;
    const signIn =
      !!failed?.failure.signIn ||
      ROLES.some(
        (role) => required(role) && !roles[role].busy() && failureHere(role)?.failure.signIn,
      );
    const ready = paths(-Infinity) !== null && (!env.latencyNeeded() || !!roles.latency.path());
    const checking = loud() || ROLES.some((role) => required(role) && roles[role].busy());
    return {
      server: identity(),
      discovery: known,
      readiness: signIn
        ? "sign-in"
        : message
          ? "failed"
          : checking
            ? "checking"
            : ready
              ? "verified"
              : "unchecked",
      message,
      blocked: signIn ? message : null,
      throughput: throughputView,
      latency: latencyView,
      ready,
      metadataChecking: !selected() && loud(),
      idle: watchedPath() !== null,
      connectivity: connectivity(),
    };
  });

  return {
    entry,
    auth,
    view,
    link,
    check,
    prepared: (since) =>
      untrack(() => {
        if (auth.left() <= 0) return null;
        const ready = paths(since);
        return (
          ready && { server: identity(), auth: lease, discovery: discovery()!, link, ...ready }
        );
      }),
    proved(which) {
      batch(() => {
        for (const role of which) roles[role].prove();
      });
    },
    controlFailed(error) {
      fault.set(faultAfter(error));
    },
    invalidate,
    requireSignIn,
    resume,
  };
}

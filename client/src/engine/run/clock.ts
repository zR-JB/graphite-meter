// The main thread's wall clock and timers, and one run's time, so tests can drive both.
import { pageMs } from "../../lib/frame";
import { workerScript } from "../../lib/trusted";

/** Wall-clock milliseconds since the epoch, for timestamps that leave the page. */
export const epochMs = (): number => Date.now();

/** The page time of an epoch time; worker clocks cross realms only as epoch values. */
export const fromEpoch = (epoch: number): number => epoch - performance.timeOrigin;

export interface Clock {
  now(): number;
  epoch(): number;
  after(ms: number, fn: () => void): () => void;
}

let worker: Worker | null | undefined;
let listening = false;
let nextId = 0;
interface PendingTimer {
  at: number;
  fn: () => void;
  armedOnWorker: boolean;
}
const due = new Map<number, PendingTimer>();

// A tab hidden for minutes wakes its timers about once a minute, splitting a run's evidence; a worker's timers keep pace.
// Keep the worker dormant while the tab is visible so ordinary runs avoid an extra thread and per-tick IPC.
function timerWorker(): Worker | null {
  if (worker !== undefined) return worker;
  worker = null;
  if (typeof document === "undefined") return worker;
  try {
    worker = new Worker(workerScript(WORKERS.clock), { type: "module" });
    worker.onmessage = ({ data: id }: MessageEvent<number>) => due.get(id)?.fn();
  } catch {}
  return worker;
}

function armHiddenTimers(): void {
  if (typeof document === "undefined" || !document.hidden || due.size === 0) return;
  const host = timerWorker();
  if (!host) return;
  const now = pageMs();
  for (const [id, entry] of due) {
    if (entry.armedOnWorker) continue;
    entry.armedOnWorker = true;
    host.postMessage({ id, ms: Math.max(0, entry.at - now) });
  }
}

function ensureVisibilityHook(): void {
  if (
    listening ||
    typeof document === "undefined" ||
    typeof document.addEventListener !== "function"
  )
    return;
  listening = true;
  document.addEventListener("visibilitychange", armHiddenTimers);
}

function after(ms: number, fn: () => void): () => void {
  ensureVisibilityHook();
  const id = ++nextId;
  const at = pageMs() + ms;
  const hidden = typeof document !== "undefined" && document.hidden;
  const host = hidden ? timerWorker() : null;
  let fired = false;
  const cancel = () => {
    clearTimeout(backstop);
    const entry = due.get(id);
    if (!entry) return;
    due.delete(id);
    if (entry.armedOnWorker && worker) worker.postMessage({ id, ms: null });
  };
  const fire = () => {
    if (fired) return;
    fired = true;
    cancel();
    fn();
  };
  // The page timer backs the worker up: one that failed to load or hung never answers.
  const backstop = setTimeout(fire, ms);
  const entry: PendingTimer = { at, fn: fire, armedOnWorker: Boolean(host) };
  due.set(id, entry);
  if (host) host.postMessage({ id, ms });
  return cancel;
}

export const pageClock: Clock = { now: pageMs, epoch: epochMs, after };

/** Resolves after `ms` on the page's timers, or at once when `signal` aborts; the timer never outlives either. */
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      cancel();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const cancel = after(ms, done);
    signal.addEventListener("abort", done);
  });
}

/** `promise`, or its signal's reason as soon as that aborts; the operation still owns its cleanup. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export const GAP_MS = 1_500;

/** One run's time; active ms leave out gaps of a frozen page: reads over 1.5 s apart while nothing holds the clock. */
export class RunClock {
  readonly start: number;
  readonly startedAt: number;
  readonly #clock: Clock;
  #read: number;
  #paused = 0;
  #gap = false;
  #held = false;

  constructor(clock: Clock) {
    this.#clock = clock;
    this.start = this.#read = clock.now();
    this.startedAt = clock.epoch();
  }

  /** Page ms now; notes a gap since the previous read. */
  read(): number {
    const at = this.#clock.now();
    if (!this.#held && at - this.#read > GAP_MS) {
      this.#paused += at - this.#read;
      this.#gap = true;
    }
    return (this.#read = at);
  }

  runMs(): number {
    return this.read() - this.start;
  }

  activeMs(): number {
    return this.read() - this.start - this.#paused;
  }

  takeGap(): boolean {
    const gap = this.#gap;
    this.#gap = false;
    return gap;
  }

  get held(): boolean {
    return this.#held;
  }

  hold(): void {
    this.#held = true;
  }

  resume(): number {
    this.#held = false;
    return (this.#read = this.#clock.now());
  }
}

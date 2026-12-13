// One stage direction over fetch lanes, a worker each, or one WebTransport session worker that outlives its redials.
import type {
  Edges,
  FeedRecord,
  Flushed,
  LaneCommand,
  LaneReport,
  SessionCommand,
  SessionReport,
} from "../../protocol/messages";
import type { Ending, WorkerPool } from "../types";
import { delay, fromEpoch, pageClock } from "../run/clock";
import { EDGE_MS } from "./bytes";
import { CLOSE_GRACE_MS, lost, restartMs } from "./endings";
import { FINAL_GRACE_MS } from "./records";
import { handshakes } from "../net/webtransport";

/** A stopping session finalizes within twice the final grace and closes within its close grace; then it is terminated. */
const STOP_GRACE_MS = 2 * FINAL_GRACE_MS + CLOSE_GRACE_MS + 1_000;
/** A stopping download lane gets this long for its body to end on the server's clock; past it the body is cut. */
const DRAIN_MS = 1_000;
/** A flush waits at most this long for its lanes' answers. */
const FLUSH_MS = 250;
/** Lanes open at most this far apart and within this spread, so their connections do not start in one burst. */
const STAGGER_MS = 75;
const SPREAD_MS = 1_000;

export interface CarrierHost {
  bytes(bytes: number): void;
  /** Every lane's download total at edge `index`, at page ms `at`, once every lane passed it. */
  edge(index: number, at: number, total: number): void;
  posted(lane: number, bytes: number, elapsedMs: number): void;
  record(record: FeedRecord): void;
  /** A lane delivered for the first time since it opened. */
  delivered(): void;
  /** Settles a lane's ending. Returns true when the lane should reopen, after `delayMs`. */
  ended(
    lane: number,
    ending: Ending,
    broken: boolean,
    delayMs: number,
    signal: AbortSignal,
  ): Promise<boolean>;
}

export interface CarrierPlan {
  pool: WorkerPool;
  worker: string;
  lanes: number;
  session: boolean;
  /** Holds back the highest-index lane until `promote()` so upload readiness polling keeps an open HTTP/1.1 slot. */
  deferredLast?: boolean;
  /** Builds a (re)opening's command with credentials read afresh, or null once they ended. */
  open(lane: number, epoch: number): LaneCommand | SessionCommand | null;
}

interface Lane {
  index: number;
  worker: Worker;
  opened: boolean;
  parked: PromiseWithResolvers<void> | null;
  delivered: boolean;
  /** It delivered since the carrier opened, so a redial that does not open lost it rather than failing its path. */
  proven: boolean;
  /** Download bytes of the current epoch passed on to the host. */
  counted: number;
  /** Bytes reported while the final flush awaits this lane's answer, which counts them itself. Null when none awaits. */
  held: number | null;
  /** Handlers of the count answers asked for, in the order the worker answers them. */
  asked: ((answer: Flushed) => void)[];
  /** The lane answered the final flush, so what it counts later lies past the boundary. */
  cut: boolean;
  /** The epoch's edge totals the lane reported that not every lane has passed yet; null before its first. */
  edges: Edges | null;
  /** A session's WebTransport dial is out, so ending the worker now abandons it, which Chrome counts as a failure. */
  dialing: boolean;
  stopped: PromiseWithResolvers<boolean>;
}

export class Carrier {
  readonly #plan: CarrierPlan;
  readonly #host: CarrierHost;
  readonly #lanes: Lane[] = [];
  /** No lane reopens once the carrier is stopping or released. */
  readonly #done = new AbortController();
  #released = false;
  #retiring: Promise<void> | null = null;
  #epoch = 0;
  /** Page ms the measured window opened at, from which every lane takes its edge totals. */
  #opened: number | null = null;

  constructor(plan: CarrierPlan, host: CarrierHost) {
    this.#plan = plan;
    this.#host = host;
    try {
      this.#start(plan);
    } catch (error) {
      void this.release();
      throw error;
    }
  }

  #start(plan: CarrierPlan): void {
    const stagger =
      plan.lanes > 1 ? Math.min(STAGGER_MS, Math.floor(SPREAD_MS / (plan.lanes - 1))) : 0;
    for (let index = 0; index < plan.lanes; index++) {
      const lane: Lane = {
        index,
        worker: plan.pool.take(plan.worker),
        opened: false,
        parked: null,
        delivered: false,
        proven: false,
        counted: 0,
        held: null,
        asked: [],
        cut: false,
        edges: null,
        dialing: false,
        stopped: Promise.withResolvers(),
      };
      lane.worker.onmessage = ({ data }: MessageEvent<LaneReport | SessionReport>) =>
        this.#report(lane, data);
      // Our workers report every ending they can, so an error event means one cannot run at all.
      lane.worker.onerror = ({ message }) => {
        // A worker that cannot run cannot acknowledge a stop either.
        lane.parked?.resolve();
        lane.stopped.resolve(false);
        void this.#ended(lane, {
          reason: "connection-lost",
          retry: false,
          detail: `worker failed: ${message}`,
        });
      };
      this.#lanes.push(lane);
      const defer = plan.deferredLast && plan.lanes > 1 && index === plan.lanes - 1;
      if (defer) continue;
      if (index) void delay(index * stagger, this.#done.signal).then(() => this.#open(lane));
      else {
        this.#open(lane);
        if (this.#done.signal.aborted) return;
      }
    }
  }

  /** Opens a deferred yieldable lane once readiness completes. */
  promote(): void {
    if (this.#done.signal.aborted || !this.#plan.deferredLast || this.#lanes.length <= 1) return;
    const last = this.#lanes.at(-1)!;
    if (!last.opened && !last.parked) this.#open(last);
  }

  /** Parks the highest-index lane to free its HTTP/1.1 connection slot for control/checkpoints without disturbing the stage. */
  async parkLast(): Promise<void> {
    if (this.#plan.session || this.#done.signal.aborted || this.#lanes.length <= 1) return;
    const last = this.#lanes.at(-1)!;
    if (last.parked) return last.parked.promise;
    last.parked = Promise.withResolvers();
    if (last.opened) {
      last.worker.postMessage({ type: "park" } satisfies LaneCommand);
      await this.#wait(last.parked, CLOSE_GRACE_MS);
    } else last.parked.resolve();
    this.#flushEdges();
  }

  get ready(): boolean {
    return this.#lanes.every((lane) => lane.delivered || lane.parked);
  }

  /** Download bodies requested from now on end by epoch ms `until`. */
  ends(until: number): void {
    if (this.#plan.session) return;
    for (const { worker } of this.#lanes) worker.postMessage({ type: "until", until });
  }

  /** Starts a new epoch at page time `at`: download bytes counted before it no longer count. */
  measure(at: number): void {
    this.#epoch++;
    this.#opened = at;
    for (const lane of this.#lanes) {
      lane.counted = 0;
      lane.edges = null;
      this.#measure(lane);
    }
  }

  #measure(lane: Lane): void {
    if (this.#opened !== null)
      lane.worker.postMessage({
        type: "measure",
        epoch: this.#epoch,
        at: performance.timeOrigin + this.#opened,
      });
  }

  /** The epoch's download bytes every lane counted by `at`, or null when one does not answer in time or no longer keeps a
   *  reading from then. */
  async countAt(at: number): Promise<number | null> {
    if (this.#done.signal.aborted) return null;
    let total = 0;
    let kept = true;
    const asked = performance.timeOrigin + at;
    const answered = await this.#ask(at, (_, answer) => {
      total += answer.total;
      // Past its readings a lane answers its earliest one, at that reading's own time.
      kept &&= Math.abs(answer.at - asked) < 1;
    });
    return answered && kept ? total : null;
  }

  /** Collects every lane's download count at `cutoff` and resolves with the latest time they stand at, so a rate never overstates. */
  async flush(cutoff: number): Promise<number | null> {
    let latest: number | null = null;
    const standsAt = (at: number) => (latest = Math.max(latest ?? Number.NEGATIVE_INFINITY, at));
    for (const lane of this.#lanes) lane.held = 0;
    await this.#ask(cutoff, (lane, { total, at }) => {
      // Past FLUSH_MS the lane's count is settled without its answer; it counts nothing more either way.
      lane.cut = true;
      if (lane.held === null) return;
      lane.held = null;
      if (total > lane.counted) this.#count(lane, total - lane.counted);
      standsAt(fromEpoch(at));
    });
    for (const lane of this.#lanes) {
      if (lane.held === null) continue;
      if (lane.held) this.#count(lane, lane.held);
      lane.held = null;
      standsAt(performance.now());
    }
    return latest;
  }

  /** Asks every lane for its count at page time `at`; true once all answered within FLUSH_MS. */
  async #ask(at: number, answer: (lane: Lane, flushed: Flushed) => void): Promise<boolean> {
    let left = this.#lanes.length;
    if (!left || this.#done.signal.aborted) return false;
    const done = Promise.withResolvers<void>();
    const command = { type: "flush", at: performance.timeOrigin + at };
    for (const lane of this.#lanes) {
      lane.asked.push((flushed) => {
        answer(lane, flushed);
        if (!--left) done.resolve();
      });
      lane.worker.postMessage(command);
    }
    await this.#wait(done, FLUSH_MS);
    return left === 0;
  }

  async #wait(done: PromiseWithResolvers<void>, ms: number): Promise<void> {
    if (this.#done.signal.aborted) return done.resolve();
    const finish = () => done.resolve();
    const cancel = pageClock.after(ms, finish);
    this.#done.signal.addEventListener("abort", finish);
    await done.promise;
    cancel();
    this.#done.signal.removeEventListener("abort", finish);
  }

  /** A session finalizes, and download lanes let their bodies end, each stopping in its worker within its grace. */
  stop(): Promise<void> {
    return (this.#retiring ??= this.#retire());
  }

  release(): Promise<void> {
    this.#released = true;
    return this.stop();
  }

  async #retire(): Promise<void> {
    this.#done.abort();
    const lanes = this.#lanes.splice(0);
    for (const { worker } of lanes) worker.postMessage({ type: "stop" });
    const waiting = new Set(lanes);
    const terminate = () => {
      for (const lane of waiting) lane.stopped.resolve(false);
    };
    let cancel = this.#plan.session
      ? pageClock.after(STOP_GRACE_MS, terminate)
      : pageClock.after(DRAIN_MS, () => {
          // A fetch lane still waiting for its body is cut, which it acknowledges at once.
          for (const { worker } of waiting) worker.postMessage({ type: "stop" });
          cancel = pageClock.after(CLOSE_GRACE_MS, terminate);
        });
    await Promise.all(
      lanes.map(async (lane) => {
        const stopped = await lane.stopped.promise;
        waiting.delete(lane);
        const { worker } = lane;
        worker.onmessage = worker.onerror = null;
        if (stopped) return this.#plan.pool.give(this.#plan.worker, worker);
        if (lane.dialing) handshakes.failed();
        worker.terminate();
      }),
    );
    cancel();
    this.#released = true;
  }

  #open(lane: Lane): void {
    if (this.#done.signal.aborted || lane.parked) return;
    const command = this.#plan.open(lane.index, this.#epoch);
    if (!command) return void this.release();
    lane.opened = true;
    lane.dialing = this.#plan.session;
    lane.worker.postMessage(command);
    // A lane opened in the window takes its edges from the window's opening.
    this.#measure(lane);
  }

  #report(lane: Lane, report: LaneReport | SessionReport): void {
    if (report.type === "stopped") return lane.stopped.resolve(true);
    if (report.type === "parked") return lane.parked?.resolve();
    if (report.type === "handshake") {
      lane.dialing = false;
      return void (report.opened || handshakes.failed());
    }
    if (this.#released) return;
    switch (report.type) {
      case "bytes":
        this.#delivered(lane);
        if (report.epoch !== this.#epoch || lane.cut) return;
        if (lane.held === null) this.#count(lane, report.bytes);
        else lane.held += report.bytes;
        if (report.edges) this.#edges(lane, report.edges);
        return;
      case "posted":
        this.#delivered(lane);
        return this.#host.posted(lane.index, report.bytes, report.elapsedMs);
      case "record":
        this.#delivered(lane);
        return this.#host.record(report.record);
      case "flushed":
        return lane.asked.shift()?.(report);
      case "ended":
        if (lane.parked) return;
        return void this.#ended(lane, report.ending);
      case "broken":
        if (lane.parked) return;
        return void this.#ended(lane, lost(report.detail), true);
    }
  }

  /** Passes on each edge once every active lane reported its total there; parked lanes contribute their frozen total. */
  #edges(lane: Lane, edges: Edges): void {
    if (lane.edges) lane.edges.totals.push(...edges.totals);
    else lane.edges = edges;
    this.#flushEdges();
  }

  #flushEdges(): void {
    const lanes = this.#lanes;
    let from = Infinity;
    let end = Infinity;
    for (const { parked, edges } of lanes) {
      if (parked) continue;
      if (!edges?.totals.length) return;
      from = Math.min(from, edges.first);
      end = Math.min(end, edges.first + edges.totals.length);
    }
    for (let index = from; index < end; index++) {
      let total = 0;
      for (const each of lanes) {
        if (each.edges && each.edges.first === index && each.edges.totals.length > 0) {
          total += each.edges.totals.shift()!;
          each.edges.first++;
        } else if (each.parked) {
          total += each.counted;
        }
      }
      this.#host.edge(index, this.#opened! + index * EDGE_MS, total);
    }
  }

  #count(lane: Lane, bytes: number): void {
    lane.counted += bytes;
    this.#host.bytes(bytes);
  }

  #delivered(lane: Lane): void {
    // A session that delivers has opened, whether or not its report came first.
    lane.dialing = false;
    if (lane.delivered) return;
    lane.delivered = lane.proven = true;
    this.#host.delivered();
  }

  async #ended(lane: Lane, ending: Ending, broken = false): Promise<void> {
    lane.delivered = false;
    if (this.#done.signal.aborted) return;
    if (lane.proven && ending.reason === "path-failed" && ending.retry)
      ending = { ...ending, reason: "connection-lost" };
    if (await this.#host.ended(lane.index, ending, broken, restartMs(ending), this.#done.signal))
      this.#open(lane);
  }
}

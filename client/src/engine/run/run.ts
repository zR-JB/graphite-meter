// One run: a stage schedule over one to four servers (docs/MEASUREMENTS.md), reduced to a result.
import { safeDetail } from "../../protocol/documents";
import type { FailureReason } from "../../protocol/reasons";
import {
  Aggregate,
  INTERVAL_LIMIT,
  MIN_EVIDENCE_MS,
  type Boundary,
  type ComponentWindow,
} from "../measure/aggregate";
import { LatencyBuckets, type LatencyBucket } from "../measure/buckets";
import { IdleWindow, ServerLatency, type LatencySummary } from "../measure/latency";
import { EDGE_MS, largestPost } from "../lanes/bytes";
import { LiveRates, type SpeedChange } from "../measure/live";
import { combinedModel, type WireModel, type WirePath } from "../measure/overhead";
import { latencyMayFinish, minCoverage, transferMayFinish } from "../measure/stability";
import { protocolFromNextHop } from "../net/paths";
import { BROWSER_POOL, isMultiplexed } from "../net/streams";
import {
  CADENCE_MS,
  causes,
  MAX_SELECTED,
  SELECTION_REFUSED,
  isNetworkFailure,
  SignInRequired,
  StageFailure,
  type Checkpoint,
  type Direction,
  type OpenStage,
  type PreparedServer,
  type Role,
  type ServerIdentity,
  type Stall,
  type StageEvents,
  type StageLanes,
  type StageResources,
  type TestConfig,
} from "../types";
import { abortable, pageClock, RunClock, type Clock } from "./clock";
import {
  failureScope,
  failureSentence,
  graded,
  shortSentence,
  lanes,
  perStage,
  stageStatus,
  type EarlyFinishDiagnostic,
  type MultiServerResult,
  type RunResult,
  type ServerFailure,
  type ServerMeasurementSummary,
  type StagePlans,
  type StageResults,
  type StageStatus,
} from "./result";
import {
  activities,
  changeable,
  planned,
  STAGES,
  type Activity,
  type Stage,
  type TransferStage,
} from "./schedule";

const CHROMIUM = typeof navigator !== "undefined" && /Chrom(?:e|ium)\//i.test(navigator.userAgent);
const DEVICE_MEMORY = (globalThis.navigator as { deviceMemory?: number } | undefined)?.deviceMemory;
const DOWNLOAD_BUDGET = BROWSER_POOL * 128 * 1024 ** 2;
const TICK_MS = 60;
const STABILITY_CADENCE_MS = 100;
const PROGRESS_CADENCE_MS = 250;
const SUMMARY_CADENCE_MS = 1_000;
/** A direction that moved nothing for this long is quiet; a server that moved within it is moving. */
const QUIET_MS = 500;
/** The starting rate needs at least this much receiver time. */
const RAMP_MS = 100;
/** A direction silent this long leaves, if another server moves it meanwhile. */
const SILENCE_MS = 1_500;
/** Upload receiver observations can lag behind other servers on the same saturated uplink. */
const UPLOAD_SILENCE_MS = 4_000;
/** A receiver that sends no record at all is given longer, as its feed may lag. */
const RECEIVER_SILENCE_MS = 6_000;
/** The one redial after a stall: its HTTP proof and its establishment, 3 s each, and their margins. */
const LATENCY_RECOVERY_MS = 7_300;
/** The server forgets an unused upload id after 2 minutes, so a stage starting later mints its own. */
const UPLOAD_ID_FRESH_MS = 90_000;
const UPLOADS: readonly Stage[] = ["upload", "bidirectional"];

/** The test settings a run follows, with the warmup already adapted to the measured RTT. */
export type RunPlan = Pick<
  TestConfig,
  "stages" | "duration" | "loadedLatency" | "pingCadence" | "loadedPingCadence" | "adaptive"
>;
type LiveChange = Pick<RunPlan, "stages" | "duration" | "adaptive">;

export interface StartFailure {
  server: ServerIdentity;
  scope: Role;
  reason: FailureReason;
  message: string;
}

export interface RunOptions {
  servers: PreparedServer[];
  /** The server whose idle latency the run reports; the first when it is not among them. */
  focus: string;
  /** Paths unavailable when the run starts. */
  failures: StartFailure[];
  plan: RunPlan;
  open: OpenStage;
  /** Mints an upload id, so that no upload stage's start waits for one. */
  mint(server: PreparedServer, signal: AbortSignal): Promise<string>;
  /** Lanes per server for a stage; throws when servers sharing an origin cannot all get theirs. */
  streams(servers: readonly PreparedServer[], activity: Activity): Map<string, StageLanes>;
  clock?: Clock;
}

export type Phase = "connecting" | "warmup" | Stage;

/** A transfer stage's presented rates at one sampling tick; results never read them. */
export interface LiveSample {
  t: number;
  stage: TransferStage;
  /** Samples with different ids are separate lines. */
  continuityId: number;
  /** Unique measured bytes of the whole run so far. */
  bytes: number;
  /** Null when the stage does not move the direction, or before its first bytes; 0 while stalled. */
  down: number | null;
  up: number | null;
  /** The upload rate bridged by lane completions while a receiver pauses; null when nothing needed bridging. */
  bridgedUp: number | null;
  stalled: boolean;
  /** Active ms since any server moved, once stalled for at least half a second. */
  quietMs: number | null;
  /** From the stage's warmup: a live rate no result counts, never part of the series. */
  warmup: boolean;
}

export type RunEvent =
  /** The shown segment and its stage: the first stage prepares as `connecting`, a later one shows at once; `t` is its start. */
  | {
      type: "phase";
      phase: Phase;
      stage: Stage;
      t: number;
      step: "preparing" | "running" | "finalizing";
    }
  /** The shown segment's position, at least every 250 ms while it runs, and once more as its stage finalizes. */
  | { type: "progress"; elapsedMs: number; budgetMs: number }
  | { type: "live"; sample: LiveSample }
  | { type: "latency"; serverId: string; bucket: LatencyBucket }
  /** The latency warmup's newest replies as one median; nothing counts them. */
  | { type: "warmupReply"; serverId: string; rttMs: number }
  | { type: "summary"; serverId: string; stage: Stage; summary: LatencySummary | null }
  | { type: "failure"; failure: ServerFailure; start: boolean }
  /** The run as a whole stalled (every server recovering or quiet), or recovered. */
  | { type: "stall"; stall: Stall | null }
  | {
      type: "stageEnd";
      stage: Stage;
      result: StageResults & Pick<RunResult, "stages" | "multiServer" | "outcome">;
    }
  /** The run ended with what it measured, which may be nothing: History keeps any run whose timeline began. */
  | { type: "complete"; result: RunResult; plans: StagePlans }
  | { type: "aborted"; t: number };

interface Participant {
  id: string;
  prepared: PreparedServer;
  uploadMethod?: ServerMeasurementSummary["throughput"]["uploadMethod"];
  latency: ServerLatency;
  buckets: LatencyBuckets;
  /** Out of the run; a sole server is reinstated at each new stage. */
  removed: boolean;
  /** Whether its one replacement upload id is spent. */
  rotated: boolean;
  /** Probe adjacency for jitter; a reconnect breaks it. */
  continuity: number;
  changes: Partial<Record<TransferStage, Partial<Record<Direction, SpeedChange[]>>>>;
  /** Upload ids minted at the start, each for its upload stage. */
  uploadIds: Partial<Record<Stage, Promise<string | null>>>;
}

/** A server in one stage. Times are active ms. */
class Seat {
  resources!: StageResources;
  down = 0;
  warmupBytes = 0;
  flushing = false;
  readonly edges = new Map<number, number>();
  lastEdge = 0;
  up: Checkpoint | null = null;
  progressAt = { down: 0, up: 0 };
  heardAt = 0;
  grewNanos = 0;
  recovery: { abort: AbortController; stall: Stall } | null = null;
  latencyStall: { at: number; detail: string } | null = null;
  idle: IdleWindow | undefined;
  summaryAt = -Infinity;
  first: Checkpoint | null = null;

  constructor(readonly server: Participant) {}

  get shown(): number {
    return this.warmupBytes + this.down;
  }

  hear(checkpoint: Checkpoint, at: number): void {
    const last = this.up;
    const fresh = !last || last.id !== checkpoint.id;
    if (fresh) this.first = checkpoint;
    if (fresh || checkpoint.nanos > last.nanos) this.heardAt = at;
    if (fresh || checkpoint.bytes > last.bytes) {
      this.progressAt.up = at;
      this.grewNanos = checkpoint.nanos;
    }
    this.up = checkpoint;
  }
}

class StageRun {
  phase: "preparing" | "warmup" | "measuring" | "finalizing" | "settled" = "preparing";
  readonly abort = new AbortController();
  seats: Seat[] = [];
  closedAt = 0;
  early: "possible" | "confirmed" | "excluded" = "possible";
  evaluatedAt = -Infinity;
  beganAt = 0;
  measured = false;
  readonly live = new LiveRates();
  stalled = false;
  sampledAt = -Infinity;
  progressAt = -Infinity;
  sealedAt = Infinity;
  nextEdge = 1;
  awaitingEdge = false;
  cut = false;
  readonly maxBodyBytes: Record<Direction, number>;
  readonly cadence: RunPlan["pingCadence"];

  constructor(
    readonly activity: Activity,
    public start: number,
    readonly streams: Map<string, StageLanes>,
    servers: PreparedServer[],
    plan: RunPlan,
  ) {
    this.cadence = activity.stage === "latency" ? plan.pingCadence : plan.loadedPingCadence;
    let downloading = 0;
    let posting = 0;
    for (const { server, throughput } of servers) {
      if (throughput.target.transport !== "fetch-stream") continue;
      const lanes = streams.get(server.id)?.streams;
      if (!lanes) continue;
      posting += lanes.up;
      if (!isMultiplexed(throughput.fetch.protocol)) downloading += lanes.down;
    }
    this.maxBodyBytes = {
      down: downloading ? Math.floor(DOWNLOAD_BUDGET / downloading) : 0,
      up: largestPost(posting, DEVICE_MEMORY),
    };
  }

  /** Page time to timeline time for the segment now showing. */
  position(at: number): number {
    return this.start + Math.max(0, at - this.beganAt);
  }

  get ids(): string[] {
    return this.seats.map(({ server }) => server.id);
  }

  resetLive(at: number): void {
    this.live.reset(new Map(this.seats.map((seat) => [seat.server.id, seat.shown])), at);
  }

  release(): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    for (const seat of this.seats) {
      seat.recovery?.abort.abort();
      if (this.phase !== "settled") seat.resources.discard();
    }
  }
}

const quiet = (stage: StageRun, seat: Seat, at: number) =>
  stage.phase === "measuring" &&
  stage.activity.transfer.length > 0 &&
  stage.activity.transfer.every((dir) => at - seat.progressAt[dir] >= QUIET_MS);

/** Uploads with continuing observations count silence on the receiver's clock. */
const silent = (seat: Seat, dir: Direction, at: number) =>
  dir === "down"
    ? at - seat.progressAt.down >= SILENCE_MS
    : ((seat.up?.nanos ?? 0) - seat.grewNanos) / 1e6 >= UPLOAD_SILENCE_MS ||
      at - seat.heardAt >= RECEIVER_SILENCE_MS;

/** A reported stall counts once its direction's evidence is quiet on the run clock too. */
function recovering(stage: StageRun, seat: Seat, at: number): boolean {
  if (stage.activity.stage === "latency") return !!seat.latencyStall;
  const dir = seat.recovery?.stall.direction ?? stage.activity.transfer[0]!;
  return !!seat.recovery && at - seat.progressAt[dir] >= QUIET_MS;
}

/** The server did not answer, which a withdrawn sign-in also looks like. */
const unreached = (reason: FailureReason) =>
  reason === "connection-lost" || reason === "timeout" || reason === "path-failed";

/** A reported failure names itself; offline or a network failure is a lost connection, and a lapse is never busy. */
function classify(cause: unknown, fallback: FailureReason): FailureReason {
  const chain = [...causes(cause)];
  const known = chain.find((error) => error instanceof StageFailure);
  if (known) return known.reason;
  if (navigator.onLine === false || isNetworkFailure(cause)) return "connection-lost";
  return fallback;
}

export class Run {
  readonly #servers: Participant[];
  readonly #source: Participant;
  readonly #options: Pick<RunOptions, "open" | "mint" | "streams" | "failures">;
  readonly #lifetime = new AbortController();
  readonly #stopped = new AbortController();
  readonly #page: Clock;
  #clock!: RunClock;
  #handlers = new Set<(event: RunEvent) => void>();
  #state: "created" | "running" | "done" = "created";
  #plan: RunPlan;
  #elapsed = 0;
  #timer: (() => void) | null = null;
  /** The stage being prepared, measured or finalized; the last settled one between stages. */
  #stage: StageRun | null = null;
  #plans: Partial<StagePlans> = {};
  #measuredAnyStage = false;
  #results: StageResults = { latency: null, download: null, upload: null, bidirectional: null };
  #finishing = false;
  #aggregate = new Aggregate();
  #failures: ServerFailure[] = [];
  #continuity = 0;

  /** Throws when the plan has no stage or its servers cannot share their connections. */
  constructor({ servers, focus, clock, plan, ...options }: RunOptions) {
    if (
      !servers.length ||
      servers.length > MAX_SELECTED ||
      new Set(servers.map(({ server }) => server.id)).size < servers.length
    )
      throw new Error(SELECTION_REFUSED);
    this.#servers = servers.map((prepared) => {
      const id = prepared.server.id;
      return {
        id,
        prepared,
        latency: new ServerLatency(),
        buckets: new LatencyBuckets((bucket, warmup) => {
          if (!warmup) return this.#emit({ type: "latency", serverId: id, bucket });
          if (bucket.medianRttMs !== null)
            this.#emit({ type: "warmupReply", serverId: id, rttMs: bucket.medianRttMs });
        }),
        removed: false,
        rotated: false,
        continuity: 0,
        uploadIds: {},
        changes: {},
      };
    });
    this.#source = this.#servers.find((server) => server.id === focus) ?? this.#servers[0]!;
    this.#options = options;
    this.#page = clock ?? pageClock;
    this.#validate(plan, this.#servers);
    this.#plan = plan;
  }

  get plan(): RunPlan {
    return this.#plan;
  }

  on(handler: (event: RunEvent) => void): () => void {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  start(): void {
    if (this.#state !== "created") return;
    this.#state = "running";
    this.#clock = new RunClock(this.#page);
    const stages = activities(this.#plan);
    const first = stages[0]!;
    this.#emit({
      type: "phase",
      phase: "connecting",
      stage: first.stage,
      t: 0,
      step: "preparing",
    });
    const charged = (stages.find(({ transfer }) => transfer.length) ?? first).stage;
    for (const { server, scope, reason, message } of this.#options.failures) {
      if (this.#state !== "running") return;
      const stage = scope === "latency" && planned(this.#plan, "latency") ? "latency" : charged;
      const failure = this.#record(server, scope, reason, message, stage, { start: true });
      if (failure) this.#emit({ type: "failure", failure, start: true });
    }
    // A handler may have stopped the run.
    if (this.#state !== "running") return;
    for (const server of this.#servers)
      for (const stage of UPLOADS)
        if (planned(this.#plan, stage))
          server.uploadIds[stage] = this.#options
            .mint(server.prepared, this.#lifetime.signal)
            .catch(() => null);
    void this.#prepare(activities(this.#plan)[0]!);
  }

  /** The user's stop: a stage whose window closed settles first, ending the run if it was last; `abort` ends at once. */
  stop(): void {
    const stage = this.#stage;
    if (this.#state === "running" && stage?.phase === "finalizing" && stage.measured)
      this.#stopped.abort();
    else this.abort();
  }

  abort(): void {
    if (this.#state !== "running") return;
    this.#release({ type: "aborted", t: this.#elapsed });
  }

  /** Ends now with what was measured; the stage it ends in fails for `reason`, and the later ones read as not reached. */
  end(reason: FailureReason, message: string): void {
    if (this.#state !== "running") return;
    const stage = STAGES.find((each) => planned(this.#plan, each) && !this.#plans[each]);
    if (stage)
      for (const { prepared, latency } of this.#participants()) {
        if (stage === "latency") latency.fail(stage);
        this.#record(prepared.server, failureScope(stage), reason, message, stage);
      }
    this.#finish();
  }

  canChange(stage: Stage): boolean {
    return (
      this.#state !== "running" ||
      (!this.#finishing &&
        !this.#stopped.signal.aborted &&
        changeable(this.#stage?.activity.stage ?? null, stage))
    );
  }

  remainingMs(plan: RunPlan = this.#plan): number {
    if (this.#state === "done" || this.#finishing) return 0;
    const current = this.#stage;
    let ms = current ? this.#endsIn(current, plan) : 0;
    for (const name of STAGES)
      if (changeable(current?.activity.stage ?? null, name) && planned(plan, name))
        ms += plan.duration.warmupMs + plan.duration[`${name}Ms`];
    return ms;
  }

  /** Reshapes what has not run yet; throws (changing nothing) when the plan is impossible. */
  reconfigure(change: LiveChange): void {
    if (this.#state !== "running") return;
    const plan = { ...this.#plan, ...change };
    for (const stage of STAGES)
      if (planned(plan, stage) !== planned(this.#plan, stage) && !this.canChange(stage))
        throw new Error(`The ${stage} stage can no longer change`);
    this.#validate(plan, this.#participants());
    const stage = this.#stage;
    this.#plan = plan;
    if (!stage || this.#clock.held) return;
    stage.progressAt = -Infinity;
    for (const { resources } of stage.seats) resources.replanned();
    this.#evaluate(stage);
    this.#cancelTimer();
    this.#tick();
  }

  details(): MultiServerResult {
    const selection = new Map<string, ServerIdentity>();
    for (const { id, prepared } of this.#servers) selection.set(id, prepared.server);
    for (const { server } of this.#options.failures) selection.set(server.id, server);
    return {
      selection: [...selection.values()],
      participants: this.#participants().map(({ id }) => id),
      latencyFocus: this.#focus().id,
      servers: this.#servers.map((server) => this.#summary(server)),
      intervals: structuredClone(this.#aggregate.intervals),
      omittedIntervals: this.#aggregate.omittedIntervals,
      failures: [...this.#failures],
    };
  }

  /** Completes after the current stage; later stages do not run. */
  #finish(): void {
    this.#finishing = true;
    this.#cancelTimer();
    const stage = this.#stage;
    // A finalizing stage completes the run as it settles.
    if (!stage || stage.phase === "settled") this.#complete();
    else void this.#endStage(stage);
  }

  #emit(event: RunEvent): void {
    for (const handler of this.#handlers)
      try {
        handler(event);
      } catch (error) {
        reportError(error);
      }
  }

  #validate(plan: RunPlan, servers: readonly Participant[]): void {
    const stages = activities(plan);
    if (!stages.length) throw new Error("Turn on at least one test stage");
    const prepared = servers.map((server) => server.prepared);
    for (const activity of stages)
      if (activity.transfer.length) this.#options.streams(prepared, activity);
  }

  #participants(): Participant[] {
    return this.#servers.filter((server) => !server.removed);
  }

  #latencyParticipants(): Participant[] {
    return this.#participants().filter(
      (server) => server.prepared.latency && !server.latency.failed.has("latency"),
    );
  }

  /** The latency source, or once it left, the first remaining server that measured idle latency. */
  #focus(): Participant {
    const source = this.#source;
    const measured = (server: Participant) => !!server.latency.result();
    const candidates = this.#latencyParticipants();
    const preferred = candidates.includes(source) ? source : candidates[0];
    if (preferred && (!this.#plans.latency || measured(preferred))) return preferred;
    return candidates.find(measured) ?? this.#servers.find(measured) ?? preferred ?? source;
  }

  #current(stage: StageRun): boolean {
    return this.#state === "running" && this.#stage === stage;
  }

  #duration(stage: StageRun): number {
    return this.#plan.duration[`${stage.activity.stage}Ms`];
  }

  #endsIn(stage: StageRun, { duration }: RunPlan): number {
    if (stage.phase === "finalizing" || stage.phase === "settled") return 0;
    const windowMs = duration[`${stage.activity.stage}Ms`];
    const elapsed = this.#clock.held ? 0 : stage.position(this.#clock.read()) - stage.start;
    return stage.phase === "measuring"
      ? Math.max(0, windowMs - elapsed)
      : Math.max(0, duration.warmupMs - elapsed) + windowMs;
  }

  #cancelTimer(): void {
    this.#timer?.();
    this.#timer = null;
  }

  #tick(): void {
    const stage = this.#stage;
    if (!stage || !this.#current(stage) || this.#clock.held) return;
    const now = this.#clock.read();
    const budget = stage.phase === "warmup" ? this.#plan.duration.warmupMs : this.#duration(stage);
    const end = Math.max(this.#elapsed, stage.start + budget);
    this.#elapsed = Math.min(end, stage.position(now));
    this.#resumeAfterGap(stage);
    this.#expire(stage);
    if (!this.#current(stage) || this.#clock.held) return;
    for (const { buckets } of this.#servers) buckets.closeThrough(this.#elapsed);
    if (stage.activity.transfer.length && now - stage.sampledAt >= TICK_MS - 1)
      this.#sample(stage, now);
    if (!this.#current(stage) || this.#clock.held) return;
    if (stage.early === "confirmed" || this.#elapsed >= end) {
      if (stage.phase === "warmup") return this.#begin(stage, false);
      return void this.#endStage(stage);
    }
    if (now - stage.progressAt >= PROGRESS_CADENCE_MS) {
      stage.progressAt = now;
      this.#emit({ type: "progress", elapsedMs: this.#elapsed - stage.start, budgetMs: budget });
    }
    if (this.#timer || !this.#current(stage) || this.#clock.held) return;
    let ms = Math.min(TICK_MS, end - this.#elapsed);
    for (const { buckets } of this.#servers)
      if (buckets.nextEnd !== null) ms = Math.min(ms, buckets.nextEnd - this.#elapsed);
    this.#timer = this.#page.after(Math.max(1, ms), () => {
      this.#timer = null;
      this.#tick();
    });
  }

  #show(stage: StageRun, phase: Phase, step: "preparing" | "running" | "finalizing"): void {
    stage.progressAt = -Infinity;
    this.#emit({ type: "phase", phase, stage: stage.activity.stage, t: stage.start, step });
  }

  async #prepare(activity: Activity): Promise<void> {
    const first = !this.#stage;
    let streams: StageRun["streams"];
    // A sole server retries at each new stage.
    if (this.#servers.length === 1) this.#servers[0]!.removed = false;
    const preparedServers = this.#participants().map(({ prepared }) => prepared);
    try {
      streams = this.#options.streams(preparedServers, activity);
    } catch (cause) {
      const reason = classify(cause, "protocol-error");
      const message = cause instanceof Error ? cause.message : "Could not prepare the stage";
      // What earlier stages measured stays, as when every server leaves.
      return this.end(reason, message);
    }
    const stage = new StageRun(activity, this.#elapsed, streams, preparedServers, this.#plan);
    this.#stage = stage;
    if (activity.stage === "bidirectional")
      this.#results.bidirectional = { down: null, up: null, wire: null };
    this.#clock.hold();
    if (!first)
      this.#show(stage, this.#plan.duration.warmupMs ? "warmup" : activity.stage, "preparing");
    const preparing = () => this.#current(stage) && stage.phase === "preparing";
    if (!preparing()) return;
    const servers = this.#participants().filter(
      (server) => activity.stage !== "latency" || server.prepared.latency,
    );
    if (!servers.length) return this.#endStage(stage);
    const results = await Promise.allSettled(
      servers.map(async (server) => {
        if (preparing()) await this.#seat(stage, server).resources.prepare(stage.abort.signal);
      }),
    );
    for (const [index, result] of results.entries()) {
      if (!preparing()) return;
      if (result.status === "fulfilled") continue;
      const signIn = [...causes(result.reason)].find((error) => error instanceof SignInRequired);
      const error = signIn ?? result.reason;
      this.#remove(
        servers[index]!,
        signIn ? "sign-in-required" : classify(result.reason, "path-failed"),
        error instanceof Error ? error.message : "Could not prepare the stage",
      );
    }
    if (!preparing()) return;
    this.#begin(stage, this.#plan.duration.warmupMs > 0);
  }

  #seat(stage: StageRun, server: Participant): Seat {
    const { activity } = stage;
    // Wall time, as the server's: a page clock can stand still while the device sleeps.
    const fresh = this.#page.epoch() - this.#clock.startedAt < UPLOAD_ID_FRESH_MS;
    const uploadId = (fresh && server.uploadIds[activity.stage]) || Promise.resolve(null);
    delete server.uploadIds[activity.stage];
    // Resources report only after `open` returns them.
    const seat = new Seat(server);
    if (activity.stage === "latency" && this.#plan.adaptive) seat.idle = new IdleWindow();
    seat.resources = this.#options.open({
      server: server.prepared,
      activity,
      ...(stage.streams.get(server.id) ?? { streams: { down: 0, up: 0 } }),
      maxBodyBytes: stage.maxBodyBytes,
      cadence: stage.cadence,
      events: this.#events(stage, seat),
      now: () => this.#clock.runMs(),
      endsIn: () => this.#endsIn(stage, this.#plan),
      uploadId,
    });
    stage.seats.push(seat);
    return seat;
  }

  #begin(stage: StageRun, warmup: boolean): void {
    const { activity } = stage;
    const first = stage.phase === "preparing";
    const phase = warmup ? "warmup" : "measuring";
    const ready = () => this.#current(stage) && stage.phase === phase;
    this.#clock.hold();
    stage.phase = phase;
    stage.start = this.#elapsed;
    this.#show(stage, warmup ? "warmup" : activity.stage, "running");
    if (!ready()) return;
    const at = (stage.beganAt = this.#clock.resume());
    if (first && activity.transfer.length) stage.resetLive(at);
    if (!warmup) {
      this.#measuredAnyStage = true;
      stage.measured = true;
      if (activity.stage !== "latency")
        this.#aggregate.begin(activity.stage, stage.ids, at - this.#clock.start);
    }
    const active = this.#clock.activeMs();
    for (const seat of stage.seats) {
      const { buckets } = seat.server;
      buckets.flush(this.#elapsed);
      if (!ready()) return;
      if (!warmup || activity.stage === "latency")
        buckets.reset(
          this.#elapsed,
          activity.stage,
          this.#continuity,
          CADENCE_MS[stage.cadence],
          warmup,
        );
      if (!warmup) {
        seat.progressAt = { down: active, up: active };
        seat.heardAt = active;
        seat.first = seat.up = null;
        seat.resources.measure(at);
        if (!ready()) return;
      }
      if (stage.seats.includes(seat)) seat.resources.replanned();
    }
    if (warmup) return this.#tick();
    if (activity.transfer.includes("up")) {
      for (const seat of stage.seats) {
        void seat.resources.checkpoint(stage.abort.signal).then(
          (checkpoint) => {
            // A feed record heard while the answer was in flight is newer.
            if (checkpoint && !seat.up) this.#receiver(stage, seat, checkpoint);
          },
          () => {},
        );
      }
    }
    this.#boundary(stage);
    this.#tick();
  }

  /** The callbacks one server's resources make in one stage; inert once the stage closes or the server leaves. */
  #events(stage: StageRun, seat: Seat): StageEvents {
    const { server } = seat;
    const name = stage.activity.stage;
    const open = () => this.#current(stage) && stage.phase !== "settled";
    const live = () => open() && stage.seats.includes(seat);
    const measuring = () => stage.phase === "measuring" && live();
    // A leaving server's probe accounting still counts: its population reports what was lost.
    const counting = () => stage.measured && open();
    const sentInStage = (at: number) => at >= stage.beganAt && at <= stage.sealedAt;
    // Tearing down lanes that moved to the window's end cannot fail the stage; a server that stopped earlier can.
    const teardown = () =>
      stage.phase === "finalizing" &&
      (!stage.measured ||
        stage.activity.transfer.every((dir) => stage.closedAt - seat.progressAt[dir] < QUIET_MS));
    return {
      // A warmup's evidence moves the live rate alone, so the instrument answers before the window opens.
      warmupDownload: (bytes) => {
        if (stage.phase === "warmup" && live() && bytes > 0) seat.warmupBytes += bytes;
      },
      warmupReceiver: (checkpoint) => {
        if (stage.phase !== "warmup" || !live() || stage.stalled) return;
        stage.live.receiver(server.id, checkpoint, this.#clock.read());
        seat.hear(checkpoint, this.#clock.activeMs());
      },
      download: (bytes) => {
        const flushed = seat.flushing && live();
        if (!(measuring() || flushed) || !stage.activity.transfer.includes("down") || !(bytes > 0))
          return;
        seat.down += bytes;
        // Flushed bytes were counted before the window closed: no evidence that the server moves now.
        if (!flushed) seat.progressAt.down = this.#clock.activeMs();
        this.#aggregate.addDownload(name as TransferStage, server.id, bytes);
      },
      // Edges up to the window's end arrive as the lanes answer the final flush.
      edge: (index, at, total) => {
        if (!stage.activity.transfer.includes("down") || !live() || at > stage.sealedAt) return;
        if (stage.phase === "measuring" || stage.phase === "finalizing")
          this.#edge(stage, seat, index, total);
      },
      receiver: (checkpoint) => {
        this.#receiver(stage, seat, checkpoint);
      },
      // A latency warmup's replies move the live round trip alone, as a transfer warmup's bytes move the live rate.
      warmupReplies: (rtts) => {
        if (name !== "latency" || stage.phase !== "warmup" || !live()) return;
        const t = stage.position(this.#clock.read());
        for (const rtt of rtts) server.buckets.observe(t, rtt, false);
      },
      probes: (outcomes) => {
        if (!stage.measured || !live()) return;
        const position = this.#clock.held ? this.#elapsed : stage.position(this.#clock.read());
        for (const outcome of outcomes) {
          // Network timing excludes worker delays. Only the send timestamp identifies the population.
          if (!sentInStage(outcome.sentAt)) continue;
          const shown =
            outcome.inWindow && outcome.observedAt > stage.sealedAt
              ? { ...outcome, inWindow: false }
              : outcome;
          const t = Math.min(position, stage.position(shown.observedAt));
          server.latency.stages[name].observe(shown, server.continuity);
          seat.idle?.observe(t, shown);
          if (shown.inWindow) server.buckets.observe(t, shown.rttMs, shown.timedOut);
        }
        const now = this.#clock.read();
        if (now - seat.summaryAt >= SUMMARY_CADENCE_MS) {
          seat.summaryAt = now;
          this.#emit({
            type: "summary",
            serverId: server.id,
            stage: name,
            summary: server.latency.summary(name),
          });
        }
        if (
          name === "latency" &&
          now - stage.evaluatedAt >= STABILITY_CADENCE_MS &&
          this.#evaluate(stage)
        )
          this.#tick();
      },
      probesInterrupted: (sentAt, reason) => {
        if (counting())
          server.latency.stages[name].interrupt(sentAt.filter(sentInStage).length, reason);
      },
      probesIncomplete: () => {
        if (!counting() || (name === "latency" && !live())) return;
        if (stage.cut) return server.latency.stages[name].markIncomplete();
        const detail = "Latency observations were interrupted";
        if (name === "latency" && measuring()) this.#remove(server, "connection-lost", detail);
        else this.#failure(server, "latency", "connection-lost", detail);
      },
      stalled: (stall) => {
        if (!measuring()) return;
        if (!seat.recovery) {
          seat.recovery = { abort: new AbortController(), stall };
          stage.live.restart(server.id, seat.shown, this.#clock.read());
          this.#disturb(stage);
          this.#updateStalled();
          if (!measuring()) return;
        }
        // An unknown upload id grants one replacement receiver per server and run, even mid-recovery.
        if (stall.rotate && stall.direction === "up" && !server.rotated) {
          server.rotated = true;
          seat.resources.replaceUpload(seat.recovery.abort.signal).catch(() => {});
        }
      },
      resumed: () => {
        if (!live() || !seat.recovery) return;
        stage.live.restart(server.id, seat.shown, this.#clock.read());
        seat.recovery.abort.abort();
        seat.recovery = null;
        this.#updateStalled();
      },
      latencyStalled: (detail) => {
        if (!live() || server.latency.failed.has(name) || seat.latencyStall) return;
        server.continuity++;
        seat.latencyStall = { at: this.#clock.activeMs(), detail };
        this.#updateStalled();
      },
      latencyResumed: () => {
        if (!live()) return;
        seat.latencyStall = null;
        this.#updateStalled();
      },
      failed: (reason, message) => {
        if (live() && !teardown()) this.#remove(server, reason, message);
      },
      signInRequired: (role) => {
        if (!live() || teardown()) return;
        const message = `Sign in to ${server.prepared.server.name}`;
        // Loaded latency alone never removes a throughput participant.
        if (role === "throughput" || name === "latency")
          this.#remove(server, "sign-in-required", message);
        else this.#failure(server, "latency", "sign-in-required", message);
      },
      uploadMethod: (method) => {
        if (live())
          server.uploadMethod =
            server.uploadMethod && server.uploadMethod !== method ? "mixed" : method;
      },
      uploadHint: (lane, bytes, elapsedMs) => {
        if (live()) stage.live.hint(server.id, lane, bytes, elapsedMs, this.#clock.read());
      },
    };
  }

  #receiver(stage: StageRun, seat: Seat, checkpoint: Checkpoint): void {
    if (stage.phase !== "measuring" || !this.#current(stage) || !stage.seats.includes(seat)) return;
    this.#resumeAfterGap(stage);
    seat.hear(checkpoint, this.#clock.activeMs());
    if (!stage.stalled)
      this.#changed(
        stage,
        seat.server,
        "up",
        stage.live.receiver(seat.server.id, checkpoint, this.#clock.read()),
      );
    if (this.#boundary(stage)) this.#tick();
  }

  #snapshot(stage: StageRun, edgeAt?: number): Boundary {
    const boundary: Boundary = {
      atMs: edgeAt ?? this.#clock.runMs(),
      down: Object.create(null),
      up: Object.create(null),
    };
    for (const seat of stage.seats) {
      if (!stage.awaitingEdge)
        boundary.down[seat.server.id] = edgeAt === undefined ? seat.down : seat.lastEdge;
      boundary.up[seat.server.id] = seat.up;
    }
    return boundary;
  }

  /** Observes every participant's evidence now; true when that confirmed an early finish. */
  #boundary(stage: StageRun): boolean {
    if (stage.phase !== "measuring" || !stage.activity.transfer.length || !this.#current(stage))
      return false;
    if (this.#resumeAfterGap(stage)) return false;

    const interval = this.#aggregate.current?.id;
    const sample = this.#aggregate.observe(this.#snapshot(stage));
    // A replaced receiver or a regressed counter began a new interval.
    if (interval !== this.#aggregate.current?.id) this.#disturb(stage);
    return !!sample && this.#evaluate(stage);
  }

  #edge(stage: StageRun, seat: Seat, index: number, total: number): void {
    if (stage.phase === "measuring") this.#resumeAfterGap(stage);
    if (index < stage.nextEdge) return;
    seat.edges.set(index, total);
    const seats = stage.seats;
    while (seats.length && seats.every((seat) => seat.edges.has(stage.nextEdge))) {
      const bytes = new Map<string, number>();
      for (const seat of seats) {
        const total = seat.edges.get(stage.nextEdge)!;
        seat.edges.delete(stage.nextEdge);
        bytes.set(seat.server.id, total - seat.lastEdge);
        seat.lastEdge = total;
      }
      const at = stage.beganAt - this.#clock.start + stage.nextEdge * EDGE_MS;
      stage.nextEdge++;
      const start = this.#aggregate.current?.startMs ?? Infinity;
      if (stage.awaitingEdge && at >= start) {
        stage.awaitingEdge = false;
        stage.resetLive(this.#clock.read());
        this.#aggregate.observe(this.#snapshot(stage, at));
      }
      if (at - EDGE_MS >= start) this.#aggregate.edge(at - EDGE_MS, at, bytes);
    }
    if (this.#evaluate(stage)) this.#tick();
  }

  /** Keeps a speed change a server's live rate confirmed in the window, timed from the window's opening. */
  #changed(stage: StageRun, server: Participant, dir: Direction, change: SpeedChange | null): void {
    if (!change || stage.phase !== "measuring" || change.atMs < stage.beganAt) return;
    const own = (server.changes[stage.activity.stage as TransferStage] ??= {});
    const log = (own[dir] ??= []);
    if (log.push({ ...change, atMs: change.atMs - stage.beganAt }) > INTERVAL_LIMIT) log.shift();
  }

  #bytes(): number {
    let bytes = 0;
    for (const { id } of this.#servers) {
      const totals = this.#aggregate.totals(id);
      bytes += totals.down + totals.up;
    }
    return bytes;
  }

  /** The presentation cadence: download boundaries and live rates, which results never read. */
  #sample(stage: StageRun, now: number): void {
    stage.sampledAt = now;
    const { transfer } = stage.activity;
    if (transfer.includes("down")) this.#boundary(stage);
    if (stage.activity.stage === "latency" || !this.#current(stage)) return;
    const seats = stage.seats;
    if (!stage.stalled && !stage.awaitingEdge)
      for (const { server, shown } of seats)
        this.#changed(stage, server, "down", stage.live.download(server.id, shown, now));
    const rate = (dir: Direction) => {
      if (!transfer.includes(dir)) return null;
      if (stage.stalled) return 0;
      return (
        stage.live.rate(dir) ?? (stage.early === "excluded" ? null : this.#ramp(stage, dir, now))
      );
    };
    const uploadLanes = (id: string) =>
      this.#servers.find((server) => server.id === id)?.prepared.throughput.target.transport ===
      "fetch-stream"
        ? (stage.streams.get(id)?.streams.up ?? 0)
        : 1;
    let quietMs = 0;
    if (stage.stalled) {
      let last = 0;
      for (const seat of seats)
        for (const dir of transfer) last = Math.max(last, seat.progressAt[dir]);
      quietMs = this.#clock.activeMs() - last;
    }
    this.#emit({
      type: "live",
      sample: {
        t: this.#elapsed,
        stage: stage.activity.stage,
        continuityId: this.#continuity,
        bytes: this.#bytes(),
        down: rate("down"),
        up: rate("up"),
        bridgedUp:
          stage.stalled || !transfer.includes("up")
            ? null
            : stage.live.bridgedUpload(now, uploadLanes),
        stalled: stage.stalled,
        quietMs: quietMs >= QUIET_MS ? quietMs : null,
        warmup: stage.phase === "warmup",
      },
    });
  }

  /** A short initial average until the rolling estimator has enough evidence. */
  #ramp(stage: StageRun, dir: Direction, now: number): number | null {
    const warmup = stage.phase === "warmup";
    let sum = 0;
    for (const seat of stage.seats) {
      if (dir === "down") {
        const ms = now - stage.beganAt;
        if (ms >= RAMP_MS) sum += ((warmup ? seat.warmupBytes : seat.down) * 1000) / ms;
      } else if (seat.first && seat.up) {
        const ms = (seat.up.nanos - seat.first.nanos) / 1e6;
        if (ms >= RAMP_MS && seat.up.bytes > seat.first.bytes)
          sum += ((seat.up.bytes - seat.first.bytes) * 1000) / ms;
      }
    }
    return sum > 0 ? sum : null;
  }

  /** Silence and stall budgets count active time only, so a page gap is never a server's stall. */
  #expire(stage: StageRun): void {
    const at = this.#clock.activeMs();
    for (const seat of stage.seats) {
      if (seat.latencyStall && at - seat.latencyStall.at >= LATENCY_RECOVERY_MS)
        this.#failLatency(stage, seat, seat.latencyStall.detail);
      if (stage.phase !== "measuring") continue;
      if (stage.activity.transfer.some((dir) => at - seat.progressAt[dir] >= QUIET_MS))
        stage.early = "excluded";
      // Silence the others share is the link's: everyone stays, and the stage end judges who is still silent.
      const dir = stage.activity.transfer.find(
        (dir) =>
          silent(seat, dir, at) &&
          stage.seats.some((other) => other !== seat && at - other.progressAt[dir] < QUIET_MS),
      );
      if (dir) this.#leave(seat, dir);
    }
    this.#updateStalled();
  }

  /** The run is stalled while every participant is recovering or has moved nothing for a moment. */
  #updateStalled(): void {
    const stage = this.#stage;
    if (
      !stage ||
      !this.#current(stage) ||
      stage.phase === "finalizing" ||
      stage.phase === "settled"
    )
      return;
    const latency = stage.activity.stage === "latency";
    const at = this.#clock.activeMs();
    const seats = stage.seats;
    const stalled =
      seats.length > 0 &&
      seats.every((seat) => recovering(stage, seat, at) || quiet(stage, seat, at));
    if (stalled === stage.stalled) return;
    stage.stalled = stalled;
    this.#breakContinuity();
    if (!stalled) {
      stage.resetLive(this.#clock.read());
      return this.#emit({ type: "stall", stall: null });
    }
    stage.early = "excluded";
    const reported = seats.find((seat) => seat.recovery)?.recovery?.stall;
    this.#emit({
      type: "stall",
      stall:
        reported ??
        (latency
          ? { reason: "connection-lost", detail: "Latency interrupted" }
          : { reason: "timeout", detail: "" }),
    });
  }

  /** A population that stayed down too long fails; loaded latency alone never removes a throughput participant. */
  #failLatency(stage: StageRun, seat: Seat, detail: string): void {
    if (stage.activity.stage === "latency")
      return this.#remove(seat.server, "connection-lost", detail);
    seat.latencyStall = null;
    this.#failure(seat.server, "latency", "connection-lost", detail);
  }

  /** A server leaves with the failure it last reported, else as silent in `dir`. */
  #leave(seat: Seat, dir?: Direction): void {
    const stall = seat.recovery?.stall;
    const direction = stall?.direction ?? dir ?? this.#stage?.activity.transfer[0] ?? "down";
    this.#remove(
      seat.server,
      stall?.reason ?? "timeout",
      stall?.detail || `${direction} direction carried no data`,
      direction,
    );
  }

  #remove(
    server: Participant,
    reason: FailureReason,
    message: string,
    direction?: Direction,
  ): void {
    const stage = this.#stage;
    if (server.removed || !stage || !this.#current(stage)) return;
    const seat = stage.seats.find((seat) => seat.server === server);
    this.#disturb(stage);
    stage.seats = stage.seats.filter((each) => each !== seat);
    if (stage.activity.stage === "latency") {
      server.removed = reason === "server-stopped";
      this.#failure(server, "latency", reason, message);
      seat?.resources.discard(true);
      this.#updateStalled();
      if (!this.#participants().length) return this.#finish();
      if (!this.#latencyParticipants().length) void this.#endStage(stage);
      return;
    }
    server.removed = true;
    if (
      reason === "server-stopped" &&
      stage.measured &&
      stage.activity.loadedLatency &&
      server.prepared.latency
    )
      this.#failure(server, "latency", reason, message);
    if (seat) {
      seat.recovery?.abort.abort();
      seat.recovery = seat.latencyStall = null;
      // Failed-stage shutdown accounts for buffered probes before the worker goes.
      seat.resources.discard(true);
    }
    stage.live.drop(server.id);
    const failure = this.#failure(server, "throughput", reason, message, direction);
    if (failure && unreached(reason)) void this.#signedOut(server.prepared, failure);
    this.#updateStalled();
    const survivors = this.#participants();
    // A sole server that measured something and did not stop skips to its next stage; otherwise the run ends with what it has.
    if (!survivors.length)
      return this.#servers.length === 1 && this.#measuredAnyStage && reason !== "server-stopped"
        ? void this.#endStage(stage)
        : this.#finish();
    if (stage.phase === "measuring")
      this.#aggregate.dropout(
        survivors.map(({ id }) => id),
        this.#clock.runMs(),
      );
    this.#boundary(stage);
  }

  /** A withdrawn sign-in first shows as a broken or silent stream; once the check says it ended, the server's failure becomes a sign-in. */
  async #signedOut({ server, auth }: PreparedServer, failure: ServerFailure): Promise<void> {
    const ended = await auth.ended(this.#lifetime.signal).catch(() => false);
    if (!ended || this.#state !== "running") return;
    const revised: ServerFailure = { ...failure, reason: "sign-in-required" };
    revised.message = failureSentence(revised, server.name);
    this.#failures[this.#failures.indexOf(failure)] = revised;
    this.#emit({ type: "failure", failure: revised, start: false });
  }

  /** A page gap starts a new interval before any evidence after it applies; true when one did. */
  #resumeAfterGap(stage: StageRun): boolean {
    this.#clock.read();
    if (!this.#clock.takeGap()) return false;
    if (stage.phase === "warmup" || stage.phase === "measuring")
      for (const seat of stage.seats) seat.resources.replanned();
    if (stage.phase !== "measuring") return false;
    this.#disturb(stage);
    stage.resetLive(this.#clock.read());
    this.#breakContinuity();
    if (stage.activity.stage === "latency") return true;
    for (const seat of stage.seats) seat.up = null;
    stage.awaitingEdge = stage.activity.transfer.includes("down");
    this.#aggregate.begin(stage.activity.stage, stage.ids, this.#clock.runMs(), "evidence-resumed");
    return true;
  }

  /** A stall, dropout or gap restarts the steadiness window and rules out finishing this stage early. */
  #disturb(stage: StageRun): void {
    stage.early = "excluded";
    this.#aggregate.resetStability();
    for (const seat of stage.seats) seat.idle = undefined;
  }

  #breakContinuity(): void {
    for (const { buckets } of this.#servers) buckets.flush(this.#elapsed);
    this.#continuity++;
    for (const { buckets } of this.#servers) buckets.restart(this.#elapsed, this.#continuity);
  }

  /** A steady window starts at a tick, where lanes have not yet reported their latest bytes; their counts there replace it. */
  async #exactStart(stage: StageRun, start: Boundary): Promise<void> {
    const seats = stage.seats;
    const at = this.#clock.start + start.atMs;
    const counts = await Promise.all(seats.map((seat) => seat.resources.countAt(at)));
    if (!this.#current(stage)) return;
    const down: Record<string, number> = Object.create(null);
    seats.forEach((seat, index) => {
      const count = counts[index];
      if (count != null) down[seat.server.id] = count;
    });
    this.#aggregate.correct(start, down);
  }

  /** Scores the measured window; true when that confirmed an early finish and cut the timeline there. */
  #evaluate(stage: StageRun): boolean {
    if (stage.phase !== "measuring" || stage.early !== "possible" || !this.#plan.adaptive)
      return false;
    const durationMs = this.#duration(stage);
    const elapsedMs = this.#elapsed - stage.start;
    if (elapsedMs >= durationMs) return false;
    let confirmed: boolean;
    if (stage.activity.stage === "latency") {
      stage.evaluatedAt = this.#clock.read();
      const seats = stage.seats;
      confirmed =
        seats.length > 0 &&
        seats.every(
          (seat) =>
            !seat.latencyStall &&
            latencyMayFinish({
              intervalMs: CADENCE_MS[this.#plan.pingCadence],
              elapsedMs,
              durationMs,
              confidence: seat.idle!.confidence(),
            }),
        );
    } else {
      const before = this.#aggregate.stableStart;
      this.#aggregate.trackStable(this.#aggregate.confidence().score);
      const start = this.#aggregate.stableStart;
      if (start && start !== before && stage.activity.transfer.includes("down"))
        void this.#exactStart(stage, start);
      confirmed = transferMayFinish(this.#aggregate.steadyError, elapsedMs, durationMs);
    }
    if (confirmed) stage.early = "confirmed";
    return confirmed;
  }

  /** Summarizes the stage's early-finish state and trailing steadiness evidence once as it closes. */
  #earlyDiagnostic(stage: StageRun): EarlyFinishDiagnostic {
    if (!this.#plan.adaptive) return { state: "disabled" };
    const state =
      stage.early === "confirmed"
        ? "confirmed"
        : stage.early === "excluded"
          ? "excluded"
          : "not-met";
    if (!stage.measured) return { state };
    if (stage.activity.stage === "latency") {
      const scores = stage.seats.map((seat) => seat.idle?.confidence()).filter((c) => c != null);
      if (!scores.length) return { state };
      const least = scores.reduce((a, b) => (b.score < a.score ? b : a));
      return {
        state,
        samples: Math.min(...scores.map((c) => c.sampleCount)),
        confidence: Number(least.score.toFixed(4)),
      };
    }
    const steady = this.#aggregate.steadyError;
    const confidence = this.#aggregate.confidence();
    return {
      state,
      samples: steady.count,
      confidence: Number(confidence.score.toFixed(4)),
      relativeError: Number.isFinite(steady.relative) ? Number(steady.relative.toFixed(6)) : null,
    };
  }

  /** Each participant stops as soon as its own final evidence is known. */
  async #endStage(stage: StageRun): Promise<void> {
    if (stage.phase === "finalizing" || stage.phase === "settled") return;
    const preparing = stage.phase === "preparing";
    const warmup = stage.phase === "warmup";
    stage.phase = "finalizing";
    const name = stage.activity.stage;
    const durationMs = this.#duration(stage);
    const earlyFinish = this.#earlyDiagnostic(stage);
    const plan = { planned: true, durationMs, early: stage.early === "confirmed", earlyFinish };
    stage.closedAt = this.#clock.activeMs();
    stage.sealedAt = this.#clock.read();
    this.#clock.hold();
    this.#cancelTimer();
    if (!preparing) {
      const elapsedMs = this.#elapsed - stage.start;
      const budgetMs = plan.early ? elapsedMs : warmup ? this.#plan.duration.warmupMs : durationMs;
      this.#show(stage, warmup ? "warmup" : name, "finalizing");
      if (!this.#current(stage)) return;
      this.#emit({ type: "progress", elapsedMs: Math.min(elapsedMs, budgetMs), budgetMs });
      if (!this.#current(stage)) return;
    }
    const finishing: Promise<void>[] = [];
    const finish = ({ resources }: Seat) => {
      finishing.push(resources.finish().catch(() => resources.discard(true)));
    };
    if (!stage.measured) stage.release();
    else if (stage.activity.transfer.length) await this.#finalBoundary(stage, finish);
    else for (const seat of stage.seats) finish(seat);
    if (!this.#current(stage)) return;
    if (stage.measured)
      for (const seat of stage.seats)
        if (seat.latencyStall) this.#failLatency(stage, seat, seat.latencyStall.detail);
    await abortable(Promise.all(finishing), this.#stopped.signal).catch(() => {
      if (!this.#current(stage)) return;
      stage.cut = true;
      for (const seat of stage.seats) seat.resources.discard(true);
    });
    if (!this.#current(stage)) return;
    stage.phase = "settled";
    this.#plans[name] = plan;
    this.#settle(stage);
    stage.release();
    for (const { buckets } of this.#servers) buckets.flush(this.#elapsed);
    if (!this.#current(stage)) return;
    for (const { id, latency } of this.#servers) {
      const summary = latency.summary(name);
      this.#emit({ type: "summary", serverId: id, stage: name, summary });
      if (!this.#current(stage)) return;
    }
    if (stage.stalled) {
      this.#emit({ type: "stall", stall: null });
      if (!this.#current(stage)) return;
    }
    const result = graded({
      ...this.#results,
      stages: this.#statuses(),
      multiServer: this.details(),
    });
    this.#emit({ type: "stageEnd", stage: name, result });
    if (!this.#current(stage)) return;
    const next = activities(this.#plan).find(({ stage }) => changeable(name, stage));
    if (this.#finishing || !next) return this.#complete();
    if (this.#stopped.signal.aborted) return this.abort();
    void this.#prepare(next);
  }

  async #flush(stage: StageRun, seats: Seat[], boundary: Boundary): Promise<void> {
    const reads = await Promise.all(
      seats.map(async (seat) => {
        seat.flushing = true;
        const at = await seat.resources.flush(stage.sealedAt);
        if (at !== null) seat.flushing = false;
        return at ?? -Infinity;
      }),
    );
    const last = Math.max(...reads);
    boundary.atMs = Number.isFinite(last)
      ? Math.max(last, stage.sealedAt) - this.#clock.start
      : this.#clock.runMs();
    for (const seat of seats) {
      seat.flushing = false;
      boundary.down[seat.server.id] = seat.down;
    }
  }

  async #finalBoundary(stage: StageRun, finish: (seat: Seat) => void): Promise<void> {
    const { transfer } = stage.activity;
    const boundary = this.#snapshot(stage);
    const at = stage.closedAt;
    const seats = stage.seats;
    const flush = transfer.includes("down") ? this.#flush(stage, seats, boundary) : null;
    const answers = await Promise.all(
      seats.map(async (seat) => {
        const quiet = transfer.find((dir) => silent(seat, dir, at));
        const retrying = recovering(stage, seat, at);
        const [checkpoint] = await Promise.allSettled([
          transfer.includes("up") ? seat.resources.checkpoint(stage.abort.signal, true) : null,
          flush,
        ]);
        if (this.#current(stage) && stage.seats.includes(seat)) finish(seat);
        boundary.up[seat.server.id] = checkpoint.status === "fulfilled" ? checkpoint.value : null;
        return { seat, quiet, retrying, checkpoint };
      }),
    );
    if (!this.#current(stage)) return;
    this.#aggregate.observe(boundary, true);
    for (const { seat, quiet, retrying, checkpoint } of answers) {
      if (checkpoint.status === "rejected" && checkpoint.reason instanceof SignInRequired) {
        this.#remove(seat.server, "sign-in-required", checkpoint.reason.message);
        continue;
      }
      if (checkpoint.status === "fulfilled" && checkpoint.value)
        seat.hear(checkpoint.value, this.#clock.activeMs());
      const dir = quiet && silent(seat, quiet, at) ? quiet : undefined;
      if (dir || (retrying && recovering(stage, seat, at))) this.#leave(seat, dir);
    }
    this.#aggregate.dropout(stage.ids, this.#clock.runMs());
    this.#aggregate.close();
  }

  #failed(stage: Stage, serverId?: string): boolean {
    const scope = failureScope(stage);
    return this.#failures.some(
      (failure) =>
        failure.stage === stage &&
        failure.scope === scope &&
        (!serverId || failure.serverId === serverId),
    );
  }

  /** A stage's results and status are reduced once, the moment it ends. */
  #settle(stage: StageRun): void {
    const name = stage.activity.stage;
    const plan = this.#plans[name]!;
    this.#reduce(name, plan.early);
    const results = lanes(this.#results, name);
    const measured = results.every(Boolean);
    const short =
      measured &&
      name !== "latency" &&
      this.#aggregate.coveredMs(name) < plan.durationMs * minCoverage(plan.early);
    const incomplete = !measured && !this.#failed(name);
    const detail = short
      ? "Measured too little of the planned time"
      : "Too little measured evidence for a result";
    if (name === "latency" && incomplete && !stage.seats.length) {
      const { server } = this.#focus().prepared;
      this.#record(server, "latency", "insufficient-evidence", detail, name, {
        message: `Latency probes had no path to ${server.name}.`,
      });
    }
    for (const { server } of stage.seats) {
      let direction: Direction | undefined;
      if (name === "latency") {
        if (server.latency.result()) continue;
      } else {
        const missing = stage.activity.transfer.filter((dir, index) =>
          incomplete ? !results[index] : !this.#aggregate.serverResult(name, dir, server.id),
        );
        if (!short && !missing.length) continue;
        if (missing.length === 1) direction = missing[0];
      }
      this.#record(
        server.prepared.server,
        failureScope(name),
        "insufficient-evidence",
        detail,
        name,
        {
          message: short ? shortSentence(name, server.prepared.server.name) : undefined,
          direction,
        },
      );
    }
  }

  #statuses(
    evidence: Parameters<typeof lanes>[0] = this.#results,
    id?: string,
  ): Record<Stage, StageStatus> {
    return perStage((name) => {
      if (!this.#plans[name]?.planned) return "not-run";
      const own = lanes(evidence, name);
      const failed = this.#failed(name, id);
      return id && !failed && !own.some(Boolean) ? "not-run" : stageStatus(own, failed);
    });
  }

  #reduce(name: Stage, early: boolean): void {
    this.#results.latency = this.#focus().latency.result();
    if (name === "latency") return;
    const { down, up } = this.#aggregate.settle(name, early);
    if (name === "bidirectional") {
      const both = down && up && this.#wire([...(down.window.down ?? []), ...(up.window.up ?? [])]);
      this.#results.bidirectional = {
        down: down?.result ?? null,
        up: up?.result ?? null,
        wire: both || null,
      };
      return;
    }
    const lane = name === "download" ? down : up;
    const components = lane?.window[name === "download" ? "down" : "up"];
    this.#results[name] = lane && { ...lane.result, wire: this.#wire(components ?? []) };
  }

  /** The wire estimate of a window from each server's share on its own path; none when a share is too short or its path unknown. */
  #wire(components: readonly ComponentWindow[]): WireModel | null {
    const paths: { bytesPerSec: number; path: WirePath }[] = [];
    for (const component of components) {
      const throughput = this.#servers.find(({ id }) => id === component.serverId)?.prepared
        .throughput;
      if (!throughput || component.durationMs < MIN_EVIDENCE_MS) return null;
      const { target, browserProtocol, probe } = throughput;
      if (target.transport === "fetch-stream" && !browserProtocol) return null;
      paths.push({
        bytesPerSec: component.bytesPerSec,
        path: {
          direction: component.clock === "receiver" ? "up" : "down",
          chromium: CHROMIUM,
          protocol: protocolFromNextHop(browserProtocol) ?? undefined,
          secure: target.tls,
          ipVersion: probe.clientIpVersion,
          transport: target.transport,
        },
      });
    }
    return paths.length ? combinedModel(paths) : null;
  }

  #record(
    { id: serverId, name }: ServerIdentity,
    scope: Role,
    reason: FailureReason,
    detail: string,
    stage: Stage,
    {
      start = false,
      message = "",
      direction,
    }: { start?: boolean; message?: string; direction?: Direction } = {},
  ): ServerFailure | null {
    if (
      this.#failures.some((f) => f.serverId === serverId && f.stage === stage && f.scope === scope)
    )
      return null;
    const failure = {
      serverId,
      stage,
      atMs: this.#clock.runMs(),
      scope,
      reason,
      message:
        message ||
        failureSentence({ reason, scope, stage: start ? "start" : stage, direction }, name),
      // Server-supplied text is bounded and filtered before it can reach saved history.
      detail: safeDetail(detail),
    };
    this.#failures.push(failure);
    return failure;
  }

  #failure(
    server: Participant,
    scope: Role,
    reason: FailureReason,
    message: string,
    direction?: Direction,
  ): ServerFailure | null {
    const stage = this.#stage?.activity.stage;
    if (!stage) return null;
    if (scope === "latency") server.latency.fail(stage);
    const failure = this.#record(server.prepared.server, scope, reason, message, stage, {
      direction,
    });
    if (failure) this.#emit({ type: "failure", failure, start: false });
    return failure;
  }

  #complete(): void {
    if (this.#state !== "running") return;
    const durationMs = this.#clock.runMs();
    for (const stage of STAGES)
      this.#plans[stage] ??= {
        planned: planned(this.#plan, stage),
        durationMs: this.#plan.duration[`${stage}Ms`],
        early: false,
      };
    const plans = this.#plans as StagePlans;
    const focus = this.#focus().latency;
    this.#results.latency = focus.result();
    const stages = this.#statuses();
    // A stage measured without every selected server is partial, as History reads any record.
    const result: RunResult = graded({
      ...this.#results,
      multiServer: this.details(),
      stages,
      latencyByStage: focus.summaries(),
      addedLatency: focus.addedLatency(),
      startedAt: this.#clock.startedAt,
      durationMs,
    });
    this.#release({ type: "complete", result, plans });
  }

  #release(event: Extract<RunEvent, { type: "complete" | "aborted" }>): void {
    this.#state = "done";
    if (event.type === "aborted")
      for (const { buckets } of this.#servers) buckets.flush(this.#elapsed);
    this.#lifetime.abort();
    this.#stopped.abort();
    this.#cancelTimer();
    this.#stage?.release();
    this.#stage = null;
    this.#aggregate.close();
    for (const server of this.#servers) {
      server.latency.close();
      server.prepared.link.bus.park();
    }
    this.#emit(event);
    this.#handlers.clear();
  }

  #summary(server: Participant): ServerMeasurementSummary {
    const { id, prepared, latency } = server;
    const { throughput } = prepared;
    const result = (stage: TransferStage, dir: Direction) => {
      const own = this.#aggregate.serverResult(stage, dir, id);
      const changes = server.changes[stage]?.[dir];
      return own && changes ? { ...own, changes } : own;
    };
    const evidence = {
      latency: latency.result(),
      download: result("download", "down"),
      upload: result("upload", "up"),
      bidirectional: this.#results.bidirectional
        ? { down: result("bidirectional", "down"), up: result("bidirectional", "up") }
        : null,
    };
    return {
      server: prepared.server,
      engineVersion: prepared.discovery.engineVersion,
      throughput: {
        origin: throughput.target.origin,
        transport: throughput.target.transport,
        protocol: throughput.target.protocol,
        ...(server.uploadMethod && { uploadMethod: server.uploadMethod }),
        ...(throughput.target.transport === "fetch-stream" && throughput.browserProtocol
          ? { browserProtocol: throughput.browserProtocol }
          : {}),
        clientIpVersion: throughput.probe.clientIpVersion,
      },
      latencyTarget: prepared.latency
        ? { origin: prepared.latency.target.origin, transport: prepared.latency.target.transport }
        : null,
      ...evidence,
      latencyByStage: latency.summaries(),
      addedLatency: latency.addedLatency(),
      totalBytes: this.#aggregate.totals(id),
      stages: this.#statuses(evidence, id),
    };
  }
}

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
import { ServerLatency, type LatencySummary } from "../measure/latency";
import { EDGE_MS } from "../lanes/bytes";
import { LiveRates, type SpeedChange } from "../measure/live";
import { combinedModel, type WireModel, type WirePath } from "../measure/overhead";
import {
  latencyMayFinish,
  minCoverage,
  transferMayFinish,
  type Confidence,
} from "../measure/stability";
import { protocolFromNextHop } from "../net/paths";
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
  stageStatus,
  type MultiServerResult,
  type RunResult,
  type ServerFailure,
  type ServerMeasurementSummary,
  type ServerThroughput,
  type StagePlans,
  type StageResults,
  type StageStatus,
} from "./result";
import {
  activities,
  changeable,
  planned,
  replan,
  segmentAt,
  STAGES,
  timeline,
  truncate,
  type Activity,
  type Segment,
  type Stage,
  type TransferStage,
} from "./schedule";

const CHROMIUM = typeof navigator !== "undefined" && /Chrom(?:e|ium)\//i.test(navigator.userAgent);
const TICK_MS = 60;
const STABILITY_CADENCE_MS = 100;
const PROGRESS_CADENCE_MS = 250;
const SUMMARY_CADENCE_MS = 1_000;
/** A direction that moved nothing for this long is quiet; a server that moved within it is moving. */
const QUIET_MS = 500;
/** A warmup's ramp shows once it spans this long. */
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
  | "stages"
  | "duration"
  | "skipLoadedLatencyWhenStageOff"
  | "pingCadence"
  | "loadedPingCadence"
  | "adaptive"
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
  | { type: "stageEnd"; stage: Stage; status: StageStatus; results: StageResults }
  /** The run ended with what it measured, which may be nothing: History keeps any run whose timeline began. */
  | { type: "complete"; result: RunResult; plans: StagePlans }
  | { type: "aborted"; t: number };

interface Participant {
  id: string;
  prepared: PreparedServer;
  latency: ServerLatency;
  buckets: LatencyBuckets;
  /** Out of the run; a sole server is reinstated at each new stage. */
  removed: boolean;
  /** Whether its one replacement upload id is spent. */
  rotated: boolean;
  /** Probe adjacency for jitter; a reconnect breaks it. */
  continuity: number;
  /** Upload ids minted at the start, each for its upload stage. */
  uploadIds: Partial<Record<Stage, Promise<string | null>>>;
}

/** A server in one stage. Times are active ms. */
interface Seat {
  server: Participant;
  resources: StageResources;
  down: number;
  /** Client-consumed bytes since the stage opened, warmup included: what the live rate reads, never a result. */
  shown: number;
  /** The window closed and its lanes are reporting what they counted before it did. */
  flushing: boolean;
  up: Checkpoint | null;
  progressAt: Record<Direction, number>;
  /** The last receiver record with advancing receiver time, and the receiver time its bytes last grew. */
  heardAt: number;
  grewNanos: number;
  recovery: { abort: AbortController; stall: Stall } | null;
  latencyStall: { at: number; detail: string } | null;
  summaryAt: number;
  /** The warmup's first and latest receiver records of one upload id: its upload ramp. */
  ramp: { first: Checkpoint; last: Checkpoint } | null;
}

/** One entered stage. Every callback its resources make checks that it is still the run's stage and not settled. */
interface StageRun {
  activity: Activity;
  phase: "preparing" | "warmup" | "measuring" | "finalizing" | "settled";
  /** Readiness waits and checkpoints end with it. */
  abort: AbortController;
  seats: Map<string, Seat>;
  streams: Map<string, StageLanes>;
  measured: boolean;
  /** Active ms when finalization began; failures after it are judged against it. */
  closedAt: number;
  /** A hole, stall, dropout or gap: no early finish this stage. */
  disturbed: boolean;
  evaluatedAt: number;
  finishedEarly: boolean;
  /** Where the warmup began, in page ms and the download bytes shown then: its ramp's origin. */
  ramp: { at: number; down: number } | null;
  /** Page ms the measured window opened and closed at, however long its final evidence takes; Infinity until then. */
  opensAt: number;
  sealedAt: number;
  /** Each server's edge totals not every server has passed yet, the next edge to pass on, and the last passed on. */
  edges: {
    servers: Map<string, Map<number, number>>;
    next: number;
    last: { at: number; totals: Map<string, number> };
  };
  /** The speed changes each server's live rate confirmed in the window, by server and direction. */
  changes: Map<string, Partial<Record<Direction, SpeedChange[]>>>;
  /** The plan as the window closed; later changes cannot reach a window that already ended. */
  plan: StagePlans[Stage] | null;
  /** A stop cut its probes' drain, so what they still owe is unknown, not failed. */
  cut: boolean;
}

const active = (stage: StageRun) =>
  [...stage.seats.values()].filter((seat) => !seat.server.removed);

const quiet = (stage: StageRun, seat: Seat, at: number) =>
  stage.phase === "measuring" &&
  stage.activity.transfer.length > 0 &&
  stage.activity.transfer.every((dir) => at - seat.progressAt[dir] >= QUIET_MS);

/** The first direction silent past its limit. Uploads count on the receiver's own clock. */
const silence = (stage: StageRun, seat: Seat, at: number): Direction | undefined =>
  stage.activity.transfer.find((dir) =>
    dir === "down"
      ? at - seat.progressAt.down >= SILENCE_MS
      : ((seat.up?.nanos ?? 0) - seat.grewNanos) / 1e6 >= UPLOAD_SILENCE_MS ||
        at - seat.heardAt >= RECEIVER_SILENCE_MS,
  );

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
  readonly #startFailures: StartFailure[];
  readonly #open: OpenStage;
  readonly #mint: RunOptions["mint"];
  /** Ends the upload ids still being minted when the run ends. */
  readonly #minting = new AbortController();
  readonly #stopped = new AbortController();
  #mintedAt = 0;
  readonly #streams: RunOptions["streams"];
  readonly #page: Clock;
  #clock!: RunClock;
  #handlers = new Set<(event: RunEvent) => void>();
  #state: "created" | "running" | "completed" | "aborted" = "created";
  #plan: RunPlan;
  #segments: Segment[];
  /** The segment the run shows; a stage's warmup and window share one activity. */
  #shown: Segment | null = null;
  #elapsed = 0;
  #tickAt = 0;
  #timer: (() => void) | null = null;
  /** The stage being prepared, measured or finalized; the last settled one between stages. */
  #stage: StageRun | null = null;
  #stages = new Map<Stage, StageRun>();
  #settled = new Map<Stage, { status: StageStatus; plan: StagePlans[Stage] }>();
  #results: StageResults = { latency: null, download: null, upload: null, bidirectional: null };
  /** Each server's own result per stage and direction, taken as the stage settles, before later intervals push it past the limit. */
  #own = new Map<string, ServerThroughput | null>();
  #finishing = false;
  #aggregate = new Aggregate();
  #failures: ServerFailure[] = [];
  #live = new LiveRates();
  #stalled = false;
  #continuity = 0;
  #sampledAt = -Infinity;
  #progress = { key: "", at: -Infinity };

  /** Throws when the plan has no stage or its servers cannot share their connections. */
  constructor(options: RunOptions) {
    const { servers } = options;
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
      };
    });
    this.#source = this.#servers.find((server) => server.id === options.focus) ?? this.#servers[0]!;
    this.#startFailures = options.failures;
    this.#open = options.open;
    this.#mint = options.mint;
    this.#streams = options.streams;
    this.#page = options.clock ?? pageClock;
    this.#validate(options.plan, this.#servers);
    this.#plan = options.plan;
    this.#segments = timeline(options.plan);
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
    this.#tickAt = this.#clock.start;
    const first = this.#segments[0]!;
    this.#emit({
      type: "phase",
      phase: "connecting",
      stage: first.activity.stage,
      t: 0,
      step: "preparing",
    });
    const charged = (this.#segments.find(({ activity }) => activity.transfer.length) ?? first)
      .activity.stage;
    for (const { server, scope, reason, message } of this.#startFailures) {
      const stage = scope === "latency" && planned(this.#plan, "latency") ? "latency" : charged;
      const failure = this.#record(server.id, scope, reason, message, stage, { start: true });
      if (failure) this.#emit({ type: "failure", failure, start: true });
    }
    // A handler may have stopped the run.
    if (this.#state !== "running") return;
    this.#mintedAt = Date.now();
    for (const server of this.#servers)
      for (const stage of UPLOADS)
        if (planned(this.#plan, stage))
          server.uploadIds[stage] = this.#mint(server.prepared, this.#minting.signal).catch(
            () => null,
          );
    this.#tick();
    this.#arm();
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
    this.#state = "aborted";
    for (const server of this.#servers) server.buckets.flush(this.#elapsed);
    this.#release();
    this.#emit({ type: "aborted", t: this.#elapsed });
  }

  /** Ends now with what was measured; the stage it ends in fails for `reason`, and the later ones read as not reached. */
  end(reason: FailureReason, message: string): void {
    if (this.#state !== "running") return;
    const stage = STAGES.find((each) => planned(this.#plan, each) && !this.#settled.has(each));
    if (stage)
      for (const { id } of this.#participants())
        this.#record(id, failureScope(stage), reason, message, stage);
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
    // A stage that ended, or is ending, keeps its segment: the change reshapes only what follows.
    const ended = stage?.phase === "finalizing" || stage?.phase === "settled";
    this.#segments = replan(this.#segments, this.#elapsed, plan, ended);
    const shown = this.#shown;
    const now = segmentAt(this.#segments, this.#elapsed);
    const continued =
      !ended && shown && now?.phase === shown.phase && now.activity.stage === shown.activity.stage;
    if (continued) {
      this.#shown = now;
      if (stage) {
        // A preparing stage's clock holds, so its plan starts when it resumes.
        if (stage.phase !== "preparing")
          for (const seat of active(stage)) seat.resources.replanned();
        this.#evaluate(stage);
      }
    }
    this.#tick();
  }

  details(): MultiServerResult {
    return {
      selection: [
        ...new Map(
          [
            ...this.#servers.map(({ prepared }) => prepared.server),
            ...this.#startFailures.map(({ server }) => server),
          ].map((server) => [server.id, server]),
        ).values(),
      ],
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
    if (!STAGES.some((stage) => planned(plan, stage)))
      throw new Error("Turn on at least one test stage");
    for (const activity of activities(plan))
      if (activity.transfer.length)
        this.#streams(
          servers.map(({ prepared }) => prepared),
          activity,
        );
  }

  #participants(): Participant[] {
    return this.#servers.filter((server) => !server.removed);
  }

  #measured(): boolean {
    return [...this.#stages.values()].some(({ measured }) => measured);
  }

  #cadence(activity: Activity) {
    return activity.stage === "latency" ? this.#plan.pingCadence : this.#plan.loadedPingCadence;
  }

  #latencyParticipants(): Participant[] {
    return this.#participants().filter(
      (server) => server.prepared.latency && !server.latency.failed.has("latency"),
    );
  }

  /** The latency source, or once it left, the first remaining server that measured idle latency. */
  #focus(): Participant {
    const source = this.#source;
    if (!source.removed && source.prepared.latency && !source.latency.failed.has("latency"))
      return source;
    const measured = (server: Participant) => !!server.latency.result();
    const candidates = this.#latencyParticipants();
    return candidates.find(measured) ?? candidates[0] ?? this.#servers.find(measured) ?? source;
  }

  #current(stage: StageRun): boolean {
    return this.#state === "running" && this.#stage === stage;
  }

  /** Timeline ms until `stage`'s last planned segment ends. */
  #endsIn(stage: Stage): number {
    const end = this.#segments.findLast((segment) => segment.activity.stage === stage)?.end;
    return Math.max(0, (end ?? 0) - this.#position());
  }

  /** Timeline ms now: the last tick plus the page time since, unless held. */
  #position(): number {
    return this.#elapsed + (this.#clock.held ? 0 : Math.max(0, this.#clock.read() - this.#tickAt));
  }

  #arm(): void {
    if (this.#timer || this.#state !== "running" || this.#clock.held) return;
    let ms = TICK_MS;
    const segment = segmentAt(this.#segments, this.#elapsed);
    if (segment) ms = Math.min(ms, segment.end - this.#elapsed);
    // Buckets close on time without a later probe.
    for (const { buckets } of this.#servers)
      if (buckets.nextEnd !== null) ms = Math.min(ms, buckets.nextEnd - this.#elapsed);
    this.#timer = this.#page.after(Math.max(1, ms), () => {
      this.#timer = null;
      this.#tick();
      this.#arm();
    });
  }

  #cancelTimer(): void {
    this.#timer?.();
    this.#timer = null;
  }

  #tick(): void {
    if (this.#state !== "running") return;
    const now = this.#clock.read();
    const sinceTick = now - this.#tickAt;
    this.#tickAt = now;
    if (this.#clock.held) return;
    // One tick never crosses the current segment's end, so a suspended page still enters every segment in order.
    const current = segmentAt(this.#segments, this.#elapsed);
    this.#elapsed = Math.min(this.#elapsed + Math.max(0, sinceTick), current?.end ?? Infinity);
    const stage = this.#stage;
    if (stage) {
      this.#resumeAfterGap(stage);
      this.#expire(stage);
      if (this.#state !== "running" || this.#clock.held) return;
    }
    for (const { buckets } of this.#servers) buckets.closeThrough(this.#elapsed);
    const sampled =
      stage?.phase === "measuring" ||
      (stage?.phase === "warmup" && stage.activity.transfer.length > 0);
    if (sampled && now - this.#sampledAt >= TICK_MS - 1) this.#sample(stage!, now);
    if (this.#elapsed >= (this.#segments.at(-1)?.end ?? 0))
      return stage && stage.phase !== "settled" ? void this.#endStage(stage) : this.#complete();
    const segment = segmentAt(this.#segments, this.#elapsed);
    if (!segment) return;
    if (segment !== this.#shown) return this.#enter(segment);
    const budgetMs = segment.end - segment.start;
    const key = `${segment.start}:${budgetMs}`;
    if (key === this.#progress.key && now - this.#progress.at < PROGRESS_CADENCE_MS) return;
    this.#progress = { key, at: now };
    this.#emit({ type: "progress", elapsedMs: this.#elapsed - segment.start, budgetMs });
  }

  #enter(segment: Segment): void {
    const shown = this.#shown;
    if (!shown || !this.#stage) return this.#prepare(segment);
    if (shown.activity.stage !== segment.activity.stage) return void this.#endStage(this.#stage);
    // A warmup hands over to its window: the same resources, nothing to wait for.
    this.#show(segment, "running");
    this.#measure(this.#stage);
  }

  #show(segment: Segment, step: "preparing" | "running" | "finalizing"): void {
    this.#shown = segment;
    this.#progress = { key: "", at: -Infinity };
    this.#emit({
      type: "phase",
      phase: segment.phase,
      stage: segment.activity.stage,
      t: segment.start,
      step,
    });
  }

  /** Opens every participant's resources for the segment's stage; the timeline waits until they work. */
  #prepare(segment: Segment): void {
    const first = !this.#stage;
    const { activity } = segment;
    let streams: StageRun["streams"];
    // A sole server retries at each new stage.
    if (this.#servers.length === 1) this.#servers[0]!.removed = false;
    try {
      streams = this.#streams(
        this.#participants().map(({ prepared }) => prepared),
        activity,
      );
    } catch (cause) {
      const reason = classify(cause, "protocol-error");
      const message = cause instanceof Error ? cause.message : "Could not prepare the stage";
      // What earlier stages measured stays, as when every server leaves.
      return this.end(reason, message);
    }
    const stage: StageRun = {
      activity,
      phase: "preparing",
      abort: new AbortController(),
      seats: new Map(),
      streams,
      measured: false,
      closedAt: 0,
      disturbed: false,
      evaluatedAt: -Infinity,
      finishedEarly: false,
      ramp: null,
      opensAt: Number.POSITIVE_INFINITY,
      sealedAt: Number.POSITIVE_INFINITY,
      edges: { servers: new Map(), next: 1, last: { at: 0, totals: new Map() } },
      changes: new Map(),
      plan: null,
      cut: false,
    };
    this.#stage = stage;
    this.#stages.set(activity.stage, stage);
    this.#clock.hold();
    // The first stage shows as connecting until it works; a later one shows at once, without a countdown.
    if (first) this.#shown = segment;
    else this.#show(segment, "preparing");
    // A phase handler may have ended the run.
    if (!this.#current(stage) || stage.phase !== "preparing") return;
    const servers = this.#participants().filter(
      (server) => activity.stage !== "latency" || server.prepared.latency,
    );
    for (const server of this.#participants()) server.latency.failed.delete(activity.stage);
    if (!servers.length) return this.#skip(stage);
    const opened = servers.map(async (server) => {
      const seat = this.#seat(stage, server);
      await seat.resources.prepare(stage.abort.signal);
    });
    void Promise.allSettled(opened).then((results) => {
      if (!this.#current(stage) || stage.phase !== "preparing") return;
      results.forEach((result, index) => {
        if (result.status === "fulfilled" || !this.#current(stage) || stage.phase !== "preparing")
          return;
        // A grant withdrawn between stages surfaces here first, wrapped by whatever it refused.
        const signIn = [...causes(result.reason)].find((error) => error instanceof SignInRequired);
        const error = signIn ?? result.reason;
        this.#remove(
          servers[index]!,
          signIn ? "sign-in-required" : classify(result.reason, "path-failed"),
          error instanceof Error ? error.message : "Could not prepare the stage",
        );
      });
      if (!this.#current(stage) || stage.phase !== "preparing") return;
      this.#tickAt = this.#clock.resume();
      const shown = this.#shown!;
      this.#show(shown, "running");
      stage.phase = "warmup";
      // The live rate runs from the warmup on, so the window opens on a rate already moving.
      if (stage.activity.transfer.length) {
        const at = this.#clock.read();
        this.#live.reset(this.#counts(stage), at);
        stage.ramp = { at, down: active(stage).reduce((sum, seat) => sum + seat.shown, 0) };
      }
      if (shown.phase !== "warmup") this.#measure(stage);
      else
        for (const seat of active(stage)) {
          seat.resources.replanned();
          if (activity.stage === "latency")
            seat.server.buckets.reset(
              this.#elapsed,
              "latency",
              this.#continuity,
              CADENCE_MS[this.#cadence(activity)],
              true,
            );
        }
      this.#tick();
      this.#arm();
    });
  }

  #seat(stage: StageRun, server: Participant): Seat {
    const { activity } = stage;
    // Wall time, as the server's: a page clock can stand still while the device sleeps.
    const fresh = Date.now() - this.#mintedAt < UPLOAD_ID_FRESH_MS;
    const uploadId = (fresh && server.uploadIds[activity.stage]) || Promise.resolve(null);
    delete server.uploadIds[activity.stage];
    // Resources report only after `open` returns them.
    const seat = {
      server,
      down: 0,
      shown: 0,
      flushing: false,
      up: null,
      progressAt: { down: 0, up: 0 },
      heardAt: 0,
      grewNanos: 0,
      recovery: null,
      latencyStall: null,
      summaryAt: -Infinity,
      ramp: null,
    } as Partial<Seat> as Seat;
    seat.resources = this.#open({
      server: server.prepared,
      activity,
      ...(stage.streams.get(server.id) ?? { streams: { down: 0, up: 0 } }),
      uploadLanes: [...stage.streams.values()].reduce((sum, lanes) => sum + lanes.streams.up, 0),
      cadence: this.#cadence(activity),
      events: this.#events(stage, seat),
      now: () => this.#clock.runMs(),
      endsIn: () => this.#endsIn(activity.stage),
      uploadId,
    });
    stage.seats.set(server.id, seat);
    return seat;
  }

  /** The measured window opens: evidence counts from now on. */
  #measure(stage: StageRun): void {
    const seats = active(stage);
    stage.phase = "measuring";
    if (!seats.length) return;
    stage.measured = true;
    stage.disturbed = false;
    const { activity } = stage;
    const cadence = this.#cadence(activity);
    const at = this.#clock.activeMs();
    const opensAt = (stage.opensAt = this.#clock.read());
    // Every lane's count is zero where the window opens.
    stage.edges.last = { at: opensAt, totals: new Map() };
    for (const seat of seats) {
      // A latency warmup's last replies show as the window opens.
      seat.server.buckets.flush(this.#elapsed);
      seat.server.buckets.reset(
        this.#elapsed,
        activity.stage,
        this.#continuity,
        CADENCE_MS[cadence],
      );
      if (activity.stage === "latency") seat.server.latency.idle.reset();
      seat.progressAt = { down: at, up: at };
      seat.heardAt = at;
      seat.resources.measure(opensAt);
      // A late tick or a gap may have moved the window's start, and with it the stage's end.
      seat.resources.replanned();
    }
    if (activity.stage === "latency") return;
    // The first upload window starts at the window, not in the warmup.
    this.#aggregate.begin(
      activity.stage,
      seats.map(({ server }) => server.id),
      opensAt - this.#clock.start,
    );
    if (activity.transfer.includes("up")) {
      for (const seat of seats) seat.up = null;
      const answers = seats.map(async (seat) => {
        const checkpoint = await seat.resources.checkpoint(stage.abort.signal).catch(() => null);
        // A feed record heard while the answer was in flight is newer; the answer would take the count back.
        if (!checkpoint || seat.up || stage.phase !== "measuring" || !this.#current(stage)) return;
        this.#hear(seat, checkpoint);
        this.#changed(
          stage,
          seat.server.id,
          "up",
          this.#live.receiver(seat.server.id, checkpoint, this.#clock.read()),
        );
      });
      void Promise.allSettled(answers).then(() => {
        if (stage.phase === "measuring" && this.#current(stage) && this.#boundary(stage))
          this.#tick();
      });
    }
    this.#boundary(stage);
  }

  /** The callbacks one server's resources make in one stage; inert once the stage closes or the server leaves. */
  #events(stage: StageRun, seat: Seat): StageEvents {
    const { server } = seat;
    const name = stage.activity.stage;
    const open = () => this.#current(stage) && stage.phase !== "settled";
    const live = () => open() && !server.removed;
    const measuring = () => stage.phase === "measuring" && live();
    // A leaving server's probe accounting still counts: its population reports what was lost.
    const counting = () => stage.measured && open();
    // Tearing down lanes that moved to the window's end cannot fail the stage; a server that stopped earlier can.
    const teardown = () =>
      stage.phase === "finalizing" &&
      (!stage.measured ||
        stage.activity.transfer.every((dir) => stage.closedAt - seat.progressAt[dir] < QUIET_MS));
    return {
      // A warmup's evidence moves the live rate alone, so the instrument answers before the window opens.
      warmupDownload: (bytes) => {
        if (stage.phase === "warmup" && live() && bytes > 0) seat.shown += bytes;
      },
      warmupReceiver: (checkpoint) => {
        if (stage.phase !== "warmup" || !live() || this.#stalled) return;
        this.#live.receiver(server.id, checkpoint, this.#clock.read());
        if (seat.ramp?.first.id === checkpoint.id) seat.ramp.last = checkpoint;
        else seat.ramp = { first: checkpoint, last: checkpoint };
      },
      download: (bytes) => {
        const flushed = seat.flushing && live();
        if (!(measuring() || flushed) || !stage.activity.transfer.includes("down") || !(bytes > 0))
          return;
        seat.down += bytes;
        seat.shown += bytes;
        // Flushed bytes were counted before the window closed: no evidence that the server moves now.
        if (!flushed) seat.progressAt.down = this.#clock.activeMs();
        this.#aggregate.addDownload(name as TransferStage, server.id, bytes);
      },
      // Edges up to the window's end arrive as the lanes answer the final flush.
      edge: (index, at, total) => {
        if (!stage.activity.transfer.includes("down") || !live() || at > stage.sealedAt) return;
        if (stage.phase === "measuring" || stage.phase === "finalizing")
          this.#edge(stage, server.id, index, total);
      },
      receiver: (checkpoint) => {
        if (!measuring()) return;
        // The first record after a page gap belongs to the interval the gap opens.
        this.#resumeAfterGap(stage);
        this.#hear(seat, checkpoint);
        if (!this.#stalled)
          this.#changed(
            stage,
            server.id,
            "up",
            this.#live.receiver(server.id, checkpoint, this.#clock.read()),
          );
        if (this.#boundary(stage)) this.#tick();
      },
      // A latency warmup's replies move the live round trip alone, as a transfer warmup's bytes move the live rate.
      warmupReplies: (rtts) => {
        if (name !== "latency" || stage.phase !== "warmup" || !live()) return;
        const t = this.#position();
        for (const rtt of rtts) server.buckets.observe(t, rtt, false);
      },
      probes: (outcomes) => {
        if (!counting() || server.removed) return;
        const position = this.#position();
        for (const outcome of outcomes) {
          // The window ends when the stage closes: a probe sent after it is not the stage's, nor a reply after it in its round trips.
          if (outcome.observedAt - outcome.rttMs > stage.sealedAt) continue;
          const shown =
            outcome.inWindow && outcome.observedAt > stage.sealedAt
              ? { ...outcome, inWindow: false }
              : outcome;
          const t = this.#timelineAt(shown.observedAt, position);
          server.latency.observe(name, shown, t, server.continuity);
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
      probesInterrupted: (count, reason) => {
        if (counting()) server.latency.stages[name].interrupt(count, reason);
      },
      probesIncomplete: () => {
        if (!counting()) return;
        server.latency.stages[name].markIncomplete();
        if (!stage.cut)
          this.#failure(
            server,
            "latency",
            "connection-lost",
            "Latency observations were interrupted",
          );
      },
      stalled: (stall) => {
        if (!live()) return;
        if (name === "latency")
          return this.#latencyStall(seat, stall.detail || "Latency interrupted");
        if (stage.phase !== "measuring") return;
        if (!seat.recovery) {
          seat.recovery = { abort: new AbortController(), stall };
          this.#live.restart(server.id, seat.shown, this.#clock.read());
          this.#disturb(stage);
          this.#updateStalled();
        }
        // An unknown upload id grants one replacement receiver per server and run, even mid-recovery.
        if (stall.rotate && stall.direction === "up" && !server.rotated) {
          server.rotated = true;
          seat.resources.replaceUpload(seat.recovery.abort.signal).catch(() => {});
        }
      },
      resumed: () => {
        if (!live()) return;
        if (name === "latency") {
          seat.latencyStall = null;
          return this.#updateStalled();
        }
        if (!seat.recovery) return;
        this.#live.restart(server.id, seat.shown, this.#clock.read());
        seat.recovery.abort.abort();
        seat.recovery = null;
        this.#updateStalled();
      },
      latencyStalled: (detail) => {
        server.continuity++;
        if (live()) this.#latencyStall(seat, detail);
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
      uploadHint: (lane, bytes, elapsedMs) => {
        if (live()) this.#live.hint(server.id, lane, bytes, elapsedMs, this.#clock.read());
      },
    };
  }

  /** A page-clock observation on the timeline, relative to the last tick rather than to its delivery. */
  #timelineAt(observedAt: number, position = this.#position()): number {
    return Math.max(
      this.#shown?.start ?? 0,
      Math.min(position, this.#elapsed + observedAt - this.#tickAt),
    );
  }

  /** Grown receiver bytes are progress; any record with advancing receiver time shows the feed is alive. */
  #hear(seat: Seat, checkpoint: Checkpoint): void {
    const last = seat.up;
    const fresh = !last || last.id !== checkpoint.id;
    const at = this.#clock.activeMs();
    if (fresh || checkpoint.nanos > last.nanos) seat.heardAt = at;
    if (fresh || checkpoint.bytes > last.bytes) {
      seat.progressAt.up = at;
      seat.grewNanos = checkpoint.nanos;
    }
    seat.up = checkpoint;
  }

  #counts(stage: StageRun): Map<string, number> {
    return new Map(active(stage).map((seat) => [seat.server.id, seat.shown]));
  }

  #snapshot(stage: StageRun): Boundary {
    const boundary: Boundary = { atMs: this.#clock.runMs(), down: {}, up: {} };
    for (const seat of active(stage)) {
      boundary.down[seat.server.id] = seat.down;
      boundary.up[seat.server.id] = seat.up;
    }
    return boundary;
  }

  /** Observes every participant's evidence now; true when that confirmed an early finish. */
  #boundary(stage: StageRun): boolean {
    if (stage.phase !== "measuring" || !stage.activity.transfer.length || !this.#current(stage))
      return false;
    // Resuming observes a boundary of its own, and a gap rules out finishing early.
    if (this.#resumeAfterGap(stage)) return false;
    return this.#observe(stage, this.#snapshot(stage));
  }

  #observe(stage: StageRun, boundary: Boundary, final = false): boolean {
    const interval = this.#aggregate.current?.id;
    const sample = this.#aggregate.observe(boundary, final);
    // A replaced receiver or a regressed counter began a new interval.
    if (interval !== this.#aggregate.current?.id) this.#disturb(stage);
    return !!sample && !final && !this.#stalled && this.#evaluate(stage);
  }

  /** Feeds the aggregate each edge every active server's lanes passed, as rates since the last such edge in the interval:
   *  rates between reported counts alias against the tick into a spread that is not the link's. */
  #edge(stage: StageRun, id: string, index: number, total: number): void {
    // An edge heard first after a page gap belongs to the interval the gap opens.
    if (stage.phase === "measuring" && this.#resumeAfterGap(stage)) return;
    const edges = stage.edges;
    const own = edges.servers.get(id) ?? new Map<number, number>();
    edges.servers.set(id, own.set(index, total));
    const seats = active(stage).map(({ server }) => server.id);
    const start = this.#clock.start;
    while (seats.every((seat) => edges.servers.get(seat)?.has(edges.next))) {
      const at = stage.opensAt + edges.next * EDGE_MS;
      const totals = new Map(
        seats.map((seat) => [seat, edges.servers.get(seat)!.get(edges.next)!]),
      );
      for (const seat of seats) edges.servers.get(seat)!.delete(edges.next);
      const last = edges.last;
      edges.last = { at, totals };
      edges.next++;
      // A rate that began before its interval did is not that interval's.
      if (last.at - start < (this.#aggregate.current?.startMs ?? Infinity)) continue;
      this.#aggregate.edge(
        last.at - start,
        at - start,
        new Map(seats.map((seat) => [seat, totals.get(seat)! - (last.totals.get(seat) ?? 0)])),
      );
    }
    if (this.#evaluate(stage)) this.#tick();
  }

  /** Keeps a speed change a server's live rate confirmed in the window, timed from the window's opening. */
  #changed(stage: StageRun, id: string, dir: Direction, change: SpeedChange | null): void {
    if (!change || stage.phase !== "measuring" || change.atMs < stage.opensAt) return;
    const own = stage.changes.get(id) ?? {};
    stage.changes.set(id, own);
    const log = (own[dir] ??= []);
    if (log.push({ ...change, atMs: change.atMs - stage.opensAt }) > INTERVAL_LIMIT) log.shift();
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
    this.#sampledAt = now;
    const { transfer } = stage.activity;
    if (transfer.includes("down")) this.#boundary(stage);
    if (stage.activity.stage === "latency" || !this.#current(stage)) return;
    const seats = active(stage);
    if (!this.#stalled)
      for (const { server, shown } of seats)
        this.#changed(stage, server.id, "down", this.#live.download(server.id, shown, now));
    const rate = (dir: Direction) => {
      if (!transfer.includes(dir)) return null;
      if (this.#stalled) return 0;
      return (
        this.#live.rate(dir) ?? (stage.phase === "warmup" ? this.#ramp(stage, dir, now) : null)
      );
    };
    const uploadLanes = (id: string) =>
      this.#servers.find((server) => server.id === id)?.prepared.throughput.target.transport ===
      "fetch-stream"
        ? (stage.streams.get(id)?.streams.up ?? 0)
        : 1;
    const quietMs =
      this.#clock.activeMs() -
      Math.max(...seats.flatMap((seat) => transfer.map((dir) => seat.progressAt[dir])));
    this.#emit({
      type: "live",
      sample: {
        t: Math.min(this.#position(), this.#shown!.end),
        stage: stage.activity.stage,
        continuityId: this.#continuity,
        bytes: this.#bytes(),
        down: rate("down"),
        up: rate("up"),
        bridgedUp:
          this.#stalled || !transfer.includes("up")
            ? null
            : this.#live.bridgedUpload(now, uploadLanes),
        stalled: this.#stalled,
        quietMs: this.#stalled && quietMs >= QUIET_MS ? quietMs : null,
        warmup: stage.phase === "warmup",
      },
    });
  }

  /** A warmup's rate before the live rate has evidence: the average since the warmup began; null until it spans enough and moved bytes. */
  #ramp(stage: StageRun, dir: Direction, now: number): number | null {
    const seats = active(stage);
    if (dir === "down") {
      const ms = stage.ramp ? now - stage.ramp.at : 0;
      const bytes = seats.reduce((sum, seat) => sum + seat.shown, 0) - (stage.ramp?.down ?? 0);
      return ms >= RAMP_MS && bytes > 0 ? (bytes * 1000) / ms : null;
    }
    let sum = 0;
    for (const { ramp } of seats) {
      const ms = ramp ? (ramp.last.nanos - ramp.first.nanos) / 1e6 : 0;
      if (ramp && ms >= RAMP_MS && ramp.last.bytes > ramp.first.bytes)
        sum += ((ramp.last.bytes - ramp.first.bytes) * 1000) / ms;
    }
    return sum > 0 ? sum : null;
  }

  /** Silence and stall budgets count active time only, so a page gap is never a server's stall. */
  #expire(stage: StageRun): void {
    const at = this.#clock.activeMs();
    for (const seat of active(stage)) {
      if (seat.latencyStall && at - seat.latencyStall.at >= LATENCY_RECOVERY_MS)
        this.#failLatency(stage, seat, seat.latencyStall.detail);
      if (stage.phase !== "measuring") continue;
      if (stage.activity.transfer.some((dir) => at - seat.progressAt[dir] >= QUIET_MS))
        stage.disturbed = true;
      // Silence the others share is the link's: everyone stays, and the stage end judges who is still silent.
      const dir = silence(stage, seat, at);
      if (
        dir &&
        active(stage).some((other) => other !== seat && at - other.progressAt[dir] < QUIET_MS)
      )
        this.#leave(seat, dir);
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
    const seats = active(stage).filter(
      (seat) => !latency || !seat.server.latency.failed.has("latency"),
    );
    const stalled =
      seats.length > 0 &&
      seats.every((seat) => recovering(stage, seat, at) || quiet(stage, seat, at));
    if (stalled === this.#stalled) return;
    this.#stalled = stalled;
    this.#breakContinuity();
    if (!stalled) {
      this.#live.reset(this.#counts(stage), this.#clock.read());
      return this.#emit({ type: "stall", stall: null });
    }
    stage.disturbed = true;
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

  #latencyStall(seat: Seat, detail: string): void {
    const stage = this.#stage!;
    if (seat.server.latency.failed.has(stage.activity.stage) || seat.latencyStall) return;
    seat.latencyStall = { at: this.#clock.activeMs(), detail };
    this.#updateStalled();
  }

  /** A population that stayed down too long fails; loaded latency alone never removes a throughput participant. */
  #failLatency(stage: StageRun, seat: Seat, detail: string): void {
    if (stage.activity.stage === "latency")
      return this.#remove(seat.server, "connection-lost", detail);
    seat.latencyStall = null;
    seat.server.latency.fail(stage.activity.stage);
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
    const seat = stage.seats.get(server.id);
    this.#disturb(stage);
    if (stage.activity.stage === "latency") {
      server.latency.fail("latency");
      if (seat) seat.latencyStall = null;
      this.#failure(server, "latency", reason, message);
      if (reason === "server-stopped") {
        server.removed = true;
        seat?.resources.discard(true);
      }
      this.#updateStalled();
      if (!this.#participants().length) return this.#finish();
      if (!this.#latencyParticipants().length) this.#skip(stage);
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
    this.#live.drop(server.id);
    this.#failure(server, "throughput", reason, message, direction);
    if (unreached(reason)) void this.#signedOut(server, stage.activity.stage);
    this.#updateStalled();
    const survivors = this.#participants();
    // A sole server that measured something and did not stop skips to its next stage; otherwise the run ends with what it has.
    if (!survivors.length)
      return this.#servers.length === 1 && this.#measured() && reason !== "server-stopped"
        ? this.#skip(stage)
        : this.#finish();
    if (stage.phase === "measuring" && stage.activity.transfer.length)
      this.#aggregate.dropout(
        survivors.map(({ id }) => id),
        this.#clock.runMs(),
      );
    if (this.#boundary(stage)) this.#tick();
  }

  /** A withdrawn sign-in first shows as a broken or silent stream; once the check says it ended, the server's failure becomes a sign-in. */
  async #signedOut(server: Participant, stage: Stage): Promise<void> {
    if (!(await server.prepared.auth.ended().catch(() => false)) || this.#state !== "running")
      return;
    const failure = this.#failures.find(
      (f) => f.serverId === server.id && f.stage === stage && f.scope === "throughput",
    );
    if (!failure || !unreached(failure.reason)) return;
    Object.assign(failure, {
      reason: "sign-in-required",
      message: failureSentence(
        { reason: "sign-in-required", scope: failure.scope, stage },
        server.prepared.server.name,
      ),
    });
    this.#emit({ type: "failure", failure, start: false });
  }

  /** With nobody left to measure, the stage ends now and keeps whatever its evidence supports. */
  #skip(stage: StageRun): void {
    if (stage.phase === "finalizing" || stage.phase === "settled") return;
    for (const segment of this.#segments)
      if (segment.activity.stage === stage.activity.stage)
        this.#elapsed = Math.max(this.#elapsed, segment.end);
    if (stage.phase === "preparing") return void this.#endStage(stage);
    queueMicrotask(() => this.#tick());
  }

  /** A page gap starts a new interval before any evidence after it applies; true when one did. */
  #resumeAfterGap(stage: StageRun): boolean {
    this.#clock.read();
    if (!this.#clock.takeGap()) return false;
    // The timeline left the gap out, so the stage's end moved.
    if (stage.phase === "warmup" || stage.phase === "measuring")
      for (const seat of active(stage)) seat.resources.replanned();
    if (stage.phase !== "measuring") return false;
    this.#resumeEvidence(stage);
    return true;
  }

  /** After a page gap, evidence resumes in a new interval; the one before it still counts. */
  #resumeEvidence(stage: StageRun): void {
    this.#disturb(stage);
    this.#live.reset(this.#counts(stage), this.#clock.read());
    this.#breakContinuity();
    if (stage.activity.stage === "latency") return;
    for (const seat of active(stage)) seat.up = null;
    this.#aggregate.begin(
      stage.activity.stage,
      active(stage).map(({ server }) => server.id),
      this.#clock.runMs(),
      "evidence-resumed",
    );
    this.#boundary(stage);
  }

  /** A stall, dropout or gap restarts the steadiness window and rules out finishing this stage early. */
  #disturb(stage: StageRun): void {
    stage.disturbed = true;
    this.#aggregate.resetStability();
    if (stage.activity.stage === "latency")
      for (const server of this.#servers) server.latency.idle.reset();
  }

  #breakContinuity(): void {
    for (const { buckets } of this.#servers) buckets.flush(this.#elapsed);
    this.#continuity++;
    for (const { buckets } of this.#servers) buckets.restart(this.#elapsed, this.#continuity);
  }

  /** A steady window starts at a tick, where lanes have not yet reported their latest bytes; their counts there replace it. */
  async #exactStart(stage: StageRun, start: Boundary): Promise<void> {
    const seats = active(stage);
    const at = this.#clock.start + start.atMs;
    const counts = await Promise.all(seats.map((seat) => seat.resources.countAt(at)));
    if (!this.#current(stage)) return;
    const down: Record<string, number> = {};
    seats.forEach((seat, index) => {
      const count = counts[index];
      if (count != null) down[seat.server.id] = count;
    });
    this.#aggregate.correct(start, down);
  }

  /** Scores the measured window; true when that confirmed an early finish and cut the timeline there. */
  #evaluate(stage: StageRun): boolean {
    const segment = this.#shown;
    if (
      !segment ||
      !this.#segments.includes(segment) ||
      segment.phase === "warmup" ||
      stage.phase !== "measuring" ||
      !this.#plan.adaptive
    )
      return false;
    const latency = segment.phase === "latency";
    const seats = latency
      ? active(stage).filter((seat) => !seat.server.latency.failed.has("latency"))
      : active(stage);
    // Completion respects the least stable and least sampled path without pooling populations.
    const scores: Confidence[] = latency
      ? seats.map((seat) => seat.server.latency.idle.confidence())
      : [];
    const confidence = latency
      ? scores.length
        ? {
            score: Math.min(...scores.map(({ score }) => score)),
            sampleCount: Math.min(...scores.map(({ sampleCount }) => sampleCount)),
          }
        : { score: 0, sampleCount: 0 }
      : this.#aggregate.confidence();
    if (!latency) {
      const before = this.#aggregate.stableStart;
      this.#aggregate.trackStable(confidence.score);
      const start = this.#aggregate.stableStart;
      if (start && start !== before && stage.activity.transfer.includes("down"))
        void this.#exactStart(stage, start);
    }
    stage.evaluatedAt = this.#clock.read();
    const at = this.#clock.activeMs();
    const durationMs = segment.end - segment.start;
    const eligible =
      !stage.disturbed &&
      !seats.some((seat) => recovering(stage, seat, at)) &&
      (latency
        ? seats.length > 0 &&
          latencyMayFinish({
            intervalMs: CADENCE_MS[this.#plan.pingCadence],
            elapsedMs: this.#elapsed - segment.start,
            durationMs,
            confidence,
          })
        : transferMayFinish(
            this.#aggregate.steadyError,
            this.#elapsed - segment.start,
            durationMs,
          ));
    if (!eligible) return false;
    const total = this.#segments.at(-1)!.end;
    this.#segments = truncate(this.#segments, segment, this.#elapsed);
    if (this.#segments.at(-1)!.end < total) stage.finishedEarly = true;
    return true;
  }

  /** Each participant stops as soon as its own final evidence is known. */
  async #endStage(stage: StageRun): Promise<void> {
    if (stage.phase === "finalizing" || stage.phase === "settled") return;
    const preparing = stage.phase === "preparing";
    stage.phase = "finalizing";
    const name = stage.activity.stage;
    stage.plan = {
      planned: planned(this.#plan, name),
      durationMs: this.#plan.duration[`${name}Ms`],
      early: stage.finishedEarly,
    };
    stage.closedAt = this.#clock.activeMs();
    stage.sealedAt = this.#clock.read();
    this.#clock.hold();
    const shown = this.#shown!;
    if (!preparing) {
      // An early finish cut the shown segment short; the stage shows where it ended.
      const segment =
        this.#segments.find(
          (each) => each.phase === shown.phase && each.activity === shown.activity,
        ) ?? shown;
      this.#show(segment, "finalizing");
      const budgetMs = segment.end - segment.start;
      this.#emit({
        type: "progress",
        elapsedMs: Math.min(budgetMs, this.#elapsed - segment.start),
        budgetMs,
      });
    }
    const finishing = new Map<Seat, Promise<void>>();
    const finish = (seat: Seat) => {
      if (!finishing.has(seat))
        finishing.set(
          seat,
          seat.resources.finish().catch(() => {}),
        );
    };
    if (stage.measured && stage.activity.transfer.length) await this.#finalBoundary(stage, finish);
    if (!this.#current(stage)) return;
    for (const seat of active(stage))
      if (seat.latencyStall) this.#failLatency(stage, seat, seat.latencyStall.detail);
    for (const seat of active(stage)) finish(seat);
    await abortable(Promise.all(finishing.values()), this.#stopped.signal).catch(() => {
      stage.cut = true;
      for (const seat of finishing.keys()) seat.resources.discard(true);
    });
    if (!this.#current(stage)) return;
    stage.phase = "settled";
    // Readiness waits and checkpoints end with their stage.
    stage.abort.abort();
    for (const { buckets } of this.#servers) buckets.flush(this.#elapsed);
    for (const seat of stage.seats.values()) {
      seat.recovery?.abort.abort();
      seat.recovery = seat.latencyStall = null;
      const summary = seat.server.latency.summary(name);
      this.#emit({ type: "summary", serverId: seat.server.id, stage: name, summary });
      if (!this.#current(stage)) return;
    }
    if (this.#stalled) {
      this.#stalled = false;
      this.#emit({ type: "stall", stall: null });
      if (!this.#current(stage)) return;
    }
    this.#settle(name);
    const { stages } = graded({
      ...this.#results,
      stages: this.#statuses(),
      multiServer: this.details(),
    });
    this.#emit({
      type: "stageEnd",
      stage: name,
      status: stages[name],
      results: { ...this.#results },
    });
    // A handler may have ended or stopped the run.
    if (!this.#current(stage)) return;
    this.#tickAt = this.#clock.resume();
    // A live change during the stage end may have replaced or removed the next segment.
    const next = segmentAt(this.#segments, this.#elapsed);
    if (this.#finishing || !next) return this.#complete();
    if (this.#stopped.signal.aborted) return this.abort();
    this.#prepare(next);
  }

  /** Terminal evidence after this boundary cannot change measured totals or rates. */
  async #finalBoundary(stage: StageRun, finish: (seat: Seat) => void): Promise<void> {
    const seats = active(stage);
    const { transfer } = stage.activity;
    const upload = transfer.includes("up");
    const boundary = this.#snapshot(stage);
    const at = stage.closedAt;
    // Judged as the window closed: a final checkpoint answered late must not make a server that was moving silent.
    const silent = new Set(seats.filter((seat) => silence(stage, seat, at)));
    const retrying = new Set(seats.filter((seat) => recovering(stage, seat, at)));
    // Bytes lanes counted but had not reported still count: every server's lanes answer at one cutoff, where the download boundary closes.
    const flushed = transfer.includes("down")
      ? (async () => {
          for (const seat of seats) seat.flushing = true;
          const cutoff = this.#clock.read();
          const answers = await Promise.allSettled(
            seats.map((seat) => seat.resources.flush(cutoff)),
          );
          const read = answers.flatMap((answer) =>
            answer.status === "fulfilled" && answer.value !== null ? [answer.value] : [],
          );
          const readMs = read.length ? Math.max(...read) - this.#clock.start : this.#clock.runMs();
          boundary.atMs = Math.max(boundary.atMs, readMs);
          for (const seat of seats) {
            seat.flushing = false;
            boundary.down[seat.server.id] = seat.down;
          }
        })()
      : null;
    const answers = await Promise.allSettled(
      seats.map(async (seat) => {
        try {
          const [checkpoint] = await Promise.all([
            upload ? seat.resources.checkpoint(stage.abort.signal, true) : null,
            flushed,
          ]);
          return checkpoint;
        } finally {
          finish(seat);
        }
      }),
    );
    if (!this.#current(stage)) return;
    seats.forEach((seat, index) => {
      if (!upload) return;
      const answer = answers[index]!;
      const checkpoint = answer.status === "fulfilled" ? answer.value : null;
      if (checkpoint) this.#hear(seat, checkpoint);
      boundary.up[seat.server.id] = checkpoint;
    });
    this.#observe(stage, boundary, true);
    seats.forEach((seat, index) => {
      const answer = answers[index]!;
      if (answer.status === "rejected" && answer.reason instanceof SignInRequired)
        this.#remove(seat.server, "sign-in-required", answer.reason.message);
    });
    // Whoever is still silent, or still retrying a failure, leaves here as it would have mid-stage.
    for (const seat of seats) {
      const dir = silent.has(seat) ? silence(stage, seat, at) : undefined;
      if (dir || (retrying.has(seat) && recovering(stage, seat, this.#clock.activeMs())))
        this.#leave(seat, dir);
    }
    this.#aggregate.dropout(
      active(stage).map(({ server }) => server.id),
      this.#clock.runMs(),
    );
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
  #settle(name: Stage): void {
    if (this.#settled.has(name)) return;
    const stage = this.#stages.get(name);
    const plan = stage?.plan ?? {
      planned: planned(this.#plan, name),
      durationMs: this.#plan.duration[`${name}Ms`],
      early: false,
    };
    if (!stage && !plan.planned) {
      this.#settled.set(name, { status: "not-run", plan });
      return;
    }
    if (stage) this.#reduce(name, plan.early);
    const measured = lanes(this.#results, name).every(Boolean);
    // A result that spans too little of its planned time is kept, never complete: the rule History checks.
    const short =
      measured &&
      name !== "latency" &&
      this.#aggregate.coveredMs(name) < plan.durationMs * minCoverage(plan.early);
    if (stage && !this.#failed(name) && (short || !measured)) {
      const ids =
        name === "latency"
          ? [this.#focus().id]
          : (this.#aggregate.intervals.findLast((interval) => interval.stage === name)
              ?.participants ?? this.#participants().map(({ id }) => id));
      const detail = short
        ? "Measured too little of the planned time"
        : "Too little measured evidence for a result";
      // A stage cut short says so, as does a latency focus without a path to probe.
      const missing = stage.activity.transfer.filter(
        (_, index) => !lanes(this.#results, name)[index],
      );
      const direction = name === "bidirectional" && missing.length === 1 ? missing[0] : undefined;
      for (const id of ids) {
        const prepared = this.#servers.find((server) => server.id === id)?.prepared;
        const server = prepared?.server.name ?? id;
        const message = short
          ? shortSentence(name as TransferStage, server)
          : name === "latency" && prepared && !prepared.latency
            ? `Latency probes had no path to ${server}.`
            : "";
        this.#record(id, failureScope(name), "insufficient-evidence", detail, name, {
          message,
          direction,
        });
      }
    }
    // A server that stayed but measured too little for its own result says so, as the run does; the stage's status counts it.
    if (stage)
      for (const [id, seat] of stage.seats) {
        const own =
          name === "latency"
            ? [seat.server.latency.result()]
            : stage.activity.transfer.map((dir) => {
                const result = this.#aggregate.serverResult(name, dir, id);
                const changes = stage.changes.get(id)?.[dir];
                this.#own.set(
                  `${name}\t${dir}\t${id}`,
                  result && changes ? { ...result, changes } : result,
                );
                return result;
              });
        const missing = stage.activity.transfer.filter((_, index) => !own[index]);
        if (!own.every(Boolean) && !this.#failed(name, id))
          this.#record(
            id,
            failureScope(name),
            "insufficient-evidence",
            "Too little measured evidence for a result",
            name,
            { direction: missing.length === 1 ? missing[0] : undefined },
          );
      }
    const status = stageStatus(lanes(this.#results, name), this.#failed(name));
    this.#settled.set(name, { status, plan });
  }

  #statuses(): Record<Stage, StageStatus> {
    return Object.fromEntries(
      STAGES.map((stage) => [stage, this.#settled.get(stage)?.status ?? "not-run"]),
    ) as Record<Stage, StageStatus>;
  }

  #reduce(name: Stage, early: boolean): void {
    if (name === "latency") {
      this.#results.latency = this.#focus().latency.result();
      return;
    }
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
    serverId: string,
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
    const name =
      this.#servers.find(({ id }) => id === serverId)?.prepared.server.name ||
      this.#startFailures.find(({ server }) => server.id === serverId)?.server.name ||
      serverId;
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
  ): void {
    const stage = this.#stage?.activity.stage;
    const failure = stage && this.#record(server.id, scope, reason, message, stage, { direction });
    if (failure) this.#emit({ type: "failure", failure, start: false });
  }

  #complete(): void {
    if (this.#state !== "running") return;
    this.#state = "completed";
    const durationMs = this.#clock.runMs();
    for (const stage of STAGES) this.#settle(stage);
    const stages = this.#statuses();
    const plans = Object.fromEntries(
      STAGES.map((stage) => [stage, this.#settled.get(stage)!.plan]),
    ) as StagePlans;
    const focus = this.#focus().latency;
    // The latency headline, its stages and the added latency all come from the one focus the result names.
    if (this.#stages.has("latency")) {
      this.#results.latency = focus.result();
      stages.latency = stageStatus([this.#results.latency], this.#failed("latency"));
    }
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
    this.#release();
    this.#emit({ type: "complete", result, plans });
  }

  #release(): void {
    this.#minting.abort();
    this.#cancelTimer();
    const stage = this.#stage;
    if (stage) {
      stage.abort.abort();
      for (const seat of stage.seats.values()) {
        seat.recovery?.abort.abort();
        seat.recovery = seat.latencyStall = null;
        if (stage.phase !== "settled") seat.resources.discard();
      }
    }
    this.#aggregate.close();
    for (const server of this.#servers) {
      server.latency.close();
      server.prepared.link.bus.park();
    }
  }

  #summary(server: Participant): ServerMeasurementSummary {
    const { id, prepared, latency } = server;
    const { throughput } = prepared;
    const result = (stage: TransferStage, dir: Direction) => {
      const key = `${stage}\t${dir}\t${id}`;
      return this.#own.has(key)
        ? this.#own.get(key)!
        : this.#aggregate.serverResult(stage, dir, id);
    };
    const evidence = {
      latency: latency.result(),
      download: result("download", "down"),
      upload: result("upload", "up"),
      bidirectional: this.#stages.has("bidirectional")
        ? { down: result("bidirectional", "down"), up: result("bidirectional", "up") }
        : null,
    };
    // A server that left the run before a stage began did not run it, unless the stage was charged to it.
    const joined = (stage: Stage) =>
      !!this.#stages.get(stage)?.seats.has(id) || this.#failed(stage, id);
    const status = (stage: Stage): StageStatus =>
      (this.#settled.get(stage)?.status ?? "not-run") === "not-run" ||
      (stage === "latency" && !prepared.latency && !this.#failed(stage, id)) ||
      !joined(stage)
        ? "not-run"
        : stageStatus(lanes(evidence, stage), this.#failed(stage, id));
    return {
      server: prepared.server,
      engineVersion: prepared.discovery.engineVersion,
      throughput: {
        origin: throughput.target.origin,
        transport: throughput.target.transport,
        protocol: throughput.target.protocol,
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
      stages: Object.fromEntries(STAGES.map((stage) => [stage, status(stage)])) as Record<
        Stage,
        StageStatus
      >,
    };
  }
}

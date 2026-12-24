// One server's resources for one stage; a failure or ended sign-in reaches the run once.
import { ROUTES } from "../../protocol/routes";
import { BROWSER_POOL, feedSocket, isGecko, isMultiplexed, needsPings } from "../net/streams";
import {
  CADENCE_MS,
  SignInRequired,
  StageFailure,
  type Checkpoint,
  type Direction,
  type Ending,
  type FailureReason,
  type OpenStage,
  type PreparedServer,
  type LatencyBus,
  type ProbeChannelEvents,
  type Role,
  type StageResources,
  type StageSetup,
  type Stall,
} from "../types";
import { Carrier, type CarrierHost } from "./carrier";
import { answered, ESTABLISH_MS, restartMs } from "./endings";
import { handshakes, THROTTLED } from "../net/webtransport";
import { Receiver, type ReceiverHost } from "./receiver";
import { abortable, delay } from "../run/clock";

/** Stage setup shares a congested access link with every other server's setup. */
const READY_MS = 10_000;
/** A progress feed's HTTP recovery probe shares the loaded upload link. */
const UPLOAD_RECOVERY_MS = 6_000;
const STREAM_BYTES = 64 * 1024 ** 3;
/** Download bodies end this long after the stage's planned end, so its last window still sees bytes flow. */
const END_MARGIN_MS = 250;
/** Bounds the probes in flight. A loaded stage shares the link with its transfer, so its window stays small. */
const IN_FLIGHT = { fixed: 16, replyDriven: 4, loaded: 2 };
/** One sign-in check answers every break this long after it started, so an outage is not checked per reopening. */
const SIGN_IN_CHECK_MS = 3_000;

export const openStage: OpenStage = (setup) => new Stage(setup);

/** An upload id minted with the server's lease; a broken request asks `signedOut` whether the sign-in ended. */
export async function mintUpload(
  { link, server }: PreparedServer,
  signal: AbortSignal,
  signedOut: () => Promise<boolean> = async () => false,
): Promise<string> {
  try {
    return await link.lease.upload(AbortSignal.any([signal, AbortSignal.timeout(ESTABLISH_MS)]));
  } catch (cause) {
    if (cause instanceof SignInRequired || signal.aborted) throw cause;
    // A broken request may be the sign-in or grant ending. The check, too, ends with the budget.
    if (await abortable(signedOut(), signal)) throw new SignInRequired(server);
    throw new Error("the upload id could not be minted", { cause });
  }
}

class Stage implements StageResources {
  readonly #setup: StageSetup;
  /** Nothing reaches the run once the stage is released. */
  readonly #released = new AbortController();
  #measuring = false;
  /** Throughput failed or its sign-in ended, so its carriers are gone for good. */
  #throughputEnded = false;
  #latencyEnded = false;
  #down: Carrier | null = null;
  #up: Carrier | null = null;
  #receiver: Receiver | null = null;
  #probes: LatencyBus | null = null;
  #probesReady: boolean | null = null;
  readonly #stalls: Record<Direction, boolean> = { down: false, up: false };
  #preparing: AbortController | null = null;
  #changed: PromiseWithResolvers<void> | null = null;
  #signInCheck: { at: number; ended: Promise<boolean> } | null = null;
  /** Lanes and feeds that reopened once already; a second ending other than a server bound fails the stage. */
  readonly #reopened = new Set<string>();
  #untilMs: number | null = null;

  constructor(setup: StageSetup) {
    this.#setup = setup;
  }

  async prepare(signal: AbortSignal): Promise<void> {
    this.#preparing = new AbortController();
    const budget = AbortSignal.any([
      signal,
      this.#released.signal,
      this.#preparing.signal,
      AbortSignal.timeout(READY_MS),
    ]);
    const { stage, transfer } = this.#setup.activity;
    try {
      budget.throwIfAborted();
      this.#openProbes();
      if (transfer.includes("down")) this.#down = this.#carrier();
      // Loaded latency never holds throughput back. Its channel reports its own stall.
      if (stage === "latency") {
        if (this.#probes) await this.#until(() => this.#probesReady || this.#latencyEnded, budget);
      } else {
        await Promise.all([
          this.#down && this.#until(() => this.#down!.ready, budget),
          transfer.includes("up") && this.#prepareUpload(budget, "initial"),
        ]);
      }
      budget.throwIfAborted();
    } catch (error) {
      this.#preparing.abort(error);
      throw this.#unready(error, signal);
    } finally {
      this.#preparing = null;
      this.#changed = null;
    }
  }

  measure(at: number): void {
    this.#measuring = true;
    this.#down?.measure(at);
    this.#receiver?.measure();
    this.#probes?.measure();
  }

  replanned(): void {
    if (!this.#timed || !this.#down) return;
    this.#untilMs =
      performance.timeOrigin + performance.now() + this.#setup.endsIn() + END_MARGIN_MS;
    this.#down.ends(this.#untilMs);
  }

  get #timed(): boolean {
    return isMultiplexed(this.#setup.server.throughput.fetch.protocol);
  }

  async checkpoint(signal: AbortSignal, final = false): Promise<Checkpoint | null> {
    signal.throwIfAborted();
    const receiver = this.#receiver;
    if (!receiver) return null;
    // Free the yieldable 6th HTTP/1.1 upload lane before the final boundary checkpoint so it never queues behind POSTs.
    if (final) await this.#up?.parkLast();
    if (receiver !== this.#receiver) return null;
    return receiver.checkpoint(signal, final);
  }

  async countAt(at: number): Promise<number | null> {
    return (await this.#down?.countAt(at)) ?? null;
  }

  async flush(cutoff: number): Promise<number | null> {
    return (await this.#down?.flush(cutoff)) ?? null;
  }

  async replaceUpload(signal: AbortSignal): Promise<void> {
    if (!this.#receiver || this.#throughputEnded || this.#released.signal.aborted) return;
    this.#receiver.close();
    const released = this.#up?.release();
    this.#receiver = this.#up = null;
    // The replacement's lanes and feed start with their own reopen.
    for (const label of this.#reopened) if (label.startsWith("up")) this.#reopened.delete(label);
    await released;
    if (signal.aborted || this.#released.signal.aborted) return;
    try {
      await this.#prepareUpload(
        AbortSignal.any([signal, this.#released.signal, AbortSignal.timeout(READY_MS)]),
        "replacement",
      );
    } catch (error) {
      if (signal.aborted || this.#released.signal.aborted) return;
      this.#openingFailed(error);
    }
  }

  async finish(): Promise<void> {
    if (this.#released.signal.aborted) return;
    const drained = this.#probes?.stop().then(() => {
      this.#probes = null;
    });
    await Promise.all([this.#down?.stop(), this.#up?.stop()]);
    await this.#receiver?.finish();
    await drained;
    this.discard();
  }

  discard(incomplete = false): void {
    if (this.#released.signal.aborted) return;
    this.#released.abort();
    if (this.#probes) {
      const { bus } = this.#setup.server.link;
      // Pending measured replies would reach the next owner.
      if (this.#measuring) {
        bus.dispose(this.#probes);
        if (incomplete) this.#setup.events.probesIncomplete();
      } else bus.park();
    }
    this.#throughputEnded = true;
    this.#releaseThroughput();
  }

  /** Why the stage is not ready: an abort as such, a failure as reported, a lapsed budget as a path that failed. */
  #unready(error: unknown, signal: AbortSignal): unknown {
    if (signal.aborted) return signal.reason;
    if (!(error instanceof DOMException && error.name === "TimeoutError")) return error;
    return new StageFailure(
      "path-failed",
      `Connections did not become ready within ${READY_MS / 1000} s`,
    );
  }

  async #until(test: () => boolean, signal: AbortSignal): Promise<void> {
    while (!test()) {
      this.#changed = Promise.withResolvers();
      await abortable(this.#changed.promise, signal);
    }
  }

  #openProbes(): void {
    const { server, activity, cadence, events } = this.#setup;
    const { bus } = server.link;
    if (!needsPings(activity)) return bus.dispose();
    if (!server.latency) return;
    const intervalMs = CADENCE_MS[cadence];
    const maxInFlight =
      activity.stage !== "latency"
        ? IN_FLIGHT.loaded
        : intervalMs === null
          ? IN_FLIGHT.replyDriven
          : IN_FLIGHT.fixed;
    const own: ProbeChannelEvents = {
      ready: () => {
        this.#probesReady = true;
        this.#changed?.resolve();
      },
      outcomes: events.probes,
      unmeasured: events.warmupReplies,
      interrupted: events.probesInterrupted,
      stalled: (detail, stopped) => {
        this.#probesReady = false;
        void this.#down?.parkLast();
        void this.#up?.parkLast();
        this.#changed?.resolve();
        if (stopped) return this.#fail("server-stopped", `Latency bus failed: ${detail}`);
        events.latencyStalled(detail);
      },
      resumed: () => {
        this.#probesReady = true;
        events.latencyResumed();
      },
      signInRequired: () => this.#signIn("latency"),
      incomplete: events.probesIncomplete,
    };
    const { target } = server.latency;
    const idle = activity.stage === "latency";
    const http1Transfer = server.throughput.target.transport === "fetch-stream" && !this.#timed;
    const httpProbe = idle || (isGecko() && target.transport === "websocket" && http1Transfer);
    // A handshake behind a stage's own transfers can take seconds, so a stage adopts the server's bus already open.
    const adopted = bus.adopt(target, own);
    adopted?.pace(intervalMs, maxInFlight, httpProbe);
    if (!adopted && target.transport !== "websocket" && handshakes.throttled.peek()) {
      // Loaded latency never holds throughput back.
      if (idle) throw new StageFailure("path-failed", THROTTLED);
      return events.latencyStalled(THROTTLED);
    }
    this.#probes =
      adopted ??
      bus.take(
        {
          target,
          auth: server.auth,
          control: server.server.url,
          intervalMs,
          maxInFlight,
          httpProbe,
        },
        own,
      );
    // The latency warmup shows its replies before its window counts any.
    if (idle) this.#probes.warm();
  }

  /** Mints an upload id and opens its receiver; HTTP lanes write only once the feed is open, so it reports from the first byte. */
  async #prepareUpload(signal: AbortSignal, kind: "initial" | "replacement"): Promise<void> {
    const { auth, discovery, server, throughput } = this.#setup.server;
    // The run's id serves the stage's first upload; a replacement is minted.
    const minted = kind === "initial" ? await abortable(this.#setup.uploadId, signal) : null;
    const id = minted ?? (await mintUpload(this.#setup.server, signal, () => this.#signedOut()));
    signal.throwIfAborted();
    if (this.#throughputEnded) throw new Error("throughput already ended");
    const carried = throughput.target.transport !== "fetch-stream";
    const route = carried ? "session" : feedSocket(discovery) ? "websocket" : "http";
    // The lease owns the upload, so its control goes to the discovery origin, whichever origin carries its lanes.
    const receiver = new Receiver(
      this.#receiverHost,
      auth,
      server.url,
      id,
      route,
      kind === "replacement",
    );
    this.#receiver = receiver;
    if (this.#measuring) receiver.measure();
    if (carried) this.#up = this.#carrier(receiver);
    await receiver.opened(signal);
    if (!carried) this.#up = this.#carrier(receiver);
    if (kind === "initial") await receiver.accepted(signal);
    if (receiver === this.#receiver) this.#up?.promote();
  }

  #carrier(receiver?: Receiver): Carrier | null {
    if (this.#throughputEnded) return null;
    const { server, streams, maxBodyBytes } = this.#setup;
    const {
      auth,
      throughput: { target },
    } = server;
    const direction = receiver ? "up" : "down";
    const count = streams[direction];
    const session = target.transport !== "fetch-stream";
    const datagrams = target.transport === "webtransport-datagram";
    const route = receiver
      ? session
        ? ROUTES.wtUpload
        : ROUTES.upload
      : session
        ? ROUTES.wtDownload
        : ROUTES.download;
    // A browser can buffer a whole HTTP/1.1 response ahead of the worker.
    const query = receiver
      ? `id=${encodeURIComponent(receiver.id)}`
      : `bytes=${session || this.#timed ? STREAM_BYTES : maxBodyBytes.down}`;
    const mode = datagrams ? "&datagrams=1" : session && !receiver ? `&streams=${count}` : "";
    const url = `${target.origin}${route}?${query}${mode}`;
    const yieldable = !session && !this.#timed && count >= BROWSER_POOL;
    const carrier = new Carrier(
      {
        pool: server.link.workers,
        worker: session ? "session" : "lane",
        lanes: session ? 1 : count,
        yieldable,
        deferredLast: yieldable && !!receiver,
        open: (lane) => {
          try {
            if (session) {
              if (handshakes.throttled.peek()) throw new Error(THROTTLED);
              const leased = auth.socket(url);
              if (!receiver) return { type: "download", url: leased, datagrams };
              const finalize = {
                url: receiver.feed,
                request: auth.request(receiver.feed, "DELETE"),
              };
              return { type: "upload", url: leased, datagrams, streams: count, finalize };
            }
            const request = auth.request(url, receiver ? "POST" : "GET");
            if (!receiver)
              return {
                type: "download",
                url,
                request,
                streams: count,
                timed: this.#timed,
                until: this.#untilMs,
              };
            const socket =
              server.discovery.uploadSocket &&
              server.throughput.fetch.protocol === "http1" &&
              server.discovery.latency
                .get(target.origin)
                ?.targets.some((t) => t.transport === "websocket")
                ? auth.socket(`${target.origin.replace(/^http/, "ws")}${ROUTES.wsUpload}?${query}`)
                : null;
            return {
              type: "upload",
              url,
              socket,
              request,
              streams: count,
              maxPostBytes: maxBodyBytes.up,
              rttMs: server.latency?.rttMs ?? null,
              lane,
            };
          } catch (error) {
            this.#openingFailed(error);
            return null;
          }
        },
      },
      this.#carrierHost(direction),
    );
    if (this.#probesReady === false) void carrier.parkLast();
    return carrier;
  }

  #openingFailed(error: unknown): void {
    if (error instanceof SignInRequired) this.#signIn("throughput");
    else this.#fail("path-failed", error instanceof Error ? error.message : String(error));
  }

  #carrierHost(direction: Direction): CarrierHost {
    const { events } = this.#setup;
    return {
      bytes: (bytes) => {
        if (this.#throughputEnded) return;
        if (this.#measuring) events.download(bytes);
        else events.warmupDownload(bytes);
      },
      edge: (index, at, total) => {
        if (this.#measuring && !this.#throughputEnded) events.edge(index, at, total);
      },
      uploadMethod: events.uploadMethod,
      posted: (lane, bytes, elapsedMs) => {
        if (!this.#throughputEnded) events.uploadHint(lane, bytes, elapsedMs);
      },
      record: (record) => this.#receiver?.record(record),
      // Only a lane that reopened proves a download moves again: bytes read before its own break arrive after others'.
      delivered: () => {
        this.#changed?.resolve();
        if (direction === "down") this.#progress("down");
      },
      ended: (lane, ending, broken, signal) =>
        this.#reopen(direction, `${direction} stream ${lane}`, ending, broken, signal),
    };
  }

  readonly #receiverHost: ReceiverHost = {
    now: () => this.#setup.now(),
    observed: (checkpoint, grew) => {
      if (this.#throughputEnded) return;
      if (this.#measuring) this.#setup.events.receiver(checkpoint);
      else this.#setup.events.warmupReceiver(checkpoint);
      if (grew) this.#progress("up");
    },
    ended: (ending, broken, signal) => {
      void this.#up?.parkLast();
      return this.#reopen("up", "upload progress", ending, broken, signal);
    },
    signIn: () => this.#signIn("throughput"),
    onSlowCheckpoint: () => {
      void this.#up?.parkLast();
    },
  };

  /** Settles a lane's or feed's ending: one reopen once the server answers over HTTP; sign-in checks may outlast the silence rule. */
  async #reopen(
    direction: Direction,
    label: string,
    ending: Ending,
    broken: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.#throughputEnded || signal.aborted) return false;
    if (ending.reason === "sign-in-required") {
      this.#signIn("throughput");
      return false;
    }
    const stall: Stall = { reason: ending.reason, detail: ending.detail, direction };
    // The run owns the one replacement of an upload id the server no longer knows.
    if (ending.rotate && this.#measuring) {
      this.#stall(direction, { ...stall, rotate: true });
      return false;
    }
    if (!ending.retry || (!ending.bound && this.#reopened.has(label))) {
      this.#fail(ending.reason, `${label} failed: ${ending.detail}`);
      return false;
    }
    if (!ending.bound) this.#reopened.add(label);
    this.#stall(direction, stall);
    if (broken) void this.#signedOut().then((signedOut) => signedOut && this.#signIn("throughput"));
    await delay(restartMs(ending), signal);
    const { auth, server } = this.#setup.server;
    const answers = await answered(
      server.url,
      auth,
      signal,
      direction === "up" ? UPLOAD_RECOVERY_MS : ESTABLISH_MS,
    );
    // Whoever closed this lane or feed meanwhile owns its ending.
    if (signal.aborted || this.#throughputEnded) return false;
    if (!answers)
      this.#fail(
        "connection-lost",
        `${label} failed: ${ending.detail}; the server did not answer over HTTP`,
      );
    return answers;
  }

  /** Asks whether the sign-in or grant ended. A revocation mid-outage still shows within one more check. */
  #signedOut(): Promise<boolean> {
    const at = this.#setup.now();
    if (this.#signInCheck && at - this.#signInCheck.at < SIGN_IN_CHECK_MS)
      return this.#signInCheck.ended;
    const ended = this.#setup.server.auth.ended(this.#released.signal).catch(() => false);
    this.#signInCheck = { at, ended };
    return ended;
  }

  /** The stage stalls once while any direction does. A rotation reaches the run even then. */
  #stall(direction: Direction, stall: Stall): void {
    if (!this.#measuring || (this.#stalls[direction] && !stall.rotate)) return;
    const quiet = !this.#stalls.down && !this.#stalls.up;
    this.#stalls[direction] = true;
    if (quiet || stall.rotate) this.#setup.events.stalled(stall);
  }

  /** A download lane delivering since it reopened, or receiver growth, clears its direction's stall. */
  #progress(direction: Direction): void {
    if (!this.#stalls[direction]) return;
    this.#stalls[direction] = false;
    if (!this.#stalls.down && !this.#stalls.up) this.#setup.events.resumed();
  }

  #signIn(role: Role): void {
    if (
      this.#released.signal.aborted ||
      (role === "throughput" ? this.#throughputEnded : this.#latencyEnded)
    )
      return;
    if (role === "throughput") {
      this.#throughputEnded = true;
      this.#releaseThroughput();
    } else this.#latencyEnded = true;
    this.#changed?.resolve();
    // Loaded latency alone never ends the stage, so it never fails a preparation.
    if (this.#preparing && (role === "throughput" || this.#setup.activity.stage === "latency"))
      this.#preparing.abort(new SignInRequired(this.#setup.server.server));
    else this.#setup.events.signInRequired(role);
  }

  #fail(reason: FailureReason, message: string): void {
    if (this.#released.signal.aborted || this.#throughputEnded) return;
    this.#throughputEnded = true;
    this.#releaseThroughput();
    if (this.#preparing) this.#preparing.abort(new StageFailure(reason, message));
    else this.#setup.events.failed(reason, message);
  }

  #releaseThroughput(): void {
    this.#down?.release();
    this.#up?.release();
    this.#receiver?.close();
  }
}

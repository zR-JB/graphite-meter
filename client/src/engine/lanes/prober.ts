// One latency bus's probing, whatever carries it (docs/MEASUREMENTS.md#latency-probing), all on one timer.
import type { ProbeReport } from "../../protocol/messages";
import { pong } from "../../protocol/wire";
import { RttEstimator } from "../measure/latency";
import { GAP_MS } from "../run/clock";
import type { ProbeOutcome } from "../types";

const FLUSH_MS = 50;
const BATCH_MAX = 128;
/** Evicted probes a late reply may still name: the only way the estimator learns a jump from fast to slow. */
const GRAVEYARD_MAX = 64;
const BACKUP_FLOOR_MS = 8;
const CHAIN_SPACING_MS = 1;
const BACKUP_CEILING_MS = 1_000;

interface ProberClock {
  now(): number;
  /** Epoch ms at `now() === 0`: outcomes leave the realm on epoch time. */
  readonly origin: number;
  /** Arms the one timer to call `wake()` in `ms`, replacing an armed one. */
  arm(ms: number): void;
  disarm(): void;
}

type Cancel = (timedOut: boolean) => void;

interface ProberIO {
  /** Sends on the open connection; throws or rejects when the browser could not send. */
  send(id: number): void | Promise<void> | Cancel;
  post(report: ProbeReport): void;
}

interface Probe {
  sentAt: number;
  deadline: number;
  /** A datagram's write resolves later; one still unconfirmed at its deadline never left, so it cannot time out. */
  confirmed: boolean;
  cancel?: Cancel;
  /** Warmup probes never enter a population. */
  measured: boolean;
  /** When its window ended: a later outcome resolves it outside the window. */
  cutoff: number;
}

type State = "connecting" | "open" | "stopped";

export class Prober {
  #state: State = "connecting";
  readonly #pending = new Map<number, Probe>();
  readonly #graveyard = new Map<number, number>();
  readonly #rtt = new RttEstimator();
  #pace: { intervalMs: number | null; maxInFlight: number };
  /** The latest probe: a reply-driven chain steps when it resolves. */
  #head = -1;
  #sentAt = -Infinity;
  #backupAt = Infinity;
  #outbox: ProbeOutcome[] = [];
  #unmeasured: number[] = [];
  #flushAt = Infinity;
  #stalled = false;
  #replied = false;
  #window: "idle" | "warm" | "measuring" = "idle";
  #stopId: number | null = null;
  #timerAt = Infinity;

  constructor(
    { intervalMs, maxInFlight }: { intervalMs: number | null; maxInFlight: number },
    readonly clock: ProberClock,
    readonly io: ProberIO,
  ) {
    this.#pace = { intervalMs, maxInFlight };
  }

  opened(): void {
    if (this.#state !== "connecting") return;
    this.#state = "open";
    this.#replied = false;
    // Every connection probes at once.
    this.#sentAt = -Infinity;
    const now = this.clock.now();
    this.#step(now, true);
    this.#settle(now);
  }

  closed(detail: string, stopped = false): void {
    if (this.#state === "stopped") return;
    if (this.#state === "open") this.#state = "connecting";
    const now = this.clock.now();
    // A deadline that passed before the gap stays a timeout; the others are unfinished, never timeouts.
    if (now - this.#timerAt <= GAP_MS) this.#sweep(now);
    this.#interrupt();
    // Once per outage, until replies flow again; a shutdown always, as it ends the server's stage.
    if (!this.#stalled || stopped) this.io.post({ type: "stalled", detail, stopped });
    this.#stalled = true;
    this.#settle(now);
  }

  renewing(): void {
    if (this.#state !== "open") return;
    this.#state = "connecting";
    this.#interrupt();
  }

  /** A dial outlived its budget and still awaits the browser's verdict: an outage as far as the owner can tell. */
  lapsed(detail: string): void {
    if (this.#state !== "connecting" || this.#stalled) return;
    this.#stalled = true;
    this.io.post({ type: "stalled", detail });
  }

  /** The server ended the login or grant: nothing pending gets a verdict. */
  signIn(): void {
    if (this.#state === "stopped") return;
    this.#interrupt();
    this.io.post({ type: "sign-in" });
    this.#state = "stopped";
    this.clock.disarm();
  }

  /** A message from the server, read at `at` before it was parsed. */
  frame(text: string, at: number): void {
    if (this.#state !== "open") return;
    const reply = pong(text);
    if (!reply) return;
    this.resolve(reply.id, at, reply.handlingNs !== null ? reply.handlingNs / 1e6 : null);
  }

  /** Resolves probe `id` at `at`, optionally using a network-stack RTT measurement (e.g. Resource Timing). */
  resolve(id: number, at: number, handlingMs: number | null, rttOverrideMs?: number): void {
    if (this.#state !== "open") return;
    if (at - this.#timerAt > GAP_MS) this.wake();
    const probe = this.#pending.get(id);
    if (!probe) {
      const sentAt = this.#graveyard.get(id);
      if (sentAt === undefined) return;
      this.#graveyard.delete(id);
      return this.#rtt.observe(rttOverrideMs ?? at - sentAt);
    }
    this.#pending.delete(id);
    if (!this.#replied) this.io.post({ type: "ready" });
    this.#replied = true;
    const rttMs = rttOverrideMs ?? at - probe.sentAt;
    // Every reply keeps the deadline accurate, a warmup or late one too.
    this.#rtt.observe(rttMs);
    // A reply at or after its deadline cannot erase the timeout.
    const late = at >= probe.deadline;
    const validHandling = handlingMs !== null && handlingMs <= rttMs ? handlingMs : null;
    if (probe.measured) {
      if (late) this.#record(probe, true);
      else this.#record(probe, false, at, rttMs, validHandling);
    } else if (!late && this.#window === "warm") this.#batch(this.#unmeasured.push(rttMs));
    if (!late && this.#stalled) {
      this.#stalled = false;
      this.io.post({ type: "resumed" });
    }
    const now = this.clock.now();
    this.#step(now, id === this.#head);
    this.#settle(now);
  }

  /** Replies before the window go out as unmeasured round trips until it opens or the bus parks. */
  warm(): void {
    if (this.#window === "idle") this.#window = "warm";
  }

  /** Outcomes count from now on; a fixed cadence probes the window's start at once. */
  measure(): void {
    if (this.#state === "stopped") return;
    this.#window = "measuring";
    if (this.#pace.intervalMs === null) return;
    this.#sentAt = -Infinity;
    const now = this.clock.now();
    this.#step(now, false);
    this.#settle(now);
  }

  /** From the next send on: a fixed cadence spaced from the last send, or a reply-driven chain 1 ms after it. */
  pace(intervalMs: number | null, maxInFlight = this.#pace.maxInFlight): void {
    this.#pace = { intervalMs, maxInFlight };
    this.#backupAt = intervalMs === null ? this.clock.now() : Infinity;
    this.wake();
  }

  /** Ends the measured window: its probes drain to their deadlines, at most 10 s away; the bus probes on, unmeasured. */
  stop(id = 0): void {
    this.#stopId = id;
    if (this.#state === "stopped") return this.io.post({ type: "drained", id });
    const now = this.clock.now();
    this.#window = "idle";
    for (const probe of this.#pending.values())
      if (probe.measured) probe.cutoff = Math.min(probe.cutoff, now);
    this.#settle(now);
  }

  wake(): void {
    const due = this.#timerAt;
    this.#timerAt = Infinity;
    if (this.#state === "stopped") return;
    const now = this.clock.now();
    // Probes in flight across a freeze get no verdict: their replies may wait unread, and their RTTs carry the freeze.
    if (now - due > GAP_MS) this.#interrupt();
    this.#sweep(now);
    if (now >= this.#flushAt) this.#flush();
    this.#step(now, now >= this.#backupAt);
    this.#settle(now);
  }

  /** Sends when it is the next probe's turn and the window has room; a fixed cadence never catches up on late sends. */
  #step(now: number, chained: boolean): void {
    const { intervalMs, maxInFlight } = this.#pace;
    if (intervalMs === null) {
      if (!chained) return;
      this.#backupAt = this.#sentAt + CHAIN_SPACING_MS;
      if (now < this.#backupAt) return;
      this.#backupAt = Infinity;
    } else if (now < this.#sentAt + intervalMs) return;
    if (this.#state !== "open" || this.#pending.size >= maxInFlight) return;
    const id = (this.#head = (this.#head + 1) >>> 0);
    // Stamp immediately before sending so prior sweep/flush/parse work is excluded from RTT.
    const sentAt = this.clock.now();
    this.#sentAt = sentAt;
    const probe: Probe = {
      sentAt,
      deadline: sentAt + this.#rtt.deadlineMs(),
      confirmed: false,
      measured: this.#window === "measuring",
      cutoff: Infinity,
    };
    this.#pending.set(id, probe);
    if (intervalMs === null) this.#backup(sentAt);
    try {
      const sent = this.io.send(id);
      if (sent && typeof sent !== "function")
        sent.then(
          () => {
            probe.confirmed = true;
          },
          () => this.failed(id),
        );
      else {
        probe.confirmed = true;
        if (sent) probe.cancel = sent;
      }
    } catch {
      this.failed(id);
    }
  }

  /** A send the browser could not make is neither a timeout nor a step of the chain. */
  failed(id: number): void {
    const probe = this.#pending.get(id);
    if (!probe) return;
    this.#pending.delete(id);
    if (probe.measured) {
      // The interruption follows the replies already observed, so no jitter pair spans it.
      this.#flush();
      this.io.post({
        type: "interrupted",
        sentAt: [this.clock.origin + probe.sentAt],
        reason: "send-failed",
      });
    }
    this.#settle(this.clock.now());
  }

  /** Resolves each probe at its deadline: a timeout, or a send failure while its write is still unconfirmed. */
  #sweep(now: number): void {
    let evicted = false;
    let head = false;
    let unsent: number[] | undefined;
    for (const [id, probe] of this.#pending) {
      if (now < probe.deadline) continue;
      this.#pending.delete(id);
      if (!probe.confirmed) {
        if (probe.measured) (unsent ??= []).push(this.clock.origin + probe.sentAt);
        evicted = head = true;
        continue;
      }
      if (probe.cancel) probe.cancel(true);
      else this.#graveyard.set(id, probe.sentAt);
      if (this.#graveyard.size > GRAVEYARD_MAX)
        this.#graveyard.delete(this.#graveyard.keys().next().value!);
      if (probe.measured) this.#record(probe, true);
      evicted = true;
      head ||= id === this.#head;
    }
    if (unsent) {
      this.#flush();
      this.io.post({ type: "interrupted", sentAt: unsent, reason: "send-failed" });
    }
    // A timeout completes a chain step as a reply would; a write given up wakes a chain its full window put to sleep.
    if (evicted) this.#step(now, head);
  }

  #record(
    probe: Probe,
    timedOut: boolean,
    observedAt = probe.deadline,
    rttMs = observedAt - probe.sentAt,
    handlingMs: number | null = null,
  ): void {
    this.#batch(
      this.#outbox.push({
        rttMs,
        timedOut,
        handlingMs,
        sentAt: this.clock.origin + probe.sentAt,
        observedAt: this.clock.origin + observedAt,
        inWindow: observedAt <= probe.cutoff,
      }),
    );
  }

  #batch(size: number): void {
    if (size >= BATCH_MAX) this.#flush();
    else if (this.#flushAt === Infinity) this.#flushAt = this.clock.now() + FLUSH_MS;
  }

  #flush(): void {
    this.#flushAt = Infinity;
    if (this.#unmeasured.length) {
      this.io.post({ type: "unmeasured", rtts: this.#unmeasured });
      this.#unmeasured = [];
    }
    if (!this.#outbox.length) return;
    this.io.post({ type: "outcomes", outcomes: this.#outbox });
    this.#outbox = [];
  }

  #interrupt(): void {
    const sentAt: number[] = [];
    for (const probe of this.#pending.values()) {
      probe.cancel?.(false);
      if (probe.measured) sentAt.push(this.clock.origin + probe.sentAt);
    }
    this.#pending.clear();
    this.#flush();
    if (sentAt.length) this.io.post({ type: "interrupted", sentAt, reason: "unresolved" });
  }

  #backup(now: number): void {
    this.#backupAt = now + this.#rtt.deadlineMs(BACKUP_FLOOR_MS, BACKUP_CEILING_MS);
  }

  #settle(now: number): void {
    if (this.#state === "stopped") return;
    let at = Infinity;
    let pending = false;
    for (const probe of this.#pending.values()) {
      at = Math.min(at, probe.deadline);
      pending ||= probe.cutoff < Infinity;
    }
    if (!pending && this.#stopId !== null) {
      this.#flush();
      this.io.post({ type: "drained", id: this.#stopId });
      this.#stopId = null;
    }
    at = Math.min(at, this.#flushAt);
    const { intervalMs, maxInFlight } = this.#pace;
    if (this.#state === "open") {
      const room = this.#pending.size < maxInFlight;
      if (intervalMs === null) {
        // A send failure or freeze can remove the head after a full window slept through its backup.
        if (room && this.#backupAt === Infinity && !this.#pending.has(this.#head))
          this.#backup(now);
        at = Math.min(at, this.#backupAt);
      } else if (room) at = Math.min(at, this.#sentAt + intervalMs);
    }
    if (at >= this.#timerAt) return;
    this.#timerAt = at;
    this.clock.arm(Math.max(0, Math.ceil(at - now)));
  }
}

// Fakes for driving a real run: page time that moves only when a test says so, and servers reporting at a fixed rate.
import { EDGE_MS } from "../lanes/bytes";
import type {
  Link,
  Checkpoint,
  Discovery,
  FetchTarget,
  PreparedServer,
  ServerAuth,
  StageEvents,
  StageResources,
  StageSetup,
} from "../types";
import type { Clock } from "./clock";
import type { RunOptions } from "./run";
import type { Activity } from "./schedule";

export const fakeStreams: RunOptions["streams"] = (servers, activity) =>
  new Map(
    servers.map(({ server }) => [
      server.id,
      {
        streams: {
          down: +activity.transfer.includes("down"),
          up: +activity.transfer.includes("up"),
        },
      },
    ]),
  );

interface Timer {
  at: number;
  fn: () => void;
}

export class FakeClock implements Clock {
  t = 0;
  #timers: Timer[] = [];
  now = () => this.t;
  epoch = () => 1_760_000_000_000 + this.t;
  after = (ms: number, fn: () => void) => {
    const timer = { at: this.t + Math.max(0, ms), fn };
    this.#timers.push(timer);
    return () => {
      const index = this.#timers.indexOf(timer);
      if (index >= 0) this.#timers.splice(index, 1);
    };
  };

  wait(ms: number): Promise<void> {
    return new Promise((resolve) => this.after(ms, resolve));
  }

  every(ms: number, fn: () => void): () => void {
    let cancel = () => {};
    const tick = () => {
      cancel = this.after(ms, tick);
      fn();
    };
    cancel = this.after(ms, tick);
    return () => cancel();
  }

  async advance(ms: number, done?: () => boolean): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await settled();
      if (done?.()) return;
      let next: Timer | undefined;
      for (const timer of this.#timers) if (!next || timer.at < next.at) next = timer;
      if (!next || next.at > end) break;
      this.#timers.splice(this.#timers.indexOf(next), 1);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
    await settled();
  }
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

export interface PeerEvents extends StageEvents {
  clock: FakeClock;
}

export interface Peer {
  id: string;
  /** Bytes per millisecond in each direction. */
  rate?: number;
  latency?: boolean;
  silent?(activity: Activity, measuredMs: number, dir: "down" | "up"): boolean;
  prepare?(activity: Activity, events: PeerEvents): void | Promise<void>;
  replanned?(endsInMs: number): void;
  measure?(events: PeerEvents, activity: Activity): void;
  finish?(events: PeerEvents): void | Promise<void>;
  discard?(events: PeerEvents, incomplete: boolean): void;
  checkpoint?(signal: AbortSignal, events: PeerEvents): Promise<Checkpoint | null> | undefined;
  /** A measuring checkpoint answers the count at the moment it was asked, this long after. */
  checkpointLagMs?: number;
  replaceUpload?(signal: AbortSignal): Promise<void>;
  countAt?(at: number): number | null;
  /** The lanes report what they counted but had not reported yet, and may answer the time their count stands at. */
  flush?(events: PeerEvents, cutoff: number): void | number | Promise<void | number>;
  receives?: false;
  /** The server's auth check answers this when asked whether its sign-in or grant has ended. */
  signedOut?: boolean;
}

export function prepared(id: string, latency: boolean, signedOut = false): PreparedServer {
  const origin = `https://${id}.example`;
  const fetch: FetchTarget = {
    id: origin,
    origin,
    transport: "fetch-stream",
    protocol: "http1",
    tls: true,
  };
  const probe = {
    clientIp: "192.0.2.1",
    clientIpVersion: 4,
    clientIpSource: "socket",
    protocolNegotiated: "http/1.1",
  } as const;
  const verified = {
    generation: "g",
    verifiedAt: 0,
    verifiedFor: { selection: "auto", head: origin },
  };
  return {
    server: { id, url: origin, name: id },
    auth: { ended: async () => signedOut } as Partial<ServerAuth> as ServerAuth,
    discovery: { engineVersion: "test" } as Discovery,
    link: { bus: { park() {} }, workers: {} } as unknown as Link,
    throughput: { target: fetch, fetch, probe, browserProtocol: "http/1.1", ...verified },
    latency: latency
      ? {
          target: { id: origin, origin, transport: "websocket", protocol: "http1", tls: true },
          probe,
          rttMs: 10,
          ...verified,
        }
      : null,
  };
}

/** Lanes report every 20 ms at `rate` bytes per ms, receivers every 100 ms, from the window on. */
export function resources(
  peer: Peer,
  setup: StageSetup,
  calls: string[],
  clock: FakeClock,
): StageResources {
  const { activity } = setup;
  const events = { ...setup.events, clock };
  const rate = peer.rate ?? 1;
  const tag = `${peer.id}:${activity.stage}`;
  let measuring = false;
  let started = 0;
  let stopLanes = () => {};
  const receiver = (): Checkpoint => {
    const ms = clock.t - started;
    return {
      id: tag,
      bytes: Math.round(ms * rate),
      nanos: Math.round(ms * 1e6) + 1,
      receivedAtMs: setup.now(),
    };
  };
  // Exactly `rate` per ms the download moved, as the lanes count it between reports.
  const counted = (at: number) => {
    if (!peer.silent) return rate * (at - started);
    let total = 0;
    for (let ms = 0; ms < at - started; ms++)
      if (activity.transfer.includes("down") && !peer.silent?.(activity, ms, "down")) total += rate;
    return total;
  };
  let edge = 1;
  let previousMs = 0;
  const stop = () => {
    measuring = false;
    stopLanes();
  };
  return {
    async prepare() {
      calls.push(`begin:${tag}`);
      await peer.prepare?.(activity, events);
    },
    replanned() {
      peer.replanned?.(setup.endsIn());
    },
    measure() {
      measuring = true;
      started = clock.t;
      edge = 1;
      calls.push(`measure:${peer.id}`);
      if (activity.transfer.length)
        stopLanes = clock.every(20, () => {
          const ms = clock.t - started;
          const elapsedMs = ms - previousMs;
          previousMs = ms;
          const moves = (dir: "down" | "up") =>
            activity.transfer.includes(dir) && !peer.silent?.(activity, ms, dir);
          if (moves("down")) {
            events.download(rate * elapsedMs);
            // The lanes report the edges passed since their last report with their bytes; a peer of its own reports its own.
            for (; rate && started + edge * EDGE_MS <= clock.t; edge++)
              events.edge(edge, started + edge * EDGE_MS, counted(started + edge * EDGE_MS));
          }
          if (moves("up") && peer.receives !== false && ms % 100 < 20) events.receiver(receiver());
        });
      peer.measure?.(events, activity);
    },
    async finish() {
      stop();
      calls.push(`end:${peer.id}`);
      await peer.finish?.(events);
    },
    discard(incomplete = false) {
      stop();
      calls.push(`discard:${peer.id}`);
      peer.discard?.(events, incomplete);
    },
    // A receiver that is absent, or silent at this moment, answers no checkpoint either.
    checkpoint(signal) {
      const answer =
        peer.receives === false || peer.silent?.(activity, clock.t - started, "up")
          ? null
          : receiver();
      return (
        peer.checkpoint?.(signal, events) ??
        (measuring && peer.checkpointLagMs
          ? clock.wait(peer.checkpointLagMs).then(() => answer)
          : Promise.resolve(answer))
      );
    },
    countAt: async (at) => (peer.countAt ? peer.countAt(at) : measuring ? counted(at) : null),
    flush: async (cutoff) => (await peer.flush?.(events, cutoff)) ?? null,
    replaceUpload: (signal) => peer.replaceUpload?.(signal) ?? Promise.resolve(),
  };
}

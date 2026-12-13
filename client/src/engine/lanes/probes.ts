// A latency bus to one server; its worker paces probes, and this side redials it and hands it between owners.
import type { ProbeCommand, ProbeReport } from "../../protocol/messages";
import { workerScript } from "../../lib/trusted";
import { ROUTES } from "../../protocol/routes";
import { DEADLINE_CEILING_MS } from "../measure/latency";
import { delay, fromEpoch } from "../run/clock";
import { handshakes, THROTTLED } from "../net/webtransport";
import { answered } from "./endings";
import {
  SignInRequired,
  type BusSlot,
  type LatencyBus,
  type LatencyTarget,
  type OpenProbeChannel,
  type ProbeChannelEvents,
  type ProbeChannelOptions,
} from "../types";

/** A draining worker gets its probes' longest deadline and this to acknowledge. */
const STOP_MARGIN_MS = 250;

export function openProbeChannel(
  { target, auth, control, intervalMs, maxInFlight, httpProbe }: ProbeChannelOptions,
  events: ProbeChannelEvents,
): LatencyBus {
  const websocket = target.transport === "websocket";
  const route = websocket ? ROUTES.ping : ROUTES.wtPing;
  const released = new AbortController();
  let population: "idle" | "measuring" | "draining" = "idle";
  let drain: { promise: Promise<void>; acknowledged: AbortController } | null = null;
  let stops = 0;
  /** A new owner is told at once that the bus answers on its connection, or why it stalled. */
  let answering = false;
  let stall: string | null = null;
  /** Each owner may redial a stalled bus once, after the server answered over HTTP. */
  let mayRedial = true;
  let waiting = false;
  /** A WebTransport dial is out, so ending the channel now abandons it, which Chrome counts as a failure. */
  let dialing = false;
  const worker = new Worker(workerScript(WORKERS.probe), { type: "module" });

  const throttled = () => !websocket && handshakes.throttled.peek();
  const redial = async () => {
    if (released.signal.aborted || waiting || !mayRedial) return;
    mayRedial = false;
    if (!throttled()) {
      waiting = true;
      await answered(control, auth, released.signal);
      waiting = false;
    }
    if (stall !== null && !released.signal.aborted) {
      if (throttled()) {
        stall = THROTTLED;
        return events.stalled(stall);
      }
      dialing = !websocket;
      worker.postMessage({ type: "dial" } satisfies ProbeCommand);
    }
  };

  const release = () => {
    if (released.signal.aborted) return;
    if (dialing) handshakes.failed();
    dialing = false;
    released.abort();
    worker.onmessage = worker.onerror = null;
    worker.terminate();
  };
  // Outcomes went down with the worker, so the population can no longer be complete.
  const cutOff = () => {
    if (population !== "idle") events.incomplete?.();
    release();
  };
  const signedOut = () => {
    events.signInRequired();
    release();
  };

  worker.onmessage = ({ data }: MessageEvent<ProbeReport>) => {
    switch (data.type) {
      case "ready":
        dialing = false;
        answering = true;
        return events.ready();
      case "outcomes":
        for (const outcome of data.outcomes) {
          outcome.sentAt = fromEpoch(outcome.sentAt);
          outcome.observedAt = fromEpoch(outcome.observedAt);
        }
        return events.outcomes(data.outcomes);
      case "unmeasured":
        return events.unmeasured?.(data.rtts);
      case "interrupted":
        return events.interrupted(data.sentAt.map(fromEpoch), data.reason);
      case "stalled":
        answering = false;
        stall = data.detail;
        events.stalled(data.detail, data.stopped);
        if (released.signal.aborted || data.stopped) return;
        void redial();
        // A refused WebSocket upgrade looks like any break, so each outage asks whether the sign-in ended.
        return void auth.ended(released.signal).then(
          (ended) => {
            if (ended && !released.signal.aborted) signedOut();
          },
          () => {},
        );
      case "resumed":
        answering = true;
        stall = null;
        return events.resumed();
      case "sign-in":
        return signedOut();
      case "handshake":
        dialing = false;
        return data.opened || handshakes.failed();
      case "drained":
        if (data.id !== stops) return;
        if (population === "draining") population = "idle";
        return drain?.acknowledged.abort();
      case "renewing":
        answering = false;
        dialing = !websocket;
        return;
    }
  };
  worker.onerror = ({ message }) => {
    cutOff();
    events.stalled(`latency worker failed: ${message}`);
  };

  try {
    if (throttled()) throw new Error(THROTTLED);
    const url = `${websocket ? target.origin.replace(/^http/, "ws") : target.origin}${route}`;
    const socketUrl = auth.socket(url);
    const sameOrigin = typeof location !== "undefined" && target.origin === location.origin;
    const probeAuth =
      websocket && sameOrigin ? auth.request(`${target.origin}${ROUTES.probe}`, "HEAD") : null;
    const probeCredentials =
      probeAuth && !new Headers(probeAuth.headers).has("Authorization")
        ? probeAuth.credentials
        : undefined;
    dialing = !websocket;
    worker.postMessage({
      type: "start",
      url: socketUrl,
      ...(probeCredentials && { probeCredentials }),
      ...(httpProbe ? { httpProbe: true } : {}),
      transport: target.transport,
      intervalMs,
      maxInFlight,
    } satisfies ProbeCommand);
  } catch (error) {
    release();
    if (!(error instanceof SignInRequired)) throw error;
    queueMicrotask(() => events.signInRequired());
  }

  return {
    measure() {
      if (released.signal.aborted) return;
      population = "measuring";
      worker.postMessage({ type: "measure" } satisfies ProbeCommand);
    },
    warm() {
      if (!released.signal.aborted) worker.postMessage({ type: "warm" } satisfies ProbeCommand);
    },
    pace(intervalMs, maxInFlight, httpProbe) {
      if (!released.signal.aborted)
        worker.postMessage({
          type: "pace",
          intervalMs,
          maxInFlight,
          ...(httpProbe ? { httpProbe: true } : {}),
        } satisfies ProbeCommand);
    },
    stop() {
      if (released.signal.aborted) return Promise.resolve();
      if (drain && population !== "measuring") return drain.promise;
      drain?.acknowledged.abort();
      if (population === "measuring") population = "draining";
      worker.postMessage({ type: "stop", id: ++stops } satisfies ProbeCommand);
      const acknowledged = new AbortController();
      const bound = AbortSignal.any([released.signal, acknowledged.signal]);
      const promise = delay(DEADLINE_CEILING_MS + STOP_MARGIN_MS, bound).then(() => {
        if (drain?.promise === promise) drain = null;
        if (!bound.aborted) cutOff();
      });
      drain = { promise, acknowledged };
      return promise;
    },
    dispose(incomplete = false) {
      if (released.signal.aborted) return;
      if (incomplete) cutOff();
      else release();
    },
    adopt(next) {
      if (released.signal.aborted) return false;
      events = next;
      mayRedial = true;
      if (stall !== null) {
        next.stalled(stall);
        void redial();
      } else if (answering) next.ready();
      return true;
    },
  };
}

export const IDLE_INTERVAL_MS = 1_000;

export function createBusSlot(open: OpenProbeChannel, parked: ProbeChannelEvents): BusSlot {
  let held: { target: LatencyTarget; bus: LatencyBus } | null = null;
  const slot: BusSlot = {
    adopt(target, events) {
      if (held?.target.id !== target.id) return null;
      const { bus } = held;
      if (bus.adopt(events)) return held?.bus === bus ? bus : null;
      held = null;
      return null;
    },
    take(options, events) {
      const adopted = slot.adopt(options.target, events);
      if (adopted) {
        adopted.pace(options.intervalMs, options.maxInFlight, options.httpProbe);
        return adopted;
      }
      slot.dispose();
      const bus = open(options, events);
      held = { target: options.target, bus };
      return bus;
    },
    park() {
      const bus = held?.bus;
      if (!bus) return;
      if (!bus.adopt(parked)) return void (held = null);
      if (held?.bus !== bus) return;
      void bus.stop();
      bus.pace(IDLE_INTERVAL_MS, 2);
    },
    dispose(bus = held?.bus) {
      if (!held || held.bus !== bus) return;
      held.bus.dispose();
      held = null;
    },
  };
  return slot;
}

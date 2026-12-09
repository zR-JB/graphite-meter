// One latency bus (api/wire.md); each connection has its own controller, so a replaced one cannot act.
import type { Ending, ProbeCommand, ProbeReport } from "../../protocol/messages";
import { ROUTES } from "../../protocol/routes";
import { abortable } from "../run/clock";
import {
  CLOSE_GRACE_MS,
  ESTABLISH_MS,
  REVOKED,
  sessionClosed,
  socketClosed,
} from "../lanes/endings";
import { Prober } from "../lanes/prober";

type Start = Extract<ProbeCommand, { type: "start" }>;
type Send = (text: string) => void | Promise<void>;
/** Says how a connection ended, with a detail for a reconnect, or null when the server revoked the sign-in; at the server's idle or lifetime bound it dials again at once. */
type End = (detail: string | null, ending?: Ending | null) => void;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let prober: Prober;
let timer: ReturnType<typeof setTimeout> | undefined;
let connection: AbortController | null = null;
/** The owner asked to dial while a lapsed dial still waits for the browser's verdict, so the dial follows its end. */
let queued = false;
let send: Send | null = null;

let command: Start;
/** HTTP Resource Timing mode: probes capability on warmup, active when Resource Timing is available, off otherwise. */
let httpMode: "probing" | "active" | "off" = "off";
let httpProbeStage = false;
let httpChecked = 0;
let httpCount = 0;
const httpWaiters = new Map<string, (entry: PerformanceResourceTiming) => void>();
const observedTiming = new Map<string, number>();
let resourceObserver: PerformanceObserver | null = null;

function extractNetMs(entry?: PerformanceResourceTiming): number | null {
  return entry && entry.responseStart > entry.requestStart
    ? entry.responseStart - entry.requestStart
    : null;
}

function ensureResourceObserver(): void {
  if (resourceObserver || typeof PerformanceObserver === "undefined") return;
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const timing = entry as PerformanceResourceTiming;
        const waiter = httpWaiters.get(timing.name);
        if (waiter) {
          httpWaiters.delete(timing.name);
          waiter(timing);
        } else {
          const netMs = extractNetMs(timing);
          if (netMs !== null) {
            observedTiming.set(timing.name, netMs);
            if (observedTiming.size > 64) {
              const oldest = observedTiming.keys().next().value;
              if (oldest !== undefined) observedTiming.delete(oldest);
            }
          }
        }
      }
    });
    observer.observe({ type: "resource", buffered: false });
    resourceObserver = observer;
  } catch {
    resourceObserver = null;
  }
}

function readResourceTiming(fullUrl: string, signal: AbortSignal): Promise<number | null> {
  const cached = observedTiming.get(fullUrl);
  if (cached !== undefined) {
    observedTiming.delete(fullUrl);
    return Promise.resolve(cached);
  }
  if (typeof performance.getEntriesByName === "function") {
    const entries = performance.getEntriesByName(fullUrl) as PerformanceResourceTiming[];
    const immediate = extractNetMs(entries[entries.length - 1]);
    if (immediate !== null) return Promise.resolve(immediate);
  }
  if (!resourceObserver) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = (val: number | null) => {
      clearTimeout(fallback);
      signal.removeEventListener("abort", onAbort);
      httpWaiters.delete(fullUrl);
      observedTiming.delete(fullUrl);
      resolve(val);
    };
    const onAbort = () => done(null);
    const fallback = setTimeout(() => {
      const late = observedTiming.get(fullUrl);
      if (late !== undefined) return done(late);
      if (typeof performance.getEntriesByName === "function") {
        const entries = performance.getEntriesByName(fullUrl) as PerformanceResourceTiming[];
        done(extractNetMs(entries[entries.length - 1]));
      } else {
        done(null);
      }
    }, 100);
    signal.addEventListener("abort", onAbort, { once: true });
    httpWaiters.set(fullUrl, (entry) => done(extractNetMs(entry)));
  });
}

self.onmessage = (event: MessageEvent<ProbeCommand>) => {
  if (event.source !== null) return;
  const { data } = event;
  if (data.type === "start") start(data);
  else if (data.type === "dial") {
    if (connection) queued = true;
    else dial(command);
  } else if (data.type === "measure") prober.measure();
  else if (data.type === "warm") prober.warm();
  else if (data.type === "pace") {
    httpProbeStage = Boolean(data.httpProbe);
    prober.pace(data.intervalMs, data.maxInFlight);
  } else prober.stop(data.id);
};

function start(started: Start): void {
  command = started;
  httpProbeStage = Boolean(started.httpProbe);
  httpMode =
    started.transport === "websocket" &&
    started.sameOriginProbe &&
    typeof fetch === "function" &&
    typeof self.location?.origin === "string"
      ? "probing"
      : "off";
  httpChecked = 0;
  httpCount = 0;
  httpWaiters.clear();
  observedTiming.clear();
  if (httpMode !== "off") ensureResourceObserver();
  const clock = {
    origin: performance.timeOrigin,
    now: () => performance.now(),
    arm(ms: number) {
      clearTimeout(timer);
      timer = setTimeout(() => prober.wake(), ms);
    },
    disarm: () => clearTimeout(timer),
  };
  prober = new Prober(command, clock, {
    dial: () => dial(command),
    send: (text) => {
      if (httpMode !== "off" && httpProbeStage && connection) {
        return sendHttpProbe(text, connection.signal);
      }
      return send!(text);
    },
    hangUp() {
      connection?.abort();
      connection = send = null;
    },
    post: (report: ProbeReport) => postMessage(report),
  });
  prober.start();
}

/** Sends one same-origin keep-alive HEAD `/probe` and extracts network RTT via Resource Timing when available. */
function sendHttpProbe(text: string, signal: AbortSignal): void {
  const id = Number(text.slice(5));
  const path = `${ROUTES.probe}?p=${id}`;
  const fullUrl = new URL(path, self.location.origin).href;
  const sentAt = performance.now();
  void (async () => {
    const res = await fetch(path, {
      method: "HEAD",
      cache: "no-store",
      credentials: "include",
      priority: "high",
      signal,
    } as RequestInit);
    if (signal.aborted) return;
    if (!res.ok) {
      httpMode = "off";
      send?.(text);
      return;
    }
    const at = performance.now();
    const wallMs = at - sentAt;
    // Consuming the empty HEAD body finalizes the PerformanceResourceTiming entry in Chromium & Firefox.
    await res.arrayBuffer();
    if (signal.aborted) return;
    const netMs = await readResourceTiming(fullUrl, signal);
    if (signal.aborted) return;
    if ((++httpCount & 31) === 0 && typeof performance.clearResourceTimings === "function") {
      performance.clearResourceTimings();
    }
    const plausible = netMs !== null && netMs > 0 && netMs <= wallMs + 1;
    if (httpMode === "probing") {
      if (plausible) {
        httpMode = "active";
      } else if (++httpChecked >= 4) {
        httpMode = "off";
      }
    }
    prober.resolve(id, at, null, plausible && httpMode === "active" ? netMs : undefined);
  })().catch(() => {
    if (signal.aborted) return;
    httpMode = "off";
    send?.(text);
  });
}

function redial(): void {
  prober.renewing();
  postMessage({ type: "renewing" } satisfies ProbeReport);
  dial(command);
}

function dial({ url, transport }: Start): void {
  const own = new AbortController();
  connection = own;
  const expired = AbortSignal.timeout(ESTABLISH_MS);
  const budget = AbortSignal.any([own.signal, expired]);
  let openedAt = Infinity;
  const end: End = (detail, ending) => {
    if (own.signal.aborted) return;
    own.abort();
    if (connection === own) connection = send = null;
    if (detail === null) return prober.signIn();
    if (ending?.bound && !connection && performance.now() - openedAt >= ESTABLISH_MS)
      return redial();
    const stopped = ending?.reason === "server-stopped";
    prober.closed(stopped ? ending.detail : detail, stopped);
    if (queued && !connection) {
      queued = false;
      dial(command);
    }
  };
  const opened = (write: Send) => {
    if (own.signal.aborted) return;
    openedAt = performance.now();
    queued = false;
    send = write;
    prober.opened();
  };
  try {
    if (transport === "websocket") socket(url, own.signal, expired, end, opened);
    else session(url, own.signal, budget, end, opened);
  } catch (error) {
    end(String(error));
  }
}

/** A refused upgrade closes as 1006, invisible to script; a dial past its budget stays open as an outage, since closing would delay the next. */
function socket(
  url: string,
  closed: AbortSignal,
  expired: AbortSignal,
  end: End,
  opened: (write: Send) => void,
): void {
  const ws = new WebSocket(url);
  closed.addEventListener("abort", () => ws.close());
  const lapse = () => prober.lapsed("websocket did not establish");
  expired.addEventListener("abort", lapse, { signal: closed });
  ws.onopen = () => {
    expired.removeEventListener("abort", lapse);
    opened((text) => ws.send(text));
  };
  ws.onmessage = ({ data }: MessageEvent<unknown>) => {
    const at = performance.now();
    if (!closed.aborted && typeof data === "string") prober.frame(data, at);
  };
  // An error always precedes a close, the one place a socket ends.
  ws.onclose = ({ code, reason }) =>
    end(
      code === REVOKED.socket && reason === REVOKED.reason ? null : "websocket closed",
      socketClosed(code, reason, "bus"),
    );
}

/** One wire message per datagram, so reading needs no framing. */
function session(
  url: string,
  closed: AbortSignal,
  budget: AbortSignal,
  end: End,
  opened: (write: Send) => void,
): void {
  const wt = new WebTransport(url, { congestionControl: "low-latency" });
  let established = false;
  let settled = false;
  // A dial that ends before it opened failed its handshake, at its budget or hung up too, as Chrome counts it.
  const ended: End = (detail, ending) => {
    if (!established && !settled)
      postMessage({ type: "handshake", opened: false } satisfies ProbeReport);
    settled = true;
    end(detail, ending);
  };
  let grace: ReturnType<typeof setTimeout> | undefined;
  closed.addEventListener("abort", () => {
    clearTimeout(grace);
    try {
      wt.close();
    } catch {}
  });
  wt.closed.then(
    ({ closeCode }) =>
      ended(closeCode === REVOKED.session ? null : "webtransport closed", sessionClosed(closeCode)),
    (error) => ended(String(error)),
  );
  // Failing datagrams may be the session closing, whose code then names the ending.
  const broke = (detail: string) => void (grace ??= setTimeout(() => end(detail), CLOSE_GRACE_MS));
  void (async () => {
    // A black-holed handshake can leave `ready` and `closed` pending, so the budget ends the dial.
    await abortable(wt.ready, budget);
    if (closed.aborted) return;
    established = true;
    postMessage({ type: "handshake", opened: true } satisfies ProbeReport);
    const writer = wt.datagrams.writable.getWriter();
    opened((text) => writer.write(encoder.encode(text)));
    const reader = wt.datagrams.readable.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (closed.aborted) return;
      if (done) return broke("webtransport datagrams closed");
      const at = performance.now();
      prober.frame(decoder.decode(value), at);
    }
  })().catch((error) =>
    established ? broke(String(error)) : ended("webtransport did not establish"),
  );
}

// What the engine and its workers tell each other; both sides are this code, so messages are typed, not validated.
import type { ProgressRecord } from "./progress";
import type { FailureReason } from "./reasons";

/** Everything a request needs, as plain data a worker can take. */
export interface RequestRecipe {
  headers: Record<string, string>;
  credentials: RequestCredentials;
  redirect: RequestRedirect;
}

/** How a lane, feed or channel ended; `retry` may recover it, `rotate` lets the run replace an upload id the server forgot. */
export interface Ending {
  reason: FailureReason;
  retry: boolean;
  detail: string;
  rotate?: boolean;
  retryAfterMs?: number;
  /** A server's idle or lifetime bound ended it, so a reopen is expected to work and spends none of the stage's. */
  bound?: boolean;
}

/** One resolved probe on the page's monotonic clock; a reply after the stage's cutoff stays out of the window (`inWindow: false`). */
export interface ProbeOutcome {
  rttMs: number;
  timedOut: boolean;
  handlingMs: number | null;
  sentAt: number;
  observedAt: number;
  inWindow: boolean;
}

interface BytesReport {
  type: "bytes";
  bytes: number;
  measured: boolean;
  /** Running totals at consecutive 250 ms boundaries since the previous report. */
  edges: number[] | null;
}

type CountCommand = { type: "measure"; at: number } | { type: "flush"; at: number };

/** A worker's terminal report: an ending from the server's answer, or a network break the owner classifies, as an ended sign-in shows as one. */
export type EndReport = { type: "ended"; ending: Ending } | { type: "broken"; detail: string };

/** A lane answers `flush` with its download total as counted by `at`. */
export interface Flushed {
  type: "flushed";
  total: number;
  at: number;
}

/** A lane worker reopens with `download` or `upload` after each ending; `stop` lets a download's body end, which `stopped` acknowledges, and frees the worker for another lane. */
export type LaneCommand =
  | {
      type: "download";
      url: string;
      request: RequestRecipe;
      streams: number;
      /** Bodies end on the server's clock (`ms=`); HTTP/1.1 sends a length instead, as a proxy re-chunks a body without. */
      timed: boolean;
      /** Epoch ms by which the server's clock ends each body (`ms=`), or null while the stage's end is not yet known. */
      until: number | null;
    }
  /** The stage's planned end moved: later bodies end by this epoch ms instead. */
  | { type: "until"; until: number }
  | {
      type: "upload";
      url: string;
      /** The upload's WebSocket where server and browser have one; a lane whose socket does not open sends POSTs. */
      socket: string | null;
      request: RequestRecipe;
      streams: number;
      /** This lane's share of the stage's POST budget. */
      maxPostBytes: number;
      /** The server's idle round trip, which sizes POSTs around their turnaround, or null when unknown. */
      rttMs: number | null;
      /** Zero-based lane index used to deterministically stagger steady POST sizes across parallel lanes. */
      lane?: number;
    }
  | CountCommand
  | { type: "park" }
  | { type: "stop" };

/** `posted` is one completed upload POST timed on the worker clock, as presentation evidence, never a measurement. */
export type LaneReport =
  | BytesReport
  | { type: "posted"; bytes: number; elapsedMs: number }
  | EndReport
  | { type: "parked" }
  | { type: "stopped" }
  | Flushed;

/** A session worker (re)dials with `download` or `upload`; `stop` finalizes an upload and is acknowledged by `stopped`. */
export type SessionCommand =
  | {
      type: "download";
      url: string;
      datagrams: boolean;
    }
  | {
      type: "upload";
      url: string;
      datagrams: boolean;
      streams: number;
      /** The DELETE that finalizes the upload id. */
      finalize: { url: string; request: RequestRecipe };
    }
  | CountCommand
  | { type: "stop" };

/** A WebTransport dial settled: it opened, or it failed, lapsed or was abandoned first, which Chrome's throttle counts. */
export interface Handshake {
  type: "handshake";
  opened: boolean;
}

/** An upload session relays its feed's observations. A refusal record ends the session instead. */
export type FeedRecord = Exclude<ProgressRecord, { type: "error" }>;
export type SessionReport =
  | BytesReport
  | { type: "record"; record: FeedRecord }
  | EndReport
  | Handshake
  | { type: "stopped" }
  | Flushed;

export type ProbeCommand =
  | {
      type: "start";
      url: string;
      /** Credentials allowed for same-origin HEAD `/probe`, absent when disabled. */
      probeCredentials?: RequestCredentials;
      /** True when this stage can send HEAD `/probe` Resource Timing without contending with bulk lanes. */
      httpProbe?: boolean;
      transport: "websocket" | "webtransport";
      intervalMs: number | null;
      maxInFlight: number;
    }
  | { type: "measure" }
  /** Reports replies before the window, for a latency warmup to show, until `measure` or `stop`. */
  | { type: "warm" }
  | { type: "pace"; intervalMs: number | null; maxInFlight?: number; httpProbe?: boolean }
  /** Dials again after the bus stalled; the worker redials on its own only at the server's bound. */
  | { type: "dial" }
  /** Ends the measured window. `drained` acknowledges the latest stop once the window's probes resolved. */
  | { type: "stop"; id: number };

/** Worker and page clocks differ. Both probe timestamps cross as epoch milliseconds. */
export type ProbeReport =
  | { type: "ready" }
  | { type: "outcomes"; outcomes: ProbeOutcome[] }
  /** Round trips of probes outside a measured window, as a warmup's live reading; no population counts them. */
  | { type: "unmeasured"; rtts: number[] }
  | { type: "interrupted"; sentAt: number[]; reason: "unresolved" | "send-failed" }
  | { type: "stalled"; detail: string; stopped?: boolean }
  | { type: "resumed" }
  | { type: "sign-in" }
  | Handshake
  | { type: "drained"; id: number }
  | { type: "renewing" };

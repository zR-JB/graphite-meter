// One stage's lanes per server and direction, from a model of each HTTP/1.1 origin's browser connection pool.
import { activities, type Activity } from "../run/schedule";
import { LEASE_BUS, type Need } from "./lease";
import type {
  Direction,
  FetchTarget,
  HttpProtocol,
  LatencyTarget,
  OriginTargets,
  TestConfig,
  ThroughputTarget,
} from "../types";

/** Concurrent HTTP/1.1 requests a browser runs per origin; more wait for a free connection. */
export const BROWSER_POOL = 6;
/** The server clamps a WebTransport session's lanes here in both directions. */
export const SESSION_MAX_LANES = 16;
export const MAX_STREAMS = 128;
// Upload splits by protocol: under loss HTTP/2 gains from four lanes; HTTP/3 uses two overlapping POST lanes to
// eliminate 1-RTT inter-POST idle gaps and keep the server's QUIC receive window funded continuously.
const MULTIPLEXED: Partial<Record<HttpProtocol, Record<Direction, number>>> = {
  http2: { down: 1, up: 4 },
  http3: { down: 1, up: 2 },
};

/** True in Gecko (Firefox), where worker WebSockets proxy through MainThread IPC behind bulk fetch streams. */
export const isGecko = (): boolean =>
  typeof navigator !== "undefined" && /Firefox\//i.test(navigator.userAgent);

type StreamPolicy = TestConfig["transferStreams"];

export interface PlanServer {
  server: { id: string; name: string };
  /** The discovery origin and the protocol its preflight came over, where upload control goes. */
  discovery: {
    origin: string;
    protocol: string | null;
    maxMeasurements: number;
    latency: ReadonlyMap<string, OriginTargets<Pick<LatencyTarget, "transport">>>;
  };
  throughput: {
    target: Pick<ThroughputTarget, "transport">;
    fetch: Pick<FetchTarget, "origin" | "protocol">;
  };
}

/** One direction's lanes: how many open, and what held them below the count asked for. */
export interface Lanes {
  planned: number;
  capped?: "pool" | "lease";
}
type StreamPlan = Map<string, Record<Direction, Lanes>>;

interface OriginBudget {
  /** Servers on this origin whose stages need HTTP control/recovery; WebSockets hold none. */
  controls: number;
  /** HTTP progress feeds, each holding a connection for the whole stage. */
  feeds: number;
  /** The lanes sharing what the reservations leave, in dealing order. */
  lanes: { name: string; lanes: Lanes }[];
}

export const normalizeStreamCount = (count: number) =>
  Number.isFinite(count) ? Math.min(MAX_STREAMS, Math.max(1, Math.round(count))) : 1;

export const isMultiplexed = (protocol: HttpProtocol) => MULTIPLEXED[protocol] !== undefined;

/** The latency stage, or a transfer stage with loaded latency, runs a probe channel. */
export const needsPings = (activity: Activity) =>
  activity.stage === "latency" || (activity.transfer.length > 0 && activity.loadedLatency);

const controlMultiplexed = ({ protocol }: PlanServer["discovery"]) =>
  /^h[23]$/.test(protocol ?? "");

/** A fetch upload's feed reaches the discovery origin, where only proven HTTP/1.1 spares the pool by riding an offered
 *  WebSocket. */
export const feedSocket = (discovery: PlanServer["discovery"]): boolean =>
  discovery.protocol === "http/1.1" &&
  !!discovery.latency
    .get(discovery.origin)
    ?.targets.some(({ transport }) => transport === "websocket");

/** A round trip from which one idle per POST costs more than sockets do at several Gbit/s on a short path. */
const LONG_PATH_MS = 5;
/** HTTP/1.1 upload data rides WebSockets where the server takes them, unless the path is known to be short. */
export const laneSocket = (
  offered: boolean,
  protocol: HttpProtocol,
  rttMs: number | null,
): boolean => offered && !isMultiplexed(protocol) && (rttMs ?? LONG_PATH_MS) >= LONG_PATH_MS;

// Fill smaller requests first. A tie leaves spare slots to earlier servers and directions.
function cap(lanes: Lanes[], available: number, by: "pool" | "lease"): void {
  const waiting = lanes.sort((a, b) => b.planned - a.planned);
  while (waiting.length) {
    const share = Math.max(1, Math.floor(available / waiting.length));
    const lane = waiting.pop()!;
    if (lane.planned > share) {
      lane.capped = by;
      lane.planned = share;
    }
    available -= lane.planned;
  }
}

// An upload's feed and finalization.
const uploadControl = ({ transfer }: Activity) => (transfer.includes("up") ? 2 : 0);

/** Deals each HTTP/1.1 origin's pool among its lanes, refusing a stage that leaves one none, within each lease. */
export function planStreams(
  servers: readonly PlanServer[],
  activity: Activity,
  policy: StreamPolicy,
): StreamPlan {
  const count = normalizeStreamCount(policy.count);
  const controlSlots = uploadControl(activity);
  const forced = policy.mode === "forced";
  const plan: StreamPlan = new Map();
  const pools = new Map<string, OriginBudget>();
  const pool = (origin: string) => {
    let budget = pools.get(origin);
    if (!budget) pools.set(origin, (budget = { controls: 0, feeds: 0, lanes: [] }));
    return budget;
  };
  for (const { server, discovery, throughput } of servers) {
    const lanes: Record<Direction, Lanes> = {
      down: { planned: 0 },
      up: { planned: 0 },
    };
    plan.set(server.id, lanes);
    const session = throughput.target.transport !== "fetch-stream";
    const multiplexed = session ? undefined : MULTIPLEXED[throughput.fetch.protocol];
    const http1 = session || multiplexed ? null : pool(throughput.fetch.origin);
    for (const direction of activity.transfer) {
      const asked = session
        ? Math.min(SESSION_MAX_LANES, forced ? count : 1)
        : forced
          ? count
          : (multiplexed?.[direction] ?? count);
      lanes[direction].planned = asked;
      http1?.lanes.push({ name: server.name, lanes: lanes[direction] });
    }
    if (!session)
      cap(
        activity.transfer.map((direction) => lanes[direction]),
        discovery.maxMeasurements - LEASE_BUS - controlSlots,
        "lease",
      );
    const control = pool(discovery.origin);
    if (needsPings(activity) || controlSlots) control.controls++;
    if (!session && controlSlots && !controlMultiplexed(discovery) && !feedSocket(discovery))
      control.feeds++;
  }
  for (const { controls, feeds, lanes } of pools.values()) {
    if (!lanes.length) continue;
    // A single-server, single-direction HTTP/1.1 stage with no HTTP progress feed can use all 6 slots because its 6th
    // lane yields on demand whenever rare WS-stall recovery or an upload checkpoint needs an HTTP slot.
    const yieldable = controls === 1 && feeds === 0 && lanes.length === 1;
    const available = BROWSER_POOL - feeds - (controls > 0 && !yieldable ? 1 : 0);
    if (available < lanes.length)
      throw new Error(
        `${[...new Set(lanes.map(({ name }) => name))].join(", ")} share one HTTP/1 origin without enough connections for this stage`,
      );
    cap(
      lanes.map((each) => each.lanes),
      available,
      "pool",
    );
  }
  return plan;
}

export function ceilings(servers: readonly PlanServer[], stages: Activity[], policy: StreamPolicy) {
  const most = new Map<string, Need>(
    servers.map(({ server }) => [server.id, { measurements: 0, sessions: 0 }]),
  );
  for (const stage of stages) {
    const { transfer } = stage;
    if (!transfer.length) continue;
    const plan = planStreams(servers, stage, policy);
    for (const { server, throughput } of servers) {
      const { down, up } = plan.get(server.id)!;
      const sessions = throughput.target.transport !== "fetch-stream" ? transfer.length : 0;
      const measurements = (sessions || down.planned + up.planned) + uploadControl(stage);
      const need = most.get(server.id)!;
      need.measurements = Math.max(need.measurements, measurements);
      need.sessions = Math.max(need.sessions, sessions);
    }
  }
  return most;
}

export function streamNotes(config: TestConfig, servers: readonly PlanServer[]): string[] {
  if (config.transferStreams.mode !== "forced") return [];
  const tightest = new Map<
    string,
    { server: PlanServer; capped: "pool" | "lease"; lanes: number }
  >();
  for (const activity of activities(config)) {
    if (!activity.transfer.length) continue;
    let plan: StreamPlan;
    try {
      plan = planStreams(servers, activity, config.transferStreams);
    } catch {
      continue;
    }
    for (const server of servers) {
      const planned = plan.get(server.server.id)!;
      const held = activity.transfer.map((direction) => planned[direction]);
      for (const capped of ["pool", "lease"] as const) {
        if (!held.some((lanes) => lanes.capped === capped)) continue;
        const lanes =
          capped === "pool"
            ? held.reduce((sum, { planned }) => sum + planned, 0)
            : Math.min(...held.map(({ planned }) => planned));
        const key = `${server.server.id} ${capped}`;
        if (lanes < (tightest.get(key)?.lanes ?? Infinity))
          tightest.set(key, { server, capped, lanes });
      }
    }
  }
  return [...tightest.values()].map(({ server: { server, discovery }, capped, lanes }) =>
    capped === "pool"
      ? `HTTP/1.1 allows at most ${lanes} measurement connections to ${server.name} in this browser; ${lanes} will be used.`
      : `${server.name} admits ${discovery.maxMeasurements} measurements at once for this address or sign-in; as few as ${lanes} streams per direction will be used.`,
  );
}

export function planError(config: TestConfig, servers: readonly PlanServer[]): string {
  const planned = activities(config);
  if (!planned.length) return "Turn on at least one test stage";
  try {
    for (const activity of planned)
      if (activity.transfer.length) planStreams(servers, activity, config.transferStreams);
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// Before any path is verified, a description assumes HTTP/1.1 with a WebSocket on its origin.
const ASSUMED: PlanServer = {
  server: { id: "", name: "" },
  discovery: {
    origin: "",
    protocol: null,
    maxMeasurements: Infinity,
    latency: new Map([["", { blocked: null, targets: [{ transport: "websocket" }] }]]),
  },
  throughput: {
    target: { transport: "fetch-stream" },
    fetch: { origin: "", protocol: "http1" },
  },
};

/** The lane policy in words for Settings, from the plan the run would make for `server` alone. */
export function describeStreams(
  policy: StreamPolicy,
  activities: readonly Activity[],
  server: PlanServer | null,
): { value: string; aside: string } {
  const count = normalizeStreamCount(policy.count);
  const transport = server?.throughput.target.transport;
  if (transport === "webtransport-datagram")
    return { value: "Datagram flood", aside: "no streams" };
  const alone = server ?? ASSUMED;
  let most = 0;
  let least = Infinity;
  let capped: Lanes["capped"];
  for (const activity of activities) {
    const lanes = planStreams([alone], activity, policy).get(alone.server.id)!;
    for (const direction of activity.transfer) {
      const { planned } = lanes[direction];
      most = Math.max(most, planned);
      if (!lanes[direction].capped) continue;
      capped ??= lanes[direction].capped;
      least = Math.min(least, planned);
    }
  }
  if (policy.mode === "forced") {
    if (transport === "webtransport" && count > SESSION_MAX_LANES)
      return {
        value: "Exact",
        aside: `${SESSION_MAX_LANES} per direction (capped from ${count} by the session)`,
      };
    const by = !server
      ? null
      : capped === "pool"
        ? "the browser"
        : capped === "lease"
          ? "the server"
          : null;
    return {
      value: "Exact",
      aside: by
        ? `${least < most ? `${least} to ${most}` : most} per direction (capped from ${count} by ${by})`
        : `${count} per direction`,
    };
  }
  if (transport === "webtransport")
    return { value: "Automatic", aside: "1 continuous stream per direction" };
  const multiplexed = server && MULTIPLEXED[server.throughput.fetch.protocol];
  if (multiplexed)
    return { value: "Automatic", aside: `${multiplexed.down} download / ${multiplexed.up} upload` };
  return { value: "Automatic", aside: `up to ${most || count} per direction` };
}
